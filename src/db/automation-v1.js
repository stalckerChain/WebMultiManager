'use strict';

// WMM-20260930-04: automation-v1 query layer extended for multi-profile runs.
// Run statuses widened: partial, cancelling (DB CHECK widened in schema.js).
// Task statuses widened: waiting_lease, starting_browser, cancelling.
// max_parallel stored per run (optional client hint, clamped at runtime).

// WMM-20261015-01: retried_from_run_id — nullable provenance column (no FK).
// Written by a separate UPDATE right after create so the create signature
// stays unchanged; the source run is never mutated.

const RUN_TASK_STATES = new Set([
  'queued', 'waiting_lease', 'starting_browser', 'running',
  'completed', 'cancelling', 'cancelled', 'failed', 'timed_out',
]);

const RUN_STATES = new Set([
  'queued', 'running', 'completed', 'partial', 'cancelling',
  'failed', 'cancelled', 'timed_out',
]);

function assertTaskState(status) {
  if (!RUN_TASK_STATES.has(status)) throw new Error(`invalid task state: ${status}`);
}
function assertRunState(status) {
  if (!RUN_STATES.has(status)) throw new Error(`invalid run state: ${status}`);
}

function createAutomationV1Queries(db) {
  const getRun = db.prepare('SELECT id, project_id, profile_id, max_parallel, manifest_snapshot, status, cancel_requested, error_code, created_at, started_at, completed_at, updated_at, retried_from_run_id FROM automation_runs_v1 WHERE id = ?');
  const getTasks = db.prepare('SELECT id, run_id, profile_id, status, exit_code, browser_instance_id, child_pgid, error_code, started_at, completed_at, updated_at FROM automation_run_tasks_v1 WHERE run_id = ? ORDER BY rowid');
  const getTask = db.prepare('SELECT id, run_id, profile_id, status, exit_code, browser_instance_id, child_pgid, error_code, started_at, completed_at, updated_at FROM automation_run_tasks_v1 WHERE id = ?');
  const insertRun = db.prepare(`INSERT INTO automation_runs_v1
    (id, project_id, profile_id, max_parallel, manifest_snapshot, status, created_at, updated_at)
    VALUES (@id, @projectId, @profileId, @maxParallel, @manifestSnapshot, 'queued', @now, @now)`);
  const insertTask = db.prepare(`INSERT INTO automation_run_tasks_v1
    (id, run_id, profile_id, status, updated_at) VALUES (@id, @runId, @profileId, 'queued', @now)`);
  const create = db.transaction((run, tasks) => {
    insertRun.run(run);
    for (const task of tasks) insertTask.run(task);
  });

  // WMM-20260930-04: multi-profile run creation in one transaction.
  const insertRunMulti = db.prepare(`INSERT INTO automation_runs_v1
    (id, project_id, profile_id, max_parallel, manifest_snapshot, status, created_at, updated_at)
    VALUES (@id, @projectId, @profileId, @maxParallel, @manifestSnapshot, 'queued', @now, @now)`);
  const insertTaskMulti = db.prepare(`INSERT INTO automation_run_tasks_v1
    (id, run_id, profile_id, status, updated_at) VALUES (@id, @runId, @profileId, 'queued', @now)`);
  const createMulti = db.transaction((run, tasks) => {
    insertRunMulti.run(run);
    for (const task of tasks) insertTaskMulti.run(task);
  });

  // WMM-20260930-04: claim the next runnable (queued) task for a given profile,
  // racing concurrent workers. Returns the claimed row or null.
  const claimQueuedByProfile = db.prepare(`UPDATE automation_run_tasks_v1
    SET status = 'waiting_lease', updated_at = ?
    WHERE id = (SELECT id FROM automation_run_tasks_v1
      WHERE run_id = ? AND profile_id = ? AND status = 'queued' ORDER BY rowid LIMIT 1)
    RETURNING *`);
  // WMM-20260930-04: claim the next waiting_lease task for a run under the
  // active parallel cap. Returns the claimed row or null.
  const claimWaitingByRun = db.prepare(`UPDATE automation_run_tasks_v1
    SET status = 'starting_browser', updated_at = ?
    WHERE id = (SELECT id FROM automation_run_tasks_v1
      WHERE run_id = ? AND status = 'waiting_lease' ORDER BY rowid LIMIT 1)
    RETURNING *`);

  // WMM-20260930-04: claim a specific waiting_lease task (used by _pollLease
  // when it acquires the lease for a profile it was polling). Atomically
  // transitions waiting_lease → starting_browser only if the task is still
  // waiting_lease, racing concurrent workers. Returns the claimed row or null.
  const claimWaitingLeaseById = db.prepare(`UPDATE automation_run_tasks_v1
    SET status = 'starting_browser', updated_at = ?
    WHERE id = ? AND status = 'waiting_lease'
    RETURNING *`);

  return {
    create(run, tasks) {
      create(run, tasks);
      return getRun.get(run.id);
    },
    createMulti(run, tasks) {
      createMulti(run, tasks);
      return getRun.get(run.id);
    },
    getRun(id) { return getRun.get(id) || null; },
    getTasks(runId) { return getTasks.all(runId); },
    getTask(id) { return getTask.get(id) || null; },
    getTasksByStatus(runId) {
      const rows = db.prepare(`SELECT status, COUNT(*) AS count FROM automation_run_tasks_v1 WHERE run_id = ? GROUP BY status`).all(runId);
      const map = {};
      for (const row of rows) map[row.status] = row.count;
      return map;
    },
    setTaskState(id, status, now = new Date().toISOString()) {
      assertTaskState(status);
      return db.prepare('UPDATE automation_run_tasks_v1 SET status = ?, updated_at = ? WHERE id = ?').run(status, now, id);
    },
    setTaskStarted(id, now = new Date().toISOString()) {
      return db.prepare('UPDATE automation_run_tasks_v1 SET status = ?, started_at = ?, updated_at = ? WHERE id = ?').run('running', now, now, id);
    },
    setTaskExecution(id, browserInstanceId, pgid) {
      db.prepare('UPDATE automation_run_tasks_v1 SET browser_instance_id = ?, child_pgid = ?, updated_at = ? WHERE id = ?')
        .run(browserInstanceId, pgid, new Date().toISOString(), id);
    },
    // NOTE: UPDATE...RETURNING rows are read with .get(), not .run() —
    // better-sqlite3 .run() returns only { changes, lastInsertRowid }.
    claimQueuedTask(runId, profileId) {
      return claimQueuedByProfile.get(new Date().toISOString(), runId, profileId) || null;
    },
    claimWaitingTask(runId) {
      return claimWaitingByRun.get(new Date().toISOString(), runId) || null;
    },
    claimWaitingLeaseById(taskId) {
      return claimWaitingLeaseById.get(new Date().toISOString(), taskId) || null;
    },
    markRun(id, status, errorCode = null) {
      assertRunState(status);
      db.prepare(`UPDATE automation_runs_v1 SET status=?, error_code=?, started_at=CASE WHEN ?='running' THEN ? ELSE started_at END, completed_at=CASE WHEN ? IN ('completed','partial','failed','cancelled','timed_out') THEN ? ELSE completed_at END, updated_at=? WHERE id=?`).run(status, errorCode, status, new Date().toISOString(), status, new Date().toISOString(), new Date().toISOString(), id); return getRun.get(id) || null;
    },
    markTask(id, status, exitCode = null, errorCode = null) {
      assertTaskState(status);
      db.prepare(`UPDATE automation_run_tasks_v1 SET status=?, exit_code=?, error_code=?, child_pgid=CASE WHEN ?='running' THEN child_pgid ELSE NULL END, started_at=CASE WHEN ?='running' THEN ? ELSE started_at END, completed_at=CASE WHEN ? IN ('completed','cancelled','failed','timed_out') THEN ? ELSE completed_at END, updated_at=? WHERE id=?`).run(status, exitCode, errorCode, status, status, new Date().toISOString(), status, new Date().toISOString(), new Date().toISOString(), id); return getTask.get(id) || null;
    },
    requestCancel(id) {
      db.prepare("UPDATE automation_runs_v1 SET cancel_requested=1, updated_at=? WHERE id=? AND status IN ('queued','running','waiting_lease','starting_browser','cancelling')")
        .run(new Date().toISOString(), id);
      return getRun.get(id) || null;
    },
    // WMM-20261015-01: record retry provenance on a freshly created run.
    // Never mutates the source run — only the new run's provenance column.
    // Best-effort: a failed UPDATE leaves retried_from_run_id NULL, which the
    // retry DTO surfaces as null (provenance is a hint, not a contract).
    setRetriedFrom(id, sourceRunId) {
      if (!id || !sourceRunId) return;
      db.prepare('UPDATE automation_runs_v1 SET retried_from_run_id = ?, updated_at = ? WHERE id = ?')
        .run(sourceRunId, new Date().toISOString(), id);
    },
    // WMM-20261014-02: read-only bounded feed for the Telegram /status
    // command. Column allowlist is deliberate: manifest_snapshot (sensitive
    // automation defaults) and per-task rows never leave the DB layer —
    // counters are aggregated by the caller via getTasksByStatus.
    listRecentRuns(limit = 5) {
      const cap = Math.max(1, Math.min(Number(limit) || 5, 100));
      return db.prepare('SELECT id, project_id, status, error_code, created_at, completed_at FROM automation_runs_v1 ORDER BY created_at DESC LIMIT ?').all(cap);
    },
    // WMM-20261212-01: bounded offset page for the runs history. Same
    // deliberate column allowlist as listRecentRuns — manifest_snapshot and
    // per-task rows never leave the DB layer. id DESC tie-break keeps pages
    // stable when created_at collides; bounds are clamped here (route-level
    // validation rejects bad input before the gateway).
    listRuns(limit = 20, offset = 0) {
      const cap = Math.max(1, Math.min(Number(limit) || 20, 100));
      const skip = Math.max(0, Number(offset) || 0);
      return db.prepare('SELECT id, project_id, profile_id, max_parallel, status, error_code, created_at, started_at, completed_at, retried_from_run_id FROM automation_runs_v1 ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?').all(cap, skip);
    },
    countRuns() {
      const row = db.prepare('SELECT COUNT(*) AS c FROM automation_runs_v1').get();
      return row ? row.c : 0;
    },
    listRecoverable() {
      return db.prepare("SELECT id, project_id, profile_id, max_parallel, manifest_snapshot, status, cancel_requested, error_code, created_at, started_at, completed_at, updated_at FROM automation_runs_v1 WHERE status IN ('queued','running','waiting_lease','starting_browser','cancelling') ORDER BY created_at").all();
    },
    // WMM-20260930-04: idempotent aggregate of task outcomes into run state.
    // Rules (§4.3): all completed → completed; all cancelled → cancelled;
    // mixed ok + fail/timeout → partial; all fail/timeout → failed.
    // Late callbacks from cancelled/timed-out tasks never change a terminal
    // run state — caller guards via getRun status before re-aggregating.
    aggregateRun(runId) {
      const counts = db.prepare(`SELECT status, COUNT(*) AS count
        FROM automation_run_tasks_v1 WHERE run_id = ? GROUP BY status`).all(runId);
      const tally = {};
      for (const row of counts) tally[row.status] = row.count;
      const total = Object.values(tally).reduce((a, b) => a + b, 0);
      if (!total) return null;
      const terminal = (s) => ['completed', 'failed', 'timed_out', 'cancelled'].includes(s);
      const nonTerminal = total - Object.entries(tally).filter(([s]) => terminal(s)).reduce((a, [, c]) => a + c, 0);
      if (nonTerminal > 0) return 'running';
      // All tasks terminal.
      const ok = tally.completed || 0;
      const fail = (tally.failed || 0) + (tally.timed_out || 0);
      const cancelled = tally.cancelled || 0;
      const active = ok + fail + cancelled;
      if (active !== total) return 'running';
      if (total === ok) return 'completed';
      if (total === cancelled) return 'cancelled';
      if (total === fail) return 'failed';
      return 'partial'; // mixed ok/cancelled alongside fail/timeout
    },
  };
}

module.exports = { createAutomationV1Queries, RUN_STATES, RUN_TASK_STATES };
