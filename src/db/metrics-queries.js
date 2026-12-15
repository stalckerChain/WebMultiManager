'use strict';

/**
 * Runtime metrics queries (WMM-20261216-01, TS §23.3 Metrics MVP).
 *
 * Read-only COUNT/GROUP BY aggregates over the runtime SQLite. Prepared
 * once, deterministic, bounded: results are numbers and state enums only —
 * never paths, credentials or error strings (TS §23.2 / §21.1).
 *
 * Semantics notes (also documented in docs/API.md):
 * - browser_instances terminal rows are pruned (TERMINAL_RETENTION_PER_PROFILE),
 *   so failed counts and start-duration aggregates describe the CURRENT
 *   snapshot / recent rows, not cumulative history;
 * - duration aggregates cover rows that have both timestamps (running_at is
 *   an additive column — pre-migration rows contribute only task durations).
 */

const INSTANCE_STATES = Object.freeze(['starting', 'running', 'stopping', 'stopped', 'failed', 'orphaned']);
const LEASE_STATES = Object.freeze(['acquiring', 'active', 'releasing', 'failed']);
const LEASE_OWNER_TYPES = Object.freeze(['manual', 'automation']);
const TASK_STATES = Object.freeze([
  'queued', 'waiting_lease', 'starting_browser', 'running',
  'completed', 'cancelling', 'cancelled', 'failed', 'timed_out',
]);
const RUN_STATES = Object.freeze([
  'queued', 'running', 'completed', 'partial', 'cancelling',
  'failed', 'cancelled', 'timed_out',
]);

function zeroMap(states) {
  const out = {};
  for (const s of states) out[s] = 0;
  return out;
}

function fillCounts(out, rows, keyField) {
  for (const row of rows) {
    const key = row[keyField];
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      out[key] = Number(row.c) || 0;
    }
  }
  return out;
}

function createMetricsQueries(db) {
  if (!db) throw new Error('createMetricsQueries requires a database');

  const instanceCountsStmt = db.prepare(
    'SELECT state, COUNT(*) AS c FROM browser_instances GROUP BY state',
  );
  const leaseCountsStmt = db.prepare(
    'SELECT owner_type, state, COUNT(*) AS c FROM profile_leases GROUP BY owner_type, state',
  );
  const taskCountsStmt = db.prepare(
    'SELECT status, COUNT(*) AS c FROM automation_run_tasks_v1 GROUP BY status',
  );
  const runCountsStmt = db.prepare(
    'SELECT status, COUNT(*) AS c FROM automation_runs_v1 GROUP BY status',
  );
  // Browser start duration: started_at (acquire) -> running_at (markRunning).
  // julianday math on ISO-8601 TEXT timestamps; ms precision is plenty here.
  const startDurationStmt = db.prepare(`
    SELECT COUNT(*) AS samples,
           AVG((julianday(running_at) - julianday(started_at)) * 86400000.0) AS avg_ms,
           MAX((julianday(running_at) - julianday(started_at)) * 86400000.0) AS max_ms
    FROM browser_instances
    WHERE running_at IS NOT NULL AND started_at IS NOT NULL
      AND julianday(running_at) >= julianday(started_at)
  `);
  const taskDurationStmt = db.prepare(`
    SELECT COUNT(*) AS samples,
           AVG((julianday(completed_at) - julianday(started_at)) * 86400000.0) AS avg_ms,
           MAX((julianday(completed_at) - julianday(started_at)) * 86400000.0) AS max_ms
    FROM automation_run_tasks_v1
    WHERE started_at IS NOT NULL AND completed_at IS NOT NULL
      AND julianday(completed_at) >= julianday(started_at)
  `);
  // Scheduler lag input: the oldest still-pending occurrence (non-terminal
  // states only). lag = now - oldest planned_start_at (clamped at 0).
  const oldestPendingStmt = db.prepare(`
    SELECT MIN(planned_start_at) AS oldest
    FROM automation_schedule_occurrences_v1
    WHERE status IN ('pending','offered','granted','executing')
  `);
  const activeSchedulesStmt = db.prepare(
    'SELECT COUNT(*) AS c FROM automation_schedules_v1 WHERE is_active = 1',
  );
  const lastTickStmt = db.prepare(
    "SELECT value FROM system_config WHERE key = 'scheduler_last_tick_at'",
  );

  function countBrowserInstancesByState() {
    return fillCounts(zeroMap(INSTANCE_STATES), instanceCountsStmt.all(), 'state');
  }

  function countLeasesByOwnerAndState() {
    const out = {};
    for (const owner of LEASE_OWNER_TYPES) out[owner] = zeroMap(LEASE_STATES);
    for (const row of leaseCountsStmt.all()) {
      const owner = out[row.owner_type];
      if (owner && Object.prototype.hasOwnProperty.call(owner, row.state)) {
        owner[row.state] = Number(row.c) || 0;
      }
    }
    return out;
  }

  function countTasksByStatus() {
    return fillCounts(zeroMap(TASK_STATES), taskCountsStmt.all(), 'status');
  }

  function countRunsByStatus() {
    return fillCounts(zeroMap(RUN_STATES), runCountsStmt.all(), 'status');
  }

  function durationOrNull(row) {
    if (!row || !Number(row.samples)) {
      return { samples: 0, avg_ms: null, max_ms: null };
    }
    const avg = Number(row.avg_ms);
    const max = Number(row.max_ms);
    return {
      samples: Number(row.samples),
      avg_ms: Number.isFinite(avg) ? Math.round(avg) : null,
      max_ms: Number.isFinite(max) ? Math.round(max) : null,
    };
  }

  function browserStartDuration() {
    return durationOrNull(startDurationStmt.get());
  }

  function taskDuration() {
    return durationOrNull(taskDurationStmt.get());
  }

  /**
   * @param {number} nowMs - epoch ms used for lag/age math (injectable for tests)
   * @returns {{pending_occurrence_lag_ms: number|null, active_schedules: number,
   *            last_tick_at: string|null, tick_age_ms: number|null}}
   */
  function schedulerStats(nowMs = Date.now()) {
    const pending = oldestPendingStmt.get();
    let pendingLag = null;
    if (pending && pending.oldest) {
      const oldest = Date.parse(pending.oldest);
      if (Number.isFinite(oldest)) pendingLag = Math.max(0, nowMs - oldest);
    }
    let lastTickAt = null;
    let tickAge = null;
    const tickRow = lastTickStmt.get();
    if (tickRow && typeof tickRow.value === 'string') {
      const parsed = Date.parse(tickRow.value);
      if (Number.isFinite(parsed)) {
        lastTickAt = tickRow.value;
        tickAge = Math.max(0, nowMs - parsed);
      }
    }
    return {
      pending_occurrence_lag_ms: pendingLag,
      active_schedules: Number(activeSchedulesStmt.get().c) || 0,
      last_tick_at: lastTickAt,
      tick_age_ms: tickAge,
    };
  }

  return {
    countBrowserInstancesByState,
    countLeasesByOwnerAndState,
    countTasksByStatus,
    countRunsByStatus,
    browserStartDuration,
    taskDuration,
    schedulerStats,
    INSTANCE_STATES,
    LEASE_STATES,
    LEASE_OWNER_TYPES,
    TASK_STATES,
    RUN_STATES,
  };
}

module.exports = { createMetricsQueries };
