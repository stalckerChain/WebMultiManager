'use strict';

/**
 * Shared backup export surface (WMM-20261014-06).
 *
 * Used by both contours of the same boundary: the per-user runtime
 * (src/api/backups.js, Bearer-only, mounted under /api/internal) and the
 * control-plane admin endpoints (/api/v1/operator/backups, admin session).
 *
 * The module is read-only by construction: it lists `app_<stamp>.db`
 * backups and their sidecar metadata, and resolves one filename to a
 * contained absolute path. It never writes, deletes, moves or touches
 * anything else in the directory.
 *
 * Security contract (double barrier):
 *   1. strict filename regex — traversal, encoded slashes, null bytes and
 *      absolute paths never match;
 *   2. realpath containment — a symlink inside the backups directory that
 *      points outside fails resolution even though its name matches.
 *
 * Both failures collapse to the same result: `resolveBackupPath` returns
 * null, so callers answer an indistinguishable 404 (never "missing" vs
 * "forbidden"). No path, secret or directory name ever enters a response,
 * log, error or audit record.
 */

const fs = require('fs');
const path = require('path');
const { BACKUP_PREFIX, sidecarPathFor } = require('./index');

// Strict backup filename: `app_YYYYMMDD_HHMMSS.db` with optional `-N`
// collision suffix. Anything else — traversal, absolute paths, null bytes,
// encoded slashes, directory separators — is rejected before any filesystem
// contact, so the check cannot be tricked by the OS.
// MUST stay identical to src/control-plane/runtime-gateway.js (gateway
// allowlist) and src/control-plane/backup-serializers.js (CP allowlist
// serializer) — a deliberate triple allowlist pinned by tests at every
// layer; not sharing an import, because a shared module would drag
// ../logger across the CP/runtime boundary.
const BACKUP_FILENAME_RE = /^app_\d{8}_\d{6}(-\d+)?\.db$/;

/**
 * Read sidecar metadata for one backup. Missing or malformed sidecar is not
 * an error: `integrity` degrades to 'unknown' (historical backups without
 * sidecar stay listable). Only the known metadata fields are returned.
 */
function readSidecarMeta(backupPath) {
  const meta = { created_at: null, integrity: 'unknown' };
  let raw;
  try {
    raw = fs.readFileSync(sidecarPathFor(backupPath), 'utf8');
  } catch {
    return meta;
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (typeof parsed.created_at === 'string') meta.created_at = parsed.created_at;
      if (typeof parsed.integrity === 'string') meta.integrity = parsed.integrity;
    }
  } catch {
    // Malformed sidecar behaves exactly like a missing one.
  }
  return meta;
}

/**
 * List backups in `dir` as safe DTOs: filename, size, created_at, integrity.
 * Non-`app_*.db` entries are skipped; unreadable entries are skipped with a
 * warning. Never returns paths, directory names or sidecar contents beyond
 * the four DTO fields.
 *
 * @returns {Array<{filename: string, size: number, created_at: string|null,
 *                  integrity: string}>} sorted by filename
 */
function listBackups(dir) {
  if (typeof dir !== 'string' || dir === '') return [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // Missing directory (fresh deployment) lists as empty, not an error.
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const filename = entry.name;
    if (!BACKUP_FILENAME_RE.test(filename)) continue;
    let stat;
    try {
      stat = fs.statSync(path.join(dir, filename));
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const meta = readSidecarMeta(path.join(dir, filename));
    out.push({
      filename,
      size: stat.size,
      created_at: meta.created_at,
      integrity: meta.integrity,
    });
  }
  out.sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
  return out;
}

/**
 * Resolve one filename inside `dir` to its absolute path, or null when the
 * name is not an allowlisted backup or the file escapes the directory.
 *
 * Double barrier (TASK §4): strict regex first (no filesystem contact for
 * hostile names), then realpath containment (symlink aliases). A failing
 * result is indistinguishable from a nonexistent file — callers map it to
 * 404 without ever saying why.
 *
 * @param {string} dir backups directory
 * @param {string} filename untrusted filename from the URL segment
 * @returns {string|null} contained absolute path, or null
 */
function resolveBackupPath(dir, filename) {
  if (typeof dir !== 'string' || dir === '') return null;
  if (typeof filename !== 'string' || !BACKUP_FILENAME_RE.test(filename)) return null;
  const candidate = path.join(dir, filename);
  let realDir;
  try {
    realDir = fs.realpathSync(dir);
  } catch {
    return null;
  }
  let realFile;
  try {
    realFile = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  if (realFile !== realDir + path.sep + filename) return null;
  // The realpath check covers directories and aliases; stat only decides
  // regular-file-ness. The matched filename guarantees the suffix.
  try {
    if (!fs.statSync(realFile).isFile()) return null;
  } catch {
    return null;
  }
  return realFile;
}

module.exports = {
  BACKUP_FILENAME_RE,
  BACKUP_PREFIX,
  listBackups,
  readSidecarMeta,
  resolveBackupPath,
};
