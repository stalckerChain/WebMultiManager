'use strict';

/**
 * Public backup validation + serializers (WMM-20261014-06 §5/§6).
 *
 * Both contours (user runtime relay and control-plane-local admin) share
 * this allowlist. The list DTO is exactly `{ filename, size, created_at,
 * integrity }` — no paths, no directory names, no sidecar keys beyond the
 * metadata, no secrets. Filenames are re-validated here against the same
 * strict regex the runtime adapter and the gateway use, so a malformed or
 * hostile name never reaches the filesystem layer at any boundary.
 *
 * All validation performs no filesystem or network I/O and never echoes
 * error detail from upstream.
 */

// MUST stay identical to src/backup/export.js (runtime adapter) and
// src/control-plane/runtime-gateway.js (gateway allowlist) — a
// deliberate triple allowlist pinned by tests at every layer; not
// sharing an import, because a shared module would drag ../logger
// across the CP/runtime boundary.
const BACKUP_FILENAME_RE = /^app_\d{8}_\d{6}(-\d+)?\.db$/;

function invalidBackupInput(message) {
  const err = new Error(message || 'Invalid backup input');
  err.code = 'INVALID_BACKUP_INPUT';
  return err;
}

function isValidBackupFilename(value) {
  return typeof value === 'string' && BACKUP_FILENAME_RE.test(value);
}

// No body and no query on any backup endpoint: list/download are pure
// reads. A query string is a stable 400 (cookie-export precedent).
function rejectQuery(req) {
  if (req.query && Object.keys(req.query).length > 0) throw invalidBackupInput('Query parameters are not accepted');
}

const INTEGRITY_VALUES = new Set(['ok', 'unknown']);

/**
 * Allowlist serializer for one list entry. Returns null on any deviation
 * so the router degrades to a fixed 503 instead of relaying upstream
 * content. created_at may be null; integrity falls back to 'unknown'
 * only for the exact known value set — arbitrary upstream strings are
 * dropped as malformed.
 *
 * WMM-20261014-07: restore_pending/pending_filename pass through as
 * strict booleans/strings (pending_filename is the server-generated
 * staged name or null). Unknown-typed values drop the entry.
 */
function serializeBackupEntry(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (typeof row.filename !== 'string' || !BACKUP_FILENAME_RE.test(row.filename)) return null;
  if (!Number.isInteger(row.size) || row.size < 0) return null;
  if (row.created_at !== null && row.created_at !== undefined && typeof row.created_at !== 'string') return null;
  if (row.integrity !== undefined && row.integrity !== null && typeof row.integrity !== 'string') return null;
  const integrity = typeof row.integrity === 'string' ? row.integrity : 'unknown';
  if (!INTEGRITY_VALUES.has(integrity)) return null;
  const out = {
    filename: row.filename,
    size: row.size,
    created_at: row.created_at === undefined ? null : row.created_at,
    integrity,
  };
  if (row.restore_pending !== undefined && row.restore_pending !== null) {
    if (typeof row.restore_pending !== 'boolean') return null;
    out.restore_pending = row.restore_pending;
    if (row.pending_filename !== undefined && row.pending_filename !== null) {
      if (typeof row.pending_filename !== 'string' || row.pending_filename === '') return null;
      out.pending_filename = row.pending_filename;
    }
  }
  return out;
}

function serializeBackupList(body) {
  if (!Array.isArray(body)) return null;
  const out = [];
  for (const row of body) {
    const item = serializeBackupEntry(row);
    if (!item) return null;
    out.push(item);
  }
  return out;
}

module.exports = {
  BACKUP_FILENAME_RE,
  invalidBackupInput,
  isValidBackupFilename,
  rejectQuery,
  serializeBackupEntry,
  serializeBackupList,
};
