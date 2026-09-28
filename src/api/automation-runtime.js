'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const { asyncHandler } = require('./errors');

// Stable private-adapter error codes (WMM-20260930-01 §4.1/§4.2). The body
// carries only a fixed safe message and the stable code; the control plane
// maps these 1:1 to public DTO errors and never relays anything else.
function stable(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.safeMessage = message;
  return err;
}

function sendStable(res, err) {
  const status = Number.isInteger(err.status) ? err.status : 503;
  const code = typeof err.code === 'string' ? err.code : 'RUNTIME_UNAVAILABLE';
  const message = typeof err.safeMessage === 'string' ? err.safeMessage : 'Automation executor is unavailable';
  return res.status(status).json({ error: message, code });
}
const { AutomationV1Executor } = require('../services/automation-v1-executor');

const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_LOG_RESPONSE_BYTES = 64 * 1024;

function dto(run) {
  if (!run) return null;
  return {
    runId: run.id,
    projectId: run.project_id,
    profileId: run.profile_id,
    status: run.status,
    createdAt: run.created_at,
    startedAt: run.started_at || null,
    completedAt: run.completed_at || null,
    failure: run.error_code || null,
  };
}

function rejectQuery(req) {
  if (Object.keys(req.query || {}).length) throw stable(400, 'INVALID_RUN_INPUT', 'Query parameters are not allowed');
}

function safeLogPath(executor, runId) {
  const base = path.resolve(executor.dataDir, 'automation-v1', 'runs', runId);
  const logPath = path.join(base, 'run.log');
  try {
    const dir = fs.lstatSync(base);
    const log = fs.lstatSync(logPath);
    if (!dir.isDirectory() || dir.isSymbolicLink() || !log.isFile() || log.isSymbolicLink()) return null;
    return logPath;
  } catch { return null; }
}

function createAutomationRuntimeRouter(deps = {}) {
  let executor = deps.executor || null;
  const getExecutor = () => {
    if (!executor) executor = new AutomationV1Executor(deps);
    return executor;
  };
  const router = express.Router();
  router.post('/runs', asyncHandler(async (req, res) => {
    rejectQuery(req);
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !['snapshot', 'profileId'].includes(key))) throw stable(400, 'INVALID_RUN_INPUT', 'Invalid automation request');
    try { const active = getExecutor(); const run = active.submit(body); return res.status(202).json(dto(run)); } catch (err) {
      if (['INVALID_REQUEST', 'INVALID_MANIFEST'].includes(err.code)) throw stable(400, 'INVALID_RUN_INPUT', 'Invalid automation request');
      if (err.code === 'PROFILE_BUSY') throw stable(409, 'PROFILE_BUSY', 'Profile is busy');
      if (['MANIFEST_MISMATCH', 'ENTRYPOINT_MISMATCH'].includes(err.code)) throw stable(409, 'PROJECT_SOURCE_CHANGED', 'Automation source changed');
      if (err.code === 'MANIFEST_UNAVAILABLE') throw stable(409, 'PROJECT_UNAVAILABLE', 'Automation source is unavailable');
      throw stable(503, 'RUNTIME_UNAVAILABLE', 'Automation executor is unavailable');
    }
  }));
  router.get('/runs/:id', asyncHandler(async (req, res) => {
    rejectQuery(req);
    if (!RUN_ID_RE.test(req.params.id)) throw stable(400, 'INVALID_RUN_INPUT', 'Invalid run id');
    const active = getExecutor(); const run = active.queries.getRun(req.params.id); if (!run) throw stable(404, 'RUN_NOT_FOUND', 'Run not found');
    res.json(dto(run));
  }));
  router.post('/runs/:id/cancel', asyncHandler(async (req, res) => {
    rejectQuery(req);
    if (!RUN_ID_RE.test(req.params.id)) throw stable(400, 'INVALID_RUN_INPUT', 'Invalid run id');
    if (req.body && (typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length)) throw stable(400, 'INVALID_RUN_INPUT', 'Request body must be empty');
    const active = getExecutor(); const run = active.cancel(req.params.id); if (!run) throw stable(404, 'RUN_NOT_FOUND', 'Run not found');
    res.json(dto(run));
  }));
  router.get('/runs/:id/log', asyncHandler(async (req, res) => {
    rejectQuery(req);
    if (!RUN_ID_RE.test(req.params.id)) throw stable(400, 'INVALID_RUN_INPUT', 'Invalid run id');
    const active = getExecutor(); const run = active.queries.getRun(req.params.id); if (!run) throw stable(404, 'RUN_NOT_FOUND', 'Run not found');
    // run.log is created synchronously at submit, so a missing/unreadable
    // log for a known run is an unrecoverable read, never an empty tail.
    const logPath = safeLogPath(active, run.id);
    if (!logPath) throw stable(503, 'RUN_LOG_UNAVAILABLE', 'Run log is unavailable');
    let output;
    try {
      const size = fs.statSync(logPath).size;
      const fd = fs.openSync(logPath, 'r');
      try { output = Buffer.alloc(Math.min(size, MAX_LOG_RESPONSE_BYTES)); fs.readSync(fd, output, 0, output.length, Math.max(0, size - output.length)); } finally { fs.closeSync(fd); }
    } catch { throw stable(503, 'RUN_LOG_UNAVAILABLE', 'Run log is unavailable'); }
    res.type('text/plain').send(output);
  }));
  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (err && typeof err.status === 'number' && typeof err.code === 'string') return sendStable(res, err);
    return sendStable(res, stable(503, 'RUNTIME_UNAVAILABLE', 'Automation executor is unavailable'));
  });
  return router;
}

module.exports = { createAutomationRuntimeRouter, dto, MAX_LOG_RESPONSE_BYTES };
