'use strict';

/**
 * Operator-managed trusted automation catalogue policy (WMM-20260929-01 §4).
 *
 * - Catalogue source: `<catalogueRoot>/projects/<projectId>/project.json`,
 *   read-only. Never loads modules, never executes entrypoints, never follows
 *   symlinks outside the catalogue root.
 * - Policy truth: `enabled-projects.txt` under a separate control-plane-owned
 *   root, never inside `/automation` and never in a user runtime.
 * - All filesystem work lives here; Express handlers only call these
 *   functions and serialize safe DTOs.
 *
 * Env:
 *   WEBMM_CATALOGUE_ROOT  absolute catalogue root (default: ./automation)
 *   WEBMM_CP_POLICY_PATH  absolute policy file path
 *                         (default: <control-plane DB dir>/policy/enabled-projects.txt)
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_MANIFEST_BYTES = 32 * 1024;
const MAX_POLICY_BYTES = 64 * 1024;
const MAX_POLICY_IDS = 500;
const MAX_PUT_BODY_BYTES = 32 * 1024;
const CATALOGUE_FORMAT = 'webmm-automation-project';
const CATALOGUE_FORMAT_VERSION = 1;
const POLICY_BASENAME = 'enabled-projects.txt';

function invalidCatalogueInput(message) {
  const err = new Error(message || 'Invalid catalogue input');
  err.code = 'INVALID_CATALOGUE_INPUT';
  return err;
}

function isValidProjectId(value) {
  return typeof value === 'string' && PROJECT_ID_RE.test(value);
}

function bodyByteSize(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value === undefined ? null : value), 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function getCatalogueRoot(env = process.env) {
  // Deployment contract: explicit roots must already be absolute. resolve()
  // first would silently accept relative paths, so the check runs on the
  // raw configured value (P1 fix).
  const explicit = env.WEBMM_CATALOGUE_ROOT || env.WEBMM_AUTOMATION_ROOT;
  if (explicit !== undefined && explicit !== '') {
    if (!path.isAbsolute(String(explicit))) {
      throw invalidCatalogueInput('Catalogue root must be an absolute path');
    }
    return path.resolve(String(explicit));
  }
  return path.resolve(process.cwd(), 'automation');
}

function getPolicyPath(env = process.env) {
  const explicit = env.WEBMM_CP_POLICY_PATH;
  if (explicit !== undefined && explicit !== '') {
    if (!path.isAbsolute(String(explicit))) {
      throw invalidCatalogueInput('Policy path must be an absolute path');
    }
    const resolved = path.resolve(String(explicit));
    if (path.basename(resolved) !== POLICY_BASENAME) {
      throw invalidCatalogueInput('Policy path must be enabled-projects.txt');
    }
    return resolved;
  }
  let dir;
  try {
    const cpDbPath = env.WEBMM_CP_DB_PATH;
    if (cpDbPath && path.isAbsolute(cpDbPath)) {
      dir = path.dirname(path.resolve(cpDbPath));
    } else {
      const { getDataDir } = require('../core/data-dir');
      dir = getDataDir();
    }
  } catch {
    dir = path.resolve(process.cwd(), '.multi-manager');
  }
  return path.join(path.resolve(dir), 'policy', POLICY_BASENAME);
}

function isPathInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function safeRealpathSync(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Validate a parsed manifest object. Returns { valid, code, manifest } where
 * manifest is the normalized safe record (never includes entrypoint path
 * for public use — entrypoint validity is boolean only).
 */
function validateManifestObject(obj, dirProjectId) {
  const fail = (code) => ({ valid: false, code, manifest: null });
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return fail('BAD_JSON');
  const allowed = new Set(['manifestFormat', 'manifestVersion', 'projectId', 'displayName', 'version', 'entrypoint', 'timeoutSeconds', 'config']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return fail('BAD_FIELD');
  }
  if (obj.manifestFormat !== CATALOGUE_FORMAT) return fail('BAD_FORMAT');
  if (obj.manifestVersion !== CATALOGUE_FORMAT_VERSION) return fail('BAD_VERSION');
  if (!isValidProjectId(obj.projectId)) return fail('BAD_ID');
  if (obj.projectId !== dirProjectId) return fail('ID_MISMATCH');
  if (typeof obj.displayName !== 'string' || obj.displayName.trim().length < 1 || obj.displayName.length > 128) return fail('BAD_DISPLAY_NAME');
  if (typeof obj.version !== 'string' || obj.version.length < 1 || obj.version.length > 64
    || !/^[A-Za-z0-9._+~-]+$/.test(obj.version)) return fail('BAD_VERSION_FIELD');
  if (typeof obj.entrypoint !== 'string' || obj.entrypoint.length < 1 || obj.entrypoint.length > 256) return fail('BAD_ENTRYPOINT');
  // Entrypoint: normalized relative POSIX-ish path inside the project dir.
  // Reject absolute, drive-letter, backslash, NUL/control, '.'/'..' escape.
  const ep = obj.entrypoint;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(ep) || ep.includes('\\')) return fail('BAD_ENTRYPOINT');
  if (path.isAbsolute(ep) || /^[A-Za-z]:/.test(ep)) return fail('BAD_ENTRYPOINT');
  const normalized = path.posix.normalize(ep.replace(/\\/g, '/'));
  if (normalized === '.' || normalized.startsWith('../') || normalized === '..'
    || normalized.startsWith('/') || /(^|\/)(\.\.|\.)($|\/)/.test(ep.split('/').join('/')) && false) {
    return fail('BAD_ENTRYPOINT');
  }
  // Strict segment check: no '', '.', '..' segments; no absolute.
  const segments = normalized.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return fail('BAD_ENTRYPOINT');
  if (typeof obj.timeoutSeconds !== 'number' || !Number.isInteger(obj.timeoutSeconds)
    || obj.timeoutSeconds < 1 || obj.timeoutSeconds > 86400) return fail('BAD_TIMEOUT');
  let configDescriptor = null;
  let configDefaults = null;
  if (obj.config !== undefined) {
    if (!obj.config || typeof obj.config !== 'object' || Array.isArray(obj.config)) return fail('BAD_CONFIG');
    const cfgKeys = Object.keys(obj.config);
    if (cfgKeys.some((k) => k !== 'schema' && k !== 'defaults')) return fail('BAD_CONFIG');
    if (obj.config.schema !== undefined) {
      if (!obj.config.schema || typeof obj.config.schema !== 'object' || Array.isArray(obj.config.schema)) return fail('BAD_CONFIG');
      try {
        if (Buffer.byteLength(JSON.stringify(obj.config.schema), 'utf8') > 8 * 1024) return fail('BAD_CONFIG');
      } catch {
        return fail('BAD_CONFIG');
      }
      configDescriptor = obj.config.schema;
    }
    if (obj.config.defaults !== undefined) {
      if (!obj.config.defaults || typeof obj.config.defaults !== 'object' || Array.isArray(obj.config.defaults)) return fail('BAD_CONFIG');
      try {
        if (Buffer.byteLength(JSON.stringify(obj.config.defaults), 'utf8') > 8 * 1024) return fail('BAD_CONFIG');
      } catch {
        return fail('BAD_CONFIG');
      }
      configDefaults = obj.config.defaults;
    }
  }
  return {
    valid: true,
    code: 'OK',
    manifest: {
      projectId: obj.projectId,
      displayName: obj.displayName.trim(),
      version: obj.version,
      timeoutSeconds: obj.timeoutSeconds,
      configDescriptor,
      configDefaults,
      // Internal-only: validated relative entrypoint (never serialized to user).
      entrypoint: normalized,
    },
  };
}

function readManifestFile(catalogueRoot, projectId) {
  const projectsDir = path.join(catalogueRoot, 'projects');
  const projectDir = path.join(projectsDir, projectId);
  // Containment: project dir must stay inside <root>/projects.
  if (!isPathInside(catalogueRoot, projectDir) && path.resolve(projectDir) !== path.resolve(projectsDir)) {
    return { valid: false, code: 'TRAVERSAL', manifest: null };
  }
  const manifestPath = path.join(projectDir, 'project.json');
  if (path.resolve(path.dirname(manifestPath)) !== path.resolve(projectDir)) {
    return { valid: false, code: 'TRAVERSAL', manifest: null };
  }
  // Never follow a symlink for project.json itself outside the catalogue.
  let st = null;
  try {
    st = fs.lstatSync(manifestPath);
  } catch {
    return { valid: false, code: 'MISSING', manifest: null };
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    if (st.isSymbolicLink()) {
      const real = safeRealpathSync(manifestPath);
      if (!real || (!isPathInside(catalogueRoot, real) && path.resolve(real) !== path.resolve(catalogueRoot))) {
        return { valid: false, code: 'SYMLINK_ESCAPE', manifest: null };
      }
      // Even inside-root symlinks are rejected for manifests: operator
      // checkout must be a plain file.
      return { valid: false, code: 'SYMLINK', manifest: null };
    }
    return { valid: false, code: 'MISSING', manifest: null };
  }
  if (st.size > MAX_MANIFEST_BYTES) return { valid: false, code: 'OVERSIZED', manifest: null };
  let raw;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch {
    return { valid: false, code: 'UNREADABLE', manifest: null };
  }
  if (raw.length > MAX_MANIFEST_BYTES * 4) return { valid: false, code: 'OVERSIZED', manifest: null };
  if (Buffer.byteLength(raw, 'utf8') > MAX_MANIFEST_BYTES) return { valid: false, code: 'OVERSIZED', manifest: null };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { valid: false, code: 'BAD_JSON', manifest: null };
  }
  const checked = validateManifestObject(parsed, projectId);
  if (!checked.valid) return checked;
  // Entrypoint containment: resolved target must stay inside the project dir.
  // Missing entrypoint file => invalid checkout (no execution attempted).
  const targetAbs = path.resolve(projectDir, checked.manifest.entrypoint);
  if (!isPathInside(path.resolve(projectDir), targetAbs) && path.resolve(targetAbs) !== path.resolve(projectDir)) {
    return { valid: false, code: 'ENTRYPOINT_ESCAPE', manifest: null };
  }
  try {
    const est = fs.lstatSync(targetAbs);
    if (est.isSymbolicLink()) {
      const real = safeRealpathSync(targetAbs);
      if (!real || (!isPathInside(path.resolve(projectDir), real) && path.resolve(real) !== path.resolve(projectDir))) {
        return { valid: false, code: 'ENTRYPOINT_ESCAPE', manifest: null };
      }
    } else if (!est.isFile()) {
      return { valid: false, code: 'ENTRYPOINT_MISSING', manifest: null };
    }
  } catch {
    return { valid: false, code: 'ENTRYPOINT_MISSING', manifest: null };
  }
  return checked;
}

function listProjectIds(catalogueRoot) {
  const projectsDir = path.join(catalogueRoot, 'projects');
  let entries = [];
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    // Never follow symlinked project directories.
    if (!ent.isDirectory()) continue;
    if (!isValidProjectId(ent.name)) continue;
    const abs = path.join(projectsDir, ent.name);
    try {
      const st = fs.lstatSync(abs);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      const real = safeRealpathSync(abs);
      if (!real || (!isPathInside(path.resolve(catalogueRoot), real) && path.resolve(real) !== path.resolve(catalogueRoot))) continue;
    } catch {
      continue;
    }
    out.push(ent.name);
  }
  return out.sort();
}

/**
 * Full catalogue scan: every discovered projectId maps to a record
 * { projectId, valid, code, manifest? }. Never throws for a corrupt
 * checkout; unreadable roots scan as empty.
 */
function scanCatalogue(catalogueRoot) {
  const root = path.resolve(String(catalogueRoot));
  const records = new Map();
  for (const id of listProjectIds(root)) {
    try {
      const r = readManifestFile(root, id);
      records.set(id, { projectId: id, valid: r.valid, code: r.code, manifest: r.manifest || null });
    } catch {
      records.set(id, { projectId: id, valid: false, code: 'UNREADABLE', manifest: null });
    }
  }
  return records;
}

function revisionForBytes(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 32);
}

/**
 * Read path: fail-closed. Missing/unreadable/oversized policy => empty
 * enabled list. Returns { enabledIds, revision, malformed }.
 * Invalid IDs and IDs without a valid manifest are filtered (not fatal).
 */
function readPolicy(policyPath, validIds) {
  const validSet = validIds instanceof Set ? validIds : new Set(validIds || []);
  let raw = null;
  try {
    const st = fs.statSync(policyPath);
    if (!st.isFile()) return { enabledIds: [], revision: revisionForBytes(''), malformed: true };
    if (st.size > MAX_POLICY_BYTES) return { enabledIds: [], revision: revisionForBytes(''), malformed: true };
    raw = fs.readFileSync(policyPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { enabledIds: [], revision: revisionForBytes(''), malformed: false };
    }
    return { enabledIds: [], revision: revisionForBytes(''), malformed: true };
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_POLICY_BYTES) {
    return { enabledIds: [], revision: revisionForBytes(''), malformed: true };
  }
  if (raw.includes('\x00')) {
    return { enabledIds: [], revision: revisionForBytes(''), malformed: true };
  }
  const revision = revisionForBytes(raw);
  const seen = new Set();
  const out = [];
  for (const line of raw.split('\n')) {
    const hashIdx = line.indexOf('#');
    const cut = hashIdx === -1 ? line : line.slice(0, hashIdx);
    const trimmed = cut.trim();
    if (!trimmed) continue;
    if (!isValidProjectId(trimmed)) continue;
    if (!validSet.has(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return { enabledIds: out, revision, malformed: false };
}

function parsePolicyBodyOrThrow(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw invalidCatalogueInput('Body must be an object');
  }
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'projectIds') {
    throw invalidCatalogueInput('Body must contain only projectIds');
  }
  const list = body.projectIds;
  if (!Array.isArray(list)) throw invalidCatalogueInput('projectIds must be an array');
  if (list.length > MAX_POLICY_IDS) throw invalidCatalogueInput('Too many project IDs');
  const seen = new Set();
  for (const id of list) {
    if (!isValidProjectId(id)) {
      const err = invalidCatalogueInput('Invalid project ID');
      err.code = 'INVALID_PROJECT_ID';
      throw err;
    }
    if (seen.has(id)) {
      const err = invalidCatalogueInput('Duplicate project ID');
      err.code = 'DUPLICATE_PROJECT_ID';
      throw err;
    }
    seen.add(id);
  }
  return [...list];
}

// Serialized in-process writes: concurrent admin PUTs never interleave a
// read-validate-write cycle.
let writeChain = Promise.resolve();

const FSYNC_UNSUPPORTED_CODES = new Set(['EPERM', 'EINVAL', 'ENOTSUP', 'EOPNOTSUPP']);

function isUnsupportedFsyncError(err) {
  return !!(err && FSYNC_UNSUPPORTED_CODES.has(err.code));
}

function fsyncDirBestEffort(dir) {
  // Windows and filesystems without directory fsync support reject it with
  // these documented unsupported-operation errors. Other errors (EIO,
  // ENOSPC, ...) remain fatal: they must never be reported as a durable
  // policy update.
  try {
    const dfd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(dfd); } finally { try { fs.closeSync(dfd); } catch { /* ignore */ } }
  } catch (err) {
    if (!isUnsupportedFsyncError(err)) throw err;
  }
}

function fsyncBestEffort(fd) {
  // File fsync runs before rename. Unsupported-operation errors are
  // platform/filesystem limitations; all other failures abort the write
  // before the previous allowlist can be replaced.
  try { fs.fsyncSync(fd); } catch (err) {
    if (!isUnsupportedFsyncError(err)) throw err;
  }
}

function atomicWritePolicyFile(policyPath, canonicalText) {
  const dir = path.dirname(policyPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${POLICY_BASENAME}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, canonicalText, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* ignore */ }
    const fd = fs.openSync(tmp, 'r');
    try { fsyncBestEffort(fd); } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
    fs.renameSync(tmp, policyPath);
    fsyncDirBestEffort(dir);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* stale sibling must not survive a failed write */ }
    throw err;
  }
}

function canonicalPolicyText(ids) {
  if (ids.length === 0) return '';
  return ids.join('\n') + '\n';
}

/**
 * Admin update: rescan, validate every desired ID against a valid manifest,
 * then atomic replace. Returns { enabledIds, revision }.
 * Throws INVALID_PROJECT_ID / DUPLICATE_PROJECT_ID / UNKNOWN_PROJECT /
 * INVALID_PROJECT (stable codes mapped by the router).
 */
function writePolicySync({ catalogueRoot, policyPath, body, projectIds, expectedRevision }) {
  const records = scanCatalogue(catalogueRoot);
  const validSet = new Set([...records.values()].filter((r) => r.valid).map((r) => r.projectId));
  const desired = parsePolicyBodyOrThrow(body !== undefined ? body : { projectIds });
  for (const id of desired) {
    if (!validSet.has(id)) {
      const rec = records.get(id);
      const err = new Error('Unknown or invalid project');
      err.code = rec ? 'INVALID_PROJECT' : 'UNKNOWN_PROJECT';
      err.projectId = id;
      throw err;
    }
  }
  const current = readPolicy(policyPath, validSet);
  if (expectedRevision !== undefined && expectedRevision !== null && expectedRevision !== '') {
    if (expectedRevision !== current.revision) {
      const err = new Error('Policy revision conflict');
      err.code = 'POLICY_CONFLICT';
      err.expectedRevision = expectedRevision;
      err.revision = current.revision;
      throw err;
    }
  }
  const text = canonicalPolicyText(desired);
  atomicWritePolicyFile(policyPath, text);
  return { enabledIds: desired, revision: revisionForBytes(text) };
}

function writePolicyQueued(args) {
  const run = () => writePolicySync(args);
  const next = writeChain.then(run, run);
  // Keep the chain alive across rejections; caller still sees its error.
  writeChain = next.then(() => undefined, () => undefined);
  return next;
}

function serializePublic(manifest) {
  if (!manifest) return null;
  return {
    projectId: manifest.projectId,
    displayName: manifest.displayName,
    version: manifest.version,
    timeoutSeconds: manifest.timeoutSeconds,
    catalogueFormat: CATALOGUE_FORMAT,
    catalogueFormatVersion: CATALOGUE_FORMAT_VERSION,
    configSchema: manifest.configDescriptor || null,
    configDefaults: manifest.configDefaults || null,
  };
}

function serializeOperatorRecord(record, enabled) {
  return {
    projectId: record.projectId,
    valid: record.valid,
    code: record.code,
    enabled: !!enabled,
    project: record.valid && record.manifest ? serializePublic(record.manifest) : null,
  };
}

module.exports = {
  PROJECT_ID_RE,
  MAX_MANIFEST_BYTES,
  MAX_POLICY_BYTES,
  MAX_POLICY_IDS,
  MAX_PUT_BODY_BYTES,
  CATALOGUE_FORMAT,
  CATALOGUE_FORMAT_VERSION,
  POLICY_BASENAME,
  isValidProjectId,
  bodyByteSize,
  getCatalogueRoot,
  getPolicyPath,
  scanCatalogue,
  readManifestFile,
  validateManifestObject,
  readPolicy,
  parsePolicyBodyOrThrow,
  writePolicySync,
  writePolicyQueued,
  revisionForBytes,
  canonicalPolicyText,
  serializePublic,
  serializeOperatorRecord,
  invalidCatalogueInput,
};
