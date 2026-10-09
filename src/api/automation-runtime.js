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
  router.get('/runs/active', asyncHandler(async (req, res) => {
    rejectQuery(req);
    // WMM-20261007-01: live concurrency accounting for the host-arbiter
    // manual gate. Counts runs holding a live slot (queued/running/
    // cancelling + internal waiting_lease/starting_browser); terminal runs
    // (completed/partial/failed/cancelled/timed_out) hold nothing.
    const { getDatabase } = require('../db');
    const row = getDatabase().prepare(
      "SELECT COUNT(*) AS c FROM automation_runs_v1 WHERE status IN ('queued','running','cancelling','waiting_lease','starting_browser')"
    ).get();
    res.json({ active: row ? row.c : 0 });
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
  // WMM-20261007-01: runtime scheduler v1 endpoints (host-arbiter dispatch).
  // Backed by automation_schedules_v1 + automation_schedule_occurrences_v1
  // in the per-user runtime SQLite. DTOs carry ids/names/times/statuses only.
  const SCHED_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const SCHED_PROFILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  function schedQueries() {
    const { getDatabase } = require('../db');
    const { createSchedulerV1Queries } = require('../scheduler/scheduler-v1');
    return createSchedulerV1Queries(getDatabase());
  }
  function schedDto(row) {
    if (!row || typeof row !== 'object') return null;
    return {
      id: row.id, projectName: row.project_name, profileId: row.profile_id || null,
      timeOfDay: row.time_of_day, daysOfWeek: JSON.parse(row.days_of_week || '[]'),
      timezone: row.timezone || 'UTC', isActive: !!row.is_active,
      nextFireAt: row.next_fire_at || null, lastFireAt: row.last_fire_at || null,
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }
  function occDto(row) {
    if (!row || typeof row !== 'object') return null;
    return {
      id: row.id, scheduleId: row.schedule_id, projectName: row.project_name,
      profileId: row.profile_id || null, status: row.status,
      plannedStartAt: row.planned_start_at, scheduledFor: row.scheduled_for,
      grantId: row.grant_id || null, grantedAt: row.granted_at || null,
      runId: row.run_id || null, attemptCount: row.attempt_count || 0,
      errorCode: row.error_code || null, createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }
  function schedInputError(body, partial) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return 'Invalid schedule input';
    const keys = Object.keys(body);
    const allowed = partial
      ? ['timeOfDay', 'daysOfWeek', 'timezone', 'isActive']
      : ['projectName', 'profileId', 'timeOfDay', 'daysOfWeek', 'timezone', 'isActive', 'missedPolicy'];
    if (keys.some((k) => !allowed.includes(k))) return 'Invalid schedule input';
    if (!partial) {
      if (typeof body.projectName !== 'string' || !body.projectName.trim() || body.projectName.length > 128) return 'Invalid schedule input';
      if (typeof body.profileId !== 'string' || !SCHED_PROFILE_RE.test(body.profileId)) return 'Invalid schedule input';
      if (body.missedPolicy !== undefined && body.missedPolicy !== 'skip' && body.missedPolicy !== 'run_once') return 'Invalid schedule input';
    }
    if (body.timeOfDay !== undefined && !/^([01]\d|2[0-3]):([0-5]\d)$/.test(body.timeOfDay)) return 'Invalid schedule input';
    if (body.daysOfWeek !== undefined) {
      const d = body.daysOfWeek;
      if (!Array.isArray(d) || !d.length || d.length > 7 || new Set(d).size !== d.length || d.some((x) => !Number.isInteger(x) || x < 0 || x > 6)) return 'Invalid schedule input';
    }
    if (body.timezone !== undefined && (typeof body.timezone !== 'string' || !body.timezone.length || body.timezone.length > 64)) return 'Invalid schedule input';
    if (body.isActive !== undefined && typeof body.isActive !== 'boolean') return 'Invalid schedule input';
    return null;
  }
  router.get('/schedules', asyncHandler(async (req, res) => {
    rejectQuery(req);
    const { getDatabase } = require('../db');
    const all = getDatabase().prepare('SELECT * FROM automation_schedules_v1 ORDER BY created_at ASC').all();
    res.json({ items: all.map(schedDto).filter(Boolean) });
  }));
  router.post('/schedules', asyncHandler(async (req, res) => {
    rejectQuery(req);
    const err = schedInputError(req.body, false);
    if (err) throw stable(400, 'INVALID_SCHEDULE_INPUT', err);
    // WMM-20261010-02: scan-level project gate (defense in depth — CP has
    // already refused disabled/unknown before proxying here). Same catalogue
    // root the tick resolves its snapshots from (env WEBMM_CATALOGUE_ROOT).
    // No policy in the runtime by design (policy file is CP-only).
    const { scanCatalogue, getCatalogueRoot } = require('../control-plane/catalogue-policy');
    const record = scanCatalogue(getCatalogueRoot(process.env)).get(req.body.projectName.trim());
    if (!record) throw stable(404, 'PROJECT_NOT_FOUND', 'Project not found');
    if (!record.valid) throw stable(409, 'PROJECT_UNAVAILABLE', 'Automation source is unavailable');
    const { v4: uuidv4 } = require('uuid');
    const { computeNextFromTimeOfDay } = require('../scheduler/scheduler-v1');
    const b = req.body;
    const next = computeNextFromTimeOfDay(new Date(), b.timeOfDay, b.daysOfWeek, b.timezone || 'UTC');
    const sq = schedQueries();
    const created = sq.create({
      id: uuidv4(), userId: 'runtime-owner', projectName: b.projectName.trim(),
      profileId: b.profileId, templateRunId: uuidv4(), cronExpr: null,
      timeOfDay: b.timeOfDay, daysOfWeek: JSON.stringify(b.daysOfWeek),
      timezone: b.timezone || 'UTC', isActive: b.isActive === false ? 0 : 1,
      nextFireAt: next ? next.toISOString() : null, lastFireAt: null,
    });
    res.status(201).json(schedDto(created));
  }));
  router.get('/schedules/:id', asyncHandler(async (req, res) => {
    rejectQuery(req);
    if (!SCHED_ID_RE.test(req.params.id)) throw stable(400, 'INVALID_SCHEDULE_INPUT', 'Invalid schedule id');
    const sq = schedQueries();
    const row = sq.getSchedule(req.params.id);
    if (!row) throw stable(404, 'SCHEDULE_NOT_FOUND', 'Schedule not found');
    res.json(schedDto(row));
  }));
  router.patch('/schedules/:id', asyncHandler(async (req, res) => {
    rejectQuery(req);
    if (!SCHED_ID_RE.test(req.params.id)) throw stable(400, 'INVALID_SCHEDULE_INPUT', 'Invalid schedule id');
    const err = schedInputError(req.body, true);
    if (err) throw stable(400, 'INVALID_SCHEDULE_INPUT', err);
    const { getDatabase } = require('../db');
    const sq = schedQueries();
    const row = sq.getSchedule(req.params.id);
    if (!row) throw stable(404, 'SCHEDULE_NOT_FOUND', 'Schedule not found');
    const b = req.body;
    const { computeNextFromTimeOfDay: nextFn } = require('../scheduler/scheduler-v1');
    let nextFire = row.next_fire_at;
    if (b.timeOfDay !== undefined || b.daysOfWeek !== undefined) {
      const tod = b.timeOfDay !== undefined ? b.timeOfDay : row.time_of_day;
      const dow = b.daysOfWeek !== undefined ? b.daysOfWeek : JSON.parse(row.days_of_week || '[]');
      const nx = nextFn(new Date(), tod, dow, b.timezone !== undefined ? b.timezone : (row.timezone || 'UTC'));
      nextFire = nx ? nx.toISOString() : null;
    }
    getDatabase().prepare('UPDATE automation_schedules_v1 SET time_of_day = ?, days_of_week = ?, timezone = ?, is_active = ?, next_fire_at = ?, updated_at = ? WHERE id = ?').run(
      b.timeOfDay !== undefined ? b.timeOfDay : row.time_of_day,
      JSON.stringify(b.daysOfWeek !== undefined ? b.daysOfWeek : JSON.parse(row.days_of_week || '[]')),
      b.timezone !== undefined ? b.timezone : (row.timezone || 'UTC'),
      b.isActive !== undefined ? (b.isActive ? 1 : 0) : row.is_active,
      nextFire, new Date().toISOString(), req.params.id,
    );
    res.json(schedDto(sq.getSchedule(req.params.id)));
  }));
  router.delete('/schedules/:id', asyncHandler(async (req, res) => {
    rejectQuery(req);
    if (!SCHED_ID_RE.test(req.params.id)) throw stable(400, 'INVALID_SCHEDULE_INPUT', 'Invalid schedule id');
    const { getDatabase } = require('../db');
    const sq = schedQueries();
    const row = sq.getSchedule(req.params.id);
    if (!row) throw stable(404, 'SCHEDULE_NOT_FOUND', 'Schedule not found');
    getDatabase().prepare('DELETE FROM automation_schedules_v1 WHERE id = ?').run(req.params.id);
    res.json({ status: 'deleted' });
  }));
  router.get('/schedules/:id/occurrences', asyncHandler(async (req, res) => {
    rejectQuery(req);
    if (!SCHED_ID_RE.test(req.params.id)) throw stable(400, 'INVALID_SCHEDULE_INPUT', 'Invalid schedule id');
    const sq = schedQueries();
    if (!sq.getSchedule(req.params.id)) throw stable(404, 'SCHEDULE_NOT_FOUND', 'Schedule not found');
    // WMM-20261009-01 (owner-approved scope deviation): recent-50 across all
    // dispatch stages, not pending-only — otherwise the UI can never render
    // offered/granted/executing/terminal indicators from occDto.
    res.json({ items: sq.getRecentBySchedule(req.params.id).map(occDto).filter(Boolean) });
  }));
  router.post('/schedules/:id/run-now', asyncHandler(async (req, res) => {
    rejectQuery(req);
    if (!SCHED_ID_RE.test(req.params.id)) throw stable(400, 'INVALID_SCHEDULE_INPUT', 'Invalid schedule id');
    if (req.body && (typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length)) throw stable(400, 'INVALID_SCHEDULE_INPUT', 'Request body must be empty');
    const { v4: uuidv4 } = require('uuid');
    const sq = schedQueries();
    const sched = sq.getSchedule(req.params.id);
    if (!sched) throw stable(404, 'SCHEDULE_NOT_FOUND', 'Schedule not found');
    const now = new Date().toISOString();
    try {
      sq.createOccurrences([{
        id: uuidv4(), schedule_id: sched.id, user_id: sched.user_id,
        project_name: sched.project_name, profile_id: sched.profile_id,
        template_run_id: sched.template_run_id, run_id: null, run_manifest: null,
        task_ids_json: sched.profile_id ? JSON.stringify([sched.profile_id]) : null,
        status: 'pending', planned_start_at: now, scheduled_for: now,
        granted_at: null, grant_id: null, completed_at: null,
        error_code: null, error_message: null, attempt_count: 0, next_retry_at: null,
        created_at: now, updated_at: now,
      }]);
    } catch (e) {
      if (String(e.message || '').includes('UNIQUE')) throw stable(409, 'SCHEDULE_CONFLICT', 'Occurrence already exists');
      throw e;
    }
    const pending = sq.getPendingBySchedule(req.params.id);
    res.status(201).json(occDto(pending[pending.length - 1]));
  }));
  router.post('/occurrences/:id/cancel', asyncHandler(async (req, res) => {
    rejectQuery(req);
    if (!SCHED_ID_RE.test(req.params.id)) throw stable(400, 'INVALID_SCHEDULE_INPUT', 'Invalid occurrence id');
    if (req.body && (typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length)) throw stable(400, 'INVALID_SCHEDULE_INPUT', 'Request body must be empty');
    const sq = schedQueries();
    const occ = sq.getOccurrence(req.params.id);
    if (!occ) throw stable(404, 'SCHEDULE_NOT_FOUND', 'Occurrence not found');
    if (!['pending', 'offered'].includes(occ.status)) throw stable(409, 'SCHEDULE_CONFLICT', 'Only pending occurrences can be cancelled');
    res.json(occDto(sq.updateStatus(req.params.id, 'cancelled')));
  }));
  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (err && typeof err.status === 'number' && typeof err.code === 'string') return sendStable(res, err);
    return sendStable(res, stable(503, 'RUNTIME_UNAVAILABLE', 'Automation executor is unavailable'));
  });
  return router;
}

module.exports = { createAutomationRuntimeRouter, dto, safeRunDto, taskDto, MAX_LOG_RESPONSE_BYTES, PUBLIC_RUN_FAILURES };
