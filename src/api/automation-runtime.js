'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const { asyncHandler } = require('./errors');

// WMM-20260930-04: automation runtime router extended for multi-profile runs.
// Accepts { snapshot, profileIds, maxParallel } in addition to the legacy
// single { snapshot, profileId } shape (backward compatible).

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

const PUBLIC_RUN_FAILURES = new Set([
  'MANIFEST_MISMATCH', 'ENTRYPOINT_MISMATCH', 'MANIFEST_UNAVAILABLE',
  'PROCESS_FAILED', 'PROCESS_START_FAILED', 'BROWSER_START_FAILED',
  'EXECUTION_SETUP_FAILED', 'EXECUTOR_UNAVAILABLE', 'TIMED_OUT',
  'LEASE_WAIT_TIMEOUT', 'INTERRUPTED_BY_RESTART', 'PARTIAL_FAILURE',
]);

// Internal task states (waiting_lease, starting_browser, cancelling) never
// cross the runtime boundary: the control-plane allowlist accepts only the
// public subset, and an unmapped state would surface as RUNTIME_UNAVAILABLE.
// Bucket deterministically: queued-family → queued, draining → running.
const PUBLIC_TASK_STATUS = new Map([
  ['queued', 'queued'],
  ['waiting_lease', 'queued'],
  ['starting_browser', 'queued'],
  ['running', 'running'],
  ['cancelling', 'running'],
  ['completed', 'completed'],
  ['failed', 'failed'],
  ['cancelled', 'cancelled'],
  ['timed_out', 'timed_out'],
]);

function taskDto(task) {
  if (!task) return null;
  const status = PUBLIC_TASK_STATUS.get(task.status);
  // Unknown state is a product bug: fail closed with no internal leak.
  if (!status) return null;
  return {
    taskId: task.id,
    profileId: task.profile_id,
    status,
    exitCode: task.exit_code !== null && task.exit_code !== undefined ? task.exit_code : null,
    createdAt: task.created_at || null,
    startedAt: task.started_at || null,
    completedAt: task.completed_at || null,
    failure: task.error_code || null,
  };
}

// safeRunDto never leaks CDP endpoints, context paths, tokens, or internal
// error codes. Task failures are bucketed to the public set.
function safeRunDto(run, tasks) {
  if (!run) return null;
  const status = run.status;
  if (!['queued', 'running', 'cancelling', 'completed', 'partial', 'failed', 'cancelled', 'timed_out'].includes(status)) return null;
  const taskDtos = (tasks || []).map(taskDto).filter(Boolean);
  return {
    runId: run.id,
    projectId: run.project_id,
    profileId: run.profile_id,
    maxParallel: typeof run.max_parallel === 'number' ? run.max_parallel : null,
    status,
    createdAt: run.created_at,
    startedAt: run.started_at || null,
    completedAt: run.completed_at || null,
    tasks: taskDtos,
    ...(run.error_code ? { failure: { code: PUBLIC_RUN_FAILURES.has(run.error_code) ? run.error_code : 'EXECUTION_FAILED', message: 'Automation run failed' } } : {}),
  };
}

function dto(run, tasks) {
  if (!run) return null;
  return {
    runId: run.id,
    projectId: run.project_id,
    profileId: run.profile_id,
    maxParallel: typeof run.max_parallel === 'number' ? run.max_parallel : null,
    status: run.status,
    createdAt: run.created_at,
    startedAt: run.started_at || null,
    completedAt: run.completed_at || null,
    tasks: (tasks || []).map(taskDto).filter(Boolean),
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
  // WMM-20260930-04: accepts { snapshot, profileIds[], maxParallel? } OR legacy
  // { snapshot, profileId }. Control plane normalizes; runtime validates.
  router.post('/runs', asyncHandler(async (req, res) => {
    rejectQuery(req);
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw stable(400, 'INVALID_RUN_INPUT', 'Invalid automation request');
    const keys = Object.keys(body);
    const isMulti = keys.includes('profileIds');
    const isLegacy = keys.includes('profileId');
    const allowedMulti = ['snapshot', 'profileIds', 'maxParallel'];
    const allowedLegacy = ['snapshot', 'profileId'];
    if (isMulti && isLegacy) throw stable(400, 'INVALID_RUN_INPUT', 'Cannot mix profileId and profileIds');
    if (isMulti && keys.some((k) => !allowedMulti.includes(k))) throw stable(400, 'INVALID_RUN_INPUT', 'Invalid automation request');
    if (isLegacy && keys.some((k) => !allowedLegacy.includes(k))) throw stable(400, 'INVALID_RUN_INPUT', 'Invalid automation request');
    if (!isMulti && !isLegacy) throw stable(400, 'INVALID_RUN_INPUT', 'Invalid automation request');
    try {
      const active = getExecutor();
      const run = active.submit({ snapshot: body.snapshot, profileIds: body.profileIds, profileId: body.profileId, maxParallel: body.maxParallel });
      return res.status(202).json(dto(run, active.queries.getTasks(run.id)));
    } catch (err) {
      if (['INVALID_REQUEST', 'INVALID_MANIFEST'].includes(err.code)) throw stable(400, 'INVALID_RUN_INPUT', 'Invalid automation request');
      if (err.code === 'INVALID_RUN_INPUT') throw stable(400, 'INVALID_RUN_INPUT', 'Invalid automation request');
      if (err.code === 'PROFILE_BUSY') throw stable(409, 'PROFILE_BUSY', 'Profile is busy');
      if (['MANIFEST_MISMATCH', 'ENTRYPOINT_MISMATCH'].includes(err.code)) throw stable(409, 'PROJECT_SOURCE_CHANGED', 'Automation source changed');
      if (err.code === 'MANIFEST_UNAVAILABLE') throw stable(409, 'PROJECT_UNAVAILABLE', 'Automation source is unavailable');
      if (err.code === 'EXECUTOR_UNAVAILABLE') throw stable(503, 'RUNTIME_UNAVAILABLE', 'Automation executor is unavailable');
      // Any other error (including unknown codes) maps to a stable 503 with
      // a fixed message. Internal codes/messages/stacks never cross the
      // runtime boundary.
      throw stable(503, 'RUNTIME_UNAVAILABLE', 'Automation executor is unavailable');
    }
  }));
  router.get('/runs/:id', asyncHandler(async (req, res) => {
    rejectQuery(req);
    if (!RUN_ID_RE.test(req.params.id)) throw stable(400, 'INVALID_RUN_INPUT', 'Invalid run id');
    const active = getExecutor();
    const run = active.queries.getRun(req.params.id);
    if (!run) throw stable(404, 'RUN_NOT_FOUND', 'Run not found');
    res.json(safeRunDto(run, active.queries.getTasks(run.id)));
  }));
  router.post('/runs/:id/cancel', asyncHandler(async (req, res) => {
    rejectQuery(req);
    if (!RUN_ID_RE.test(req.params.id)) throw stable(400, 'INVALID_RUN_INPUT', 'Invalid run id');
    if (req.body && (typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length)) throw stable(400, 'INVALID_RUN_INPUT', 'Request body must be empty');
    const active = getExecutor();
    const run = active.cancel(req.params.id);
    if (!run) throw stable(404, 'RUN_NOT_FOUND', 'Run not found');
    res.json(safeRunDto(active.queries.getRun(req.params.id), active.queries.getTasks(req.params.id)));
  }));
  router.get('/runs/:id/log', asyncHandler(async (req, res) => {
    rejectQuery(req);
    if (!RUN_ID_RE.test(req.params.id)) throw stable(400, 'INVALID_RUN_INPUT', 'Invalid run id');
    const active = getExecutor();
    const run = active.queries.getRun(req.params.id);
    if (!run) throw stable(404, 'RUN_NOT_FOUND', 'Run not found');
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

module.exports = { createAutomationRuntimeRouter, dto, safeRunDto, taskDto, MAX_LOG_RESPONSE_BYTES, PUBLIC_RUN_FAILURES };
