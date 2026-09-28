'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { v4: uuid } = require('uuid');
const { getDatabase } = require('../db');
const { getExtensionsDir } = require('../core/extensions-path');

const MAX_ARCHIVE = 20 * 1024 * 1024;
const MAX_ENTRIES = 500;
const MAX_TOTAL = 100 * 1024 * 1024;
const MAX_FILE = 50 * 1024 * 1024;
const ID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9_-]{1,128})$/i;

function error(code) { const err = new Error(code); err.code = code; return err; }
function dto(row) { return { id: row.id, name: row.name, version: row.version, description: row.description, manifestVersion: row.manifest_version, enabled: !!row.enabled, state: row.state, createdAt: row.created_at, updatedAt: row.updated_at }; }
function contained(root, target) { const rel = path.relative(root, target); return !!rel && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel); }
function safeEntry(name) {
  if (!name || typeof name !== 'string') return false;
  // Control-character class is intentional input validation, not a mistake.
  // eslint-disable-next-line no-control-regex
  if (name.includes('\0') || /[\x00-\x1f]/.test(name) || /^[/\\]|^[A-Za-z]:/.test(name)) return false;
  const normalized = name.replace(/\\/g, '/');
  // Valid ZIPs may contain explicit directory entries with a terminal slash.
  // Only one terminal slash is allowed; empty middle segments stay rejected.
  const body = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
  if (!body) return false;
  const parts = body.split('/');
  return !parts.some((part) => !part || part === '.' || part === '..');
}
function metadata(manifest) {
  if (!manifest || typeof manifest !== 'object' || ![2, 3].includes(manifest.manifest_version)) throw error('INVALID_EXTENSION_INPUT');
  const fields = ['name', 'version'];
  if (fields.some((key) => typeof manifest[key] !== 'string' || !manifest[key].trim() || manifest[key].length > 256)) throw error('INVALID_EXTENSION_INPUT');
  const description = typeof manifest.description === 'string' ? manifest.description.slice(0, 1024) : '';
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f]/.test(manifest.name + manifest.version + description)) throw error('INVALID_EXTENSION_INPUT');
  return { name: manifest.name.trim(), version: manifest.version.trim(), description, manifestVersion: manifest.manifest_version };
}
async function resolveRuntimeId(extPath, profilePath) {
  try {
    if (profilePath) {
      const prefs = JSON.parse(await fs.promises.readFile(path.join(profilePath, 'Default', 'Secure Preferences'), 'utf8'));
      for (const [id, config] of Object.entries(prefs?.extensions?.settings || {})) if (config.path === extPath) return id;
    }
    const manifest = JSON.parse(await fs.promises.readFile(path.join(extPath, 'manifest.json'), 'utf8'));
    if (!manifest.key) return null;
    const hash = crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest().subarray(0, 16);
    return [...hash].map((byte) => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))).join('');
  } catch { return null; }
}

// Canonical directory-content digest (WMM-20260928-01). Deterministic across
// Linux restarts: relative POSIX paths are sorted and path/content boundaries
// are separated with NUL + decimal size framing. Never follows symlinks:
// any symlink, hardlink residue or non-regular file fails closed. The
// `.enabled` state marker is runtime state, not package content, and is
// excluded from the digest so toggle does not invalidate integrity.
async function collectPackageFiles(dir, base, out) {
  const entries = await fs.promises.readdir(dir);
  for (const name of entries) {
    if (name === '.enabled') continue;
    const full = path.join(dir, name);
    const st = await fs.promises.lstat(full);
    if (st.isSymbolicLink()) throw error('INVALID_EXTENSION_INPUT');
    if (st.isDirectory()) {
      await collectPackageFiles(full, base, out);
    } else if (st.isFile()) {
      out.push(path.relative(base, full).split(path.sep).join('/'));
    } else {
      throw error('INVALID_EXTENSION_INPUT');
    }
  }
}
async function computeContentDigest(dir) {
  const files = [];
  await collectPackageFiles(dir, dir, files);
  files.sort();
  const hash = crypto.createHash('sha256');
  for (const rel of files) {
    const data = await fs.promises.readFile(path.join(dir, ...rel.split('/')));
    hash.update(rel, 'utf8');
    hash.update('\0');
    hash.update(String(data.length), 'utf8');
    hash.update('\0');
    hash.update(data);
    hash.update('\0');
  }
  return hash.digest('hex');
}
function markInvalid(db, id) {
  try { db.prepare("UPDATE extensions SET state='invalid', enabled=0 WHERE id=?").run(id); } catch { /* fail closed */ }
}

class ExtensionCatalogue {
  constructor({ db = getDatabase(), root = getExtensionsDir() } = {}) { this.db = db; this.root = root; }
  async init() { await this.initRoots(); await this.reconcile(); }
  list() { return this.db.prepare('SELECT * FROM extensions ORDER BY created_at DESC').all().map(dto); }
  async reconcile() {
    await this.initRoots();
    const root = await fs.promises.realpath(this.root);
    await this.adoptLegacy(root);
    await this.backfillDigests(root);
    for (const row of this.db.prepare('SELECT * FROM extensions').all()) {
      try {
        const real = await fs.promises.realpath(path.join(root, row.id));
        if (!contained(root, real)) throw error('INVALID_EXTENSION_INPUT');
        const dirStat = await fs.promises.lstat(real);
        if (!dirStat.isDirectory()) throw error('INVALID_EXTENSION_INPUT');
        const manifestStat = await fs.promises.lstat(path.join(real, 'manifest.json'));
        if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) throw error('INVALID_EXTENSION_INPUT');
        // Stored manifest metadata is kept as is: only presence is required
        // here. Digest mismatch, missing manifest or escape fails closed;
        // content shape was validated at publish/adoption time.
        const digest = await computeContentDigest(real);
        if (!row.content_sha256) {
          this.db.prepare('UPDATE extensions SET content_sha256=? WHERE id=?').run(digest, row.id);
        } else if (row.content_sha256 !== digest) {
          throw error('INVALID_EXTENSION_INPUT');
        }
      } catch { markInvalid(this.db, row.id); }
    }
  }
  // Idempotent non-destructive adoption of valid pre-existing package
  // directories (legacy) into SQLite. Only direct children of the current
  // user extension root are considered, `.staging` is excluded, unknown or
  // invalid directories are neither published nor removed, and
  // `profiles.extensions` JSON is never rewritten here.
  async adoptLegacy(root) {
    let children;
    try { children = await fs.promises.readdir(root); } catch { return; }
    for (const name of children) {
      if (name === '.staging' || !ID_RE.test(name)) continue;
      try {
        if (this.db.prepare('SELECT id FROM extensions WHERE id=?').get(name)) continue;
        const real = await fs.promises.realpath(path.join(root, name));
        if (!contained(root, real)) continue;
        const dirStat = await fs.promises.lstat(real);
        if (!dirStat.isDirectory()) continue;
        const manifestStat = await fs.promises.lstat(path.join(real, 'manifest.json'));
        if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) continue;
        const manifest = metadata(JSON.parse(await fs.promises.readFile(path.join(real, 'manifest.json'), 'utf8')));
        const digest = await computeContentDigest(real);
        let enabled = 0;
        try {
          const marker = await fs.promises.lstat(path.join(real, '.enabled'));
          if (marker.isFile() && !marker.isSymbolicLink()) enabled = 1;
        } catch { /* no marker -> disabled */ }
        this.db.prepare('INSERT INTO extensions (id,name,version,description,manifest_version,archive_sha256,archive_size,content_sha256,enabled,state) VALUES (?,?,?,?,?,?,?,?,?,?)')
          .run(name, manifest.name, manifest.version, manifest.description, manifest.manifestVersion, `legacy:${digest}`, 0, digest, enabled, 'valid');
      } catch { /* invalid/unsafe entry is neither exposed nor removed */ }
    }
  }
  // Backfill canonical digests for pre-hardening rows only after the same
  // containment/lstat checks. Unverifiable rows fail closed to
  // invalid+disabled instead of receiving a digest.
  async backfillDigests(root) {
    let rows;
    try { rows = this.db.prepare('SELECT * FROM extensions WHERE content_sha256 IS NULL').all(); } catch { return; }
    for (const row of rows) {
      try {
        const real = await fs.promises.realpath(path.join(root, row.id));
        if (!contained(root, real)) throw error('INVALID_EXTENSION_INPUT');
        const dirStat = await fs.promises.lstat(real);
        if (!dirStat.isDirectory()) throw error('INVALID_EXTENSION_INPUT');
        const manifestStat = await fs.promises.lstat(path.join(real, 'manifest.json'));
        if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) throw error('INVALID_EXTENSION_INPUT');
        // Stored manifest metadata is kept as is: only presence is required
        // here. Digest mismatch, missing manifest or escape fails closed;
        // content shape was validated at publish/adoption time.
        const digest = await computeContentDigest(real);
        this.db.prepare('UPDATE extensions SET content_sha256=? WHERE id=?').run(digest, row.id);
      } catch { markInvalid(this.db, row.id); }
    }
  }
  async initRoots() { await fs.promises.mkdir(this.root, { recursive: true }); await fs.promises.mkdir(path.join(this.root, '.staging'), { recursive: true }); }
  async upload(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_ARCHIVE) throw error('INVALID_EXTENSION_INPUT');
    await this.initRoots();
    const id = uuid(); const stage = path.join(this.root, '.staging', uuid()); const final = path.join(this.root, id);
    try {
      await fs.promises.mkdir(stage, { recursive: true });
      const zip = new AdmZip(buffer); const entries = zip.getEntries();
      if (entries.length === 0 || entries.length > MAX_ENTRIES) throw error('INVALID_EXTENSION_INPUT');
      let total = 0;
      for (const entry of entries) {
        const name = entry.entryName;
        if (!safeEntry(name) || entry.isSymlink || (entry.header && (entry.header.attr >>> 16 & 0o170000) !== 0 && (entry.header.attr >>> 16 & 0o170000) !== 0o100000 && (entry.header.attr >>> 16 & 0o170000) !== 0o40000)) throw error('INVALID_EXTENSION_INPUT');
        const out = path.join(stage, name); if (!contained(stage, out)) throw error('INVALID_EXTENSION_INPUT');
        const isDir = entry.isDirectory || name.endsWith('/');
        if (isDir) { await fs.promises.mkdir(out, { recursive: true }); continue; }
        const data = entry.getData(); total += data.length;
        if (data.length > MAX_FILE || total > MAX_TOTAL) throw error('INVALID_EXTENSION_INPUT');
        await fs.promises.mkdir(path.dirname(out), { recursive: true }); await fs.promises.writeFile(out, data, { flag: 'wx' });
      }
      const children = await fs.promises.readdir(stage); const base = children.length === 1 && (await fs.promises.lstat(path.join(stage, children[0]))).isDirectory() ? path.join(stage, children[0]) : stage;
      const manifest = metadata(JSON.parse(await fs.promises.readFile(path.join(base, 'manifest.json'), 'utf8')));
      if (base !== stage) await fs.promises.rename(base, final); else await fs.promises.rename(stage, final);
      let contentDigest;
      try {
        contentDigest = await computeContentDigest(final);
      } catch {
        await fs.promises.rm(final, { recursive: true, force: true });
        throw error('INVALID_EXTENSION_INPUT');
      }
      const hash = crypto.createHash('sha256').update(buffer).digest('hex');
      this.db.prepare('INSERT INTO extensions (id,name,version,description,manifest_version,archive_sha256,archive_size,content_sha256) VALUES (?,?,?,?,?,?,?,?)').run(id, manifest.name, manifest.version, manifest.description, manifest.manifestVersion, hash, buffer.length, contentDigest);
      return dto(this.db.prepare('SELECT * FROM extensions WHERE id=?').get(id));
    } catch (err) { await fs.promises.rm(stage, { recursive: true, force: true }); await fs.promises.rm(final, { recursive: true, force: true }); throw err.code ? err : error('INVALID_EXTENSION_INPUT'); }
  }
  setEnabled(id, enabled) { const row = this.row(id); if (row.state !== 'valid') throw error('EXTENSION_INVALID'); this.db.prepare('UPDATE extensions SET enabled=? WHERE id=?').run(enabled ? 1 : 0, id); const marker = path.join(this.root, id, '.enabled'); if (enabled) fs.writeFileSync(marker, 'true', { flag: 'w' }); else fs.rmSync(marker, { force: true }); return dto(this.db.prepare('SELECT * FROM extensions WHERE id=?').get(id)); }
  delete(id) { this.row(id); for (const profile of this.db.prepare('SELECT extensions FROM profiles').all()) { try { if (JSON.parse(profile.extensions || '[]').includes(id)) throw error('EXTENSION_IN_USE'); } catch (err) { if (err.code) throw err; } } fs.rmSync(path.join(this.root, id), { recursive: true, force: true }); this.db.prepare('DELETE FROM extensions WHERE id=?').run(id); }
  row(id) { if (!ID_RE.test(String(id))) throw error('INVALID_EXTENSION_INPUT'); const row = this.db.prepare('SELECT * FROM extensions WHERE id=?').get(id); if (!row) throw error('EXTENSION_NOT_FOUND'); return row; }
  async resolve(ids) {
    await this.reconcile();
    const root = await fs.promises.realpath(this.root);
    const out = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      const row = this.db.prepare("SELECT * FROM extensions WHERE id=? AND state='valid' AND enabled=1").get(id);
      if (!row) continue;
      try {
        const real = await fs.promises.realpath(path.join(root, row.id));
        if (!contained(root, real)) throw error('INVALID_EXTENSION_INPUT');
        // Content verification at the launch gate: tampering after publish or
        // after container recreate fails closed and never reaches CDP.
        if (row.content_sha256) {
          const digest = await computeContentDigest(real);
          if (digest !== row.content_sha256) { markInvalid(this.db, row.id); continue; }
        }
        out.push({ id: row.id, path: real });
      } catch { markInvalid(this.db, row.id); /* skipped */ }
    }
    return out;
  }
}
module.exports = { ExtensionCatalogue, ID_RE, MAX_ARCHIVE, resolveRuntimeId };
