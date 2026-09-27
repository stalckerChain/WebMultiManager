'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const { badRequest, notFound, conflict, serviceUnavailable, asyncHandler } = require('./errors');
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
  if (Object.keys(req.query || {}).length) throw badRequest('Query parameters are not allowed');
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
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !['snapshot', 'profileId'].includes(key))) throw badRequest('Invalid automation request');
    try { const active = getExecutor(); const run = active.submit(body); return res.status(202).json(dto(run)); } catch (err) {
      if (['INVALID_REQUEST', 'INVALID_MANIFEST'].includes(err.code)) throw badRequest('Invalid automation request');
      if (err.code === 'PROFILE_BUSY') throw conflict('Profile is busy');
      if (['MANIFEST_MISMATCH', 'ENTRYPOINT_MISMATCH', 'MANIFEST_UNAVAILABLE'].includes(err.code)) throw conflict('Automation manifest is unavailable or changed');
      throw serviceUnavailable('Automation executor is unavailable');
    }
  }));
  router.get('/runs/:id', asyncHandler(async (req, res) => {
    rejectQuery(req);
    if (!RUN_ID_RE.test(req.params.id)) throw badRequest('Invalid run id');
    const active = getExecutor(); const run = active.queries.getRun(req.params.id); if (!run) throw notFound('Run');
    res.json(dto(run));
  }));
  router.post('/runs/:id/cancel', asyncHandler(async (req, res) => {
    rejectQuery(req);
    if (!RUN_ID_RE.test(req.params.id)) throw badRequest('Invalid run id');
    if (req.body && (typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length)) throw badRequest('Request body must be empty');
    const active = getExecutor(); const run = active.cancel(req.params.id); if (!run) throw notFound('Run');
    res.json(dto(run));
  }));
  router.get('/runs/:id/log', asyncHandler(async (req, res) => {
    rejectQuery(req);
    if (!RUN_ID_RE.test(req.params.id)) throw badRequest('Invalid run id');
    const active = getExecutor(); const run = active.queries.getRun(req.params.id); if (!run) throw notFound('Run');
    const logPath = safeLogPath(active, run.id);
    let output = Buffer.alloc(0);
    if (logPath) {
      try {
        const size = fs.statSync(logPath).size;
        const fd = fs.openSync(logPath, 'r');
        try { output = Buffer.alloc(Math.min(size, MAX_LOG_RESPONSE_BYTES)); fs.readSync(fd, output, 0, output.length, Math.max(0, size - output.length)); } finally { fs.closeSync(fd); }
      } catch { output = Buffer.alloc(0); }
    }
    res.type('text/plain').send(output);
  }));
  return router;
}

module.exports = { createAutomationRuntimeRouter, dto, MAX_LOG_RESPONSE_BYTES };
