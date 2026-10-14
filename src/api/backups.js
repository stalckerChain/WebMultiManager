'use strict';

/**
 * Runtime-internal backup export adapter (WMM-20261014-06 §4).
 *
 * Bearer-authenticated via the global runtime authMiddleware (core/app.js);
 * this router owns exactly two literal operations and nothing else:
 *   GET /backups            — JSON list of the user's own backups
 *   GET /backups/:filename  — byte stream of one backup, attachment
 *
 * Mounted at /api/internal in the per-user runtime container, so only the
 * control plane (which derives the per-user token server-side) can reach
 * it. This surface never exposes filesystem paths, directory names or
 * sidecar contents: filenames come from the strict allowlist, the list
 * DTO carries filename/size/created_at/integrity only.
 *
 * Download streams from disk (`createReadStream().pipe(res)`); the file
 * is never loaded into memory. Filename resolution is delegated to the
 * shared double-barrier module (regex + realpath containment); every
 * failure is the same indistinguishable 404 — never "missing" vs
 * "forbidden".
 */

const express = require('express');
const fs = require('fs');
const { notFound, serverError } = require('./errors');
const { logger } = require('../logger');
const { listBackups, resolveBackupPath } = require('../backup/export');
const { stageUploadedBackup, readRestoreMarker } = require('../backup/restore');

// Injectable seams (tests replace these without touching the filesystem).
let deps = {
  getBackupDir: null,
  getLiveDbPath: null,
};

function setBackupsRuntimeDepsForTesting(overrides) {
  if (overrides == null) {
    deps = { getBackupDir: null, getLiveDbPath: null };
    return;
  }
  deps = { ...deps, ...overrides };
}

function backupUnavailable(message) {
  const err = serverError(message);
  err.code = 'RUNTIME_UNAVAILABLE';
  return err;
}

const router = express.Router();

function restoreDirFor() {
  return deps.getBackupDir
    ? deps.getBackupDir()
    : require('../backup').getBackupDir();
}

// GET /backups — safe DTO list (no paths, no secrets).
router.get('/', (req, res) => {
  const dir = deps.getBackupDir ? deps.getBackupDir() : require('../backup').getBackupDir();
  const list = listBackups(dir);
  const marker = readRestoreMarker(dir);
  // restore_pending: есть ли staged-восстановление, ожидающее boot-apply.
  // pending_filename — только серверное staged-имя (не клиентское).
  const payload = Array.isArray(list) ? list : [];
  res.json(payload.map((b) => ({ ...b, restore_pending: marker !== null, pending_filename: marker ? marker.filename : null })));
});

// GET /backups/:filename — attachment stream, file never buffered.
router.get('/:filename', (req, res) => {
  const dir = deps.getBackupDir ? deps.getBackupDir() : require('../backup').getBackupDir();
  const filename = String(req.params.filename || '');
  const filePath = resolveBackupPath(dir, filename);
  if (!filePath) {
    // Indistinguishable 404: regex miss, symlink escape and missing file
    // all land here (TASK §4). Only the requested filename is logged.
    logger.warn({ filename }, '[INTERNAL] backup download rejected');
    throw notFound('Бэкап');
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') throw notFound('Бэкап');
    throw backupUnavailable('Runtime service is unavailable');
  }
  if (!stat.isFile()) throw notFound('Бэкап');
  res.setHeader('Content-Type', 'application/x-sqlite3');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Length', String(stat.size));
  const stream = fs.createReadStream(filePath);
  stream.on('error', (err) => {
    // The response header may already be flushed by the pipe; destroy the
    // socket instead of sending a late error body.
    logger.error({ err: err.message, filename }, '[INTERNAL] backup stream failed');
    res.destroy(err);
  });
  logger.info({ filename, size: stat.size }, '[INTERNAL] backup download');
  stream.pipe(res);
});

// POST /restore-stage — stage uploaded backup (WMM-20261014-07).
// express.raw buffers the bounded body (same precedent as extensions);
// validation (integrity + app tables) runs BEFORE anything is stored.
// Server generates the staged name; the client filename is never used.
//
// WMM-20261014-07 review B: oversize must be 413 (contract §5 п.4), not
// the generic 500 of the app-wide handler. Express body-parser throws
// entity.too.large before the route runs; this scoped middleware maps
// exactly that error (413 INVALID_RESTORE_INPUT). The shared handler
// in core/app.js stays untouched.
function restoreStageOversizeHandler(err, req, res, next) {
  if (err && err.type === 'entity.too.large') {
    logger.warn('[INTERNAL] restore-stage oversize rejected');
    return res.status(413).json({ error: { code: 'INVALID_RESTORE_INPUT', message: 'Restore backup too large' } });
  }
  return next(err);
}

router.post('/restore-stage', express.raw({ type: 'application/x-sqlite3', limit: '64mb' }), (req, res) => {
  try {
    if (req.get('content-type') !== 'application/x-sqlite3' || !Buffer.isBuffer(req.body)) {
      throw Object.assign(new Error(), { code: 'INVALID_RESTORE_INPUT' });
    }
    const dir = restoreDirFor();
    const result = stageUploadedBackup({
      backupDir: dir,
      buffer: req.body,
      appTables: require('../backup/restore').RUNTIME_APP_TABLES,
    });
    logger.info({ staged: result.staged, size: result.size }, '[INTERNAL] backup restore-stage');
    res.status(201).json(result);
  } catch (err) {
    send(res, err);
  }
}, restoreStageOversizeHandler);

function send(res, err) {
  const code = err && err.code;
  const status = code === 'INVALID_RESTORE_INPUT' ? 400 : 503;
  return res.status(status).json({ error: { code: code || 'RUNTIME_UNAVAILABLE', message: 'Restore staging failed' } });
}

module.exports = router;
module.exports.setBackupsRuntimeDepsForTesting = setBackupsRuntimeDepsForTesting;
module.exports.restoreStageOversizeHandler = restoreStageOversizeHandler;
