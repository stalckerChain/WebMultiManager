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

// Injectable seams (tests replace these without touching the filesystem).
let deps = {
  getBackupDir: null,
};

function setBackupsRuntimeDepsForTesting(overrides) {
  if (overrides == null) {
    deps = { getBackupDir: null };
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

// GET /backups — safe DTO list (no paths, no secrets).
router.get('/', (req, res) => {
  const dir = deps.getBackupDir ? deps.getBackupDir() : require('../backup').getBackupDir();
  const list = listBackups(dir);
  logger.info({ count: list.length }, '[INTERNAL] /api/internal/backups list');
  res.json(list);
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

module.exports = router;
module.exports.setBackupsRuntimeDepsForTesting = setBackupsRuntimeDepsForTesting;
