'use strict';

/**
 * Runtime scheduler v1: schedule + occurrence tables and queries.
 *
 * WMM-20261007-01 §5. Lives in the per-user runtime SQLite volume only.
 * Replaces the legacy control-plane schedules/scheduled_runs dispatch model
 * with a host-arbiter dispatch protocol: the runtime computes due occurrences,
 * offers them to the CP arbiter, and only executes a run after acquiring a
 * grant.
 *
 * - automation_schedules_v1: a user-defined recurring or one-shot schedule
 *   bound to a project template + profile. Mirrors the shape of the legacy
 *   `schedules` table but lives in the runtime DB.
 * - automation_schedule_occurrences_v1: individual fire instances generated
 *   by computeDue. Each has a status from: pending -> offered -> granted ->
 *   executing -> completed|failed|cancelled.
 *
 * Occurrences are generated lazily: computeDue scans pending schedules whose
 * next_fire_at <= now and materialises occurrences up to a configurable
 * lookahead window. This avoids storing every future instance forever while
 * keeping the table small enough for indexed SELECTs.
 */

const SCHEDULE_OCCURRENCE_STATES = Object.freeze([
  'pending', 'offered', 'granted', 'executing',
  'completed', 'failed', 'cancelled',
]);

const SCHEDULE_OCCURRENCE_NON_TERMINAL = Object.freeze([
  'pending', 'offered', 'granted', 'executing',
]);

const SCHEDULE_OCCURRENCE_TERMINAL = Object.freeze([
  'completed', 'failed', 'cancelled',
]);

/**
 * SQL to create the v1 scheduler tables. Wrapped in a transaction-safe
 * exec: all tables use IF NOT EXISTS so it is safe to call on every init.
 */
const SCHEDULER_V1_TABLES_SQL = `\
CREATE TABLE IF NOT EXISTS automation_schedules_v1 (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  profile_id TEXT,
  template_run_id TEXT NOT NULL,
  cron_expr TEXT,
  time_of_day TEXT NOT NULL,
  days_of_week TEXT NOT NULL,
  timezone TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
  next_fire_at TEXT,
  last_fire_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_schedules_v1_user_active ON automation_schedules_v1(user_id, is_active);
CREATE INDEX IF NOT EXISTS idx_schedules_v1_next_fire ON automation_schedules_v1(next_fire_at);

CREATE TABLE IF NOT EXISTS automation_schedule_occurrences_v1 (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  profile_id TEXT,
  template_run_id TEXT NOT NULL,
  run_id TEXT,
  run_manifest TEXT,
  task_ids_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','offered','granted','executing','completed','failed','cancelled')),
  planned_start_at TEXT NOT NULL,
  scheduled_for TEXT NOT NULL,
  granted_at TEXT,
  grant_id TEXT,
  completed_at TEXT,
  error_code TEXT,
  error_message TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (schedule_id) REFERENCES automation_schedules_v1(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_occurrences_v1_user_status ON automation_schedule_occurrences_v1(user_id, status);
CREATE INDEX IF NOT EXISTS idx_occurrences_v1_scheduled_for ON automation_schedule_occurrences_v1(scheduled_for, status);
CREATE INDEX IF NOT EXISTS idx_occurrences_v1_grant_id ON automation_schedule_occurrences_v1(grant_id);
CREATE INDEX IF NOT EXISTS idx_occurrences_v1_next_retry ON automation_schedule_occurrences_v1(next_retry_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_occurrences_v1_schedule_planned ON automation_schedule_occurrences_v1(schedule_id, planned_start_at);
`;

function nowIso() {
  return new Date().toISOString();
}

function assertOccurrenceState(status) {
  if (!SCHEDULE_OCCURRENCE_STATES.includes(status)) {
    throw new Error(`invalid occurrence state: ${status}`);
  }
}

/**
 * Parse a cron-like expression of the form: minute hour dom month dow
 * Only 5-field cron is supported (no seconds, no names). Returns an object
 * with match(now) -> boolean suitable for computing the next fire time.
 */
function parseCron(expr) {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`invalid cron expression: ${expr}`);
  }
  const [min, hour, dom, month, dow] = parts.map((p) => p.split(',').map((v) => v.trim()));
  function inList(v, list) {
    return list.some((item) => {
      if (item === '*') return true;
      return String(v) === item;
    });
  }
  return {
    match: (d) => {
      const m = d.getUTCMinutes();
      const h = d.getUTCHours();
      const day = d.getUTCDate();
      const mo = d.getUTCMonth() + 1;
      const wd = d.getUTCDay();
      return inList(m, min) && inList(h, hour) && inList(day, dom)
        && inList(mo, month) && inList(wd, dow);
    },
  };
}

/**
 * Compute the next fire time after `from` using time-of-day + days-of-week.
 * Falls back to scanning minutes up to 14 days ahead.
 */
function computeNextFromTimeOfDay(from, timeOfDay, daysOfWeek, _tz) {
  const [h, m] = timeOfDay.split(':').map((v) => parseInt(v, 10));
  if (!Array.isArray(daysOfWeek) || daysOfWeek.length === 0) return null;
  const daysSet = new Set(daysOfWeek.map(Number));
  const searchStart = new Date(from.getTime() + 60000);
  searchStart.setSeconds(0, 0);
  for (let i = 0; i < 14 * 24 * 60; i++) {
    const candidate = new Date(searchStart.getTime() + i * 60000);
    if (!daysSet.has(candidate.getUTCDay())) continue;
    if (candidate.getUTCHours() !== h || candidate.getUTCMinutes() !== m) continue;
    return candidate;
  }
  return null;
}

/**
 * Compute the next fire time after `from` using a cron expression.
 * Falls back to scanning minutes up to 31 days ahead.
 */
function computeNextFromCron(from, cronExpr) {
  const cron = parseCron(cronExpr);
  for (let i = 1; i <= 31 * 24 * 60; i++) {
    const c = new Date(from.getTime() + i * 60000);
    if (cron.match(c)) return c;
  }
  return null;
}

function getProp(obj, snakeKey, camelKey) {
  return obj[camelKey] !== undefined ? obj[camelKey]
    : obj[snakeKey];
}

/**
 * Generate due occurrences for a schedule. Returns an array of occurrence
 * objects ready for insertion (no run_id set yet — that's filled at handoff).
 * Accepts both DB row format (snake_case) and JS object format (camelCase).
 */
function computeDue(schedule, now = new Date()) {
  const occurrences = [];
  const scheduleId = getProp(schedule, 'id', 'id');
  const userId = getProp(schedule, 'user_id', 'userId');
  const projectName = getProp(schedule, 'project_name', 'projectName');
  const profileId = getProp(schedule, 'profile_id', 'profileId');
  const templateRunId = getProp(schedule, 'template_run_id', 'templateRunId');

  const nextFireStr = getProp(schedule, 'next_fire_at', 'nextFireAt');
  const createdStr = getProp(schedule, 'created_at', 'createdAt');
  const nextFire = nextFireStr ? new Date(nextFireStr) : new Date(createdStr);

  if (nextFire > now) return occurrences;

  const cronExpr = getProp(schedule, 'cron_expr', 'cronExpr');

  // Generate occurrences from nextFire up to `now` (inclusive)
  // Each occurrence is one fire instance at the scheduled time
  let cursor = new Date(nextFire.getTime());
  let count = 0;
  const maxOccurrences = 100; // safety cap

  while (cursor <= now && count < maxOccurrences) {
    const occurrence = {
      id: require('uuid').v4(),
      schedule_id: scheduleId,
      user_id: userId,
      project_name: projectName,
      profile_id: profileId || null,
      template_run_id: templateRunId,
      run_id: null,
      run_manifest: null,
      task_ids_json: null,
      status: 'pending',
      planned_start_at: cursor.toISOString(),
      scheduled_for: cursor.toISOString(),
      granted_at: null,
      grant_id: null,
      completed_at: null,
      error_code: null,
      error_message: null,
      attempt_count: 0,
      next_retry_at: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    };
    occurrences.push(occurrence);
    count++;

    // Advance cursor to next fire time
    if (cronExpr) {
      cursor = computeNextFromCron(cursor, cronExpr);
    } else {
      const daysOfWeekRaw = getProp(schedule, 'days_of_week', 'daysOfWeek');
      const daysOfWeek = daysOfWeekRaw ? JSON.parse(daysOfWeekRaw) : [];
      const timeOfDay = getProp(schedule, 'time_of_day', 'timeOfDay');
      const tz = getProp(schedule, 'timezone', 'timezone');
      cursor = computeNextFromTimeOfDay(cursor, timeOfDay, daysOfWeek, tz);
    }
    if (!cursor) break;
  }

  return occurrences;
}

function createSchedulerV1Queries(db) {
  const insertSchedule = db.prepare(`
    INSERT INTO automation_schedules_v1
      (id, user_id, project_name, profile_id, template_run_id, cron_expr,
       time_of_day, days_of_week, timezone, is_active, next_fire_at,
       last_fire_at, created_at, updated_at)
    VALUES (@id, @userId, @projectName, @profileId, @templateRunId, @cronExpr,
            @timeOfDay, @daysOfWeek, @timezone, @isActive, @nextFireAt,
            @lastFireAt, @now, @now)
  `);

  const insertOccurrence = db.prepare(`
    INSERT INTO automation_schedule_occurrences_v1
      (id, schedule_id, user_id, project_name, profile_id, template_run_id,
       run_id, run_manifest, task_ids_json, status, planned_start_at, scheduled_for,
       granted_at, grant_id, completed_at, error_code, error_message,
       attempt_count, next_retry_at, created_at, updated_at)
    VALUES (@id, @scheduleId, @userId, @projectName, @profileId, @templateRunId,
            @runId, @runManifest, @taskIdsJson, @status, @plannedStartAt, @scheduledFor,
            @grantedAt, @grantId, @completedAt, @errorCode, @errorMessage,
            @attemptCount, @nextRetryAt, @now, @now)
  `);

  const insertOccurrences = db.transaction((occurrences) => {
    for (const o of occurrences) {
      insertOccurrence.run({
        id: o.id,
        scheduleId: o.schedule_id,
        userId: o.user_id,
        projectName: o.project_name,
        profileId: o.profile_id,
        templateRunId: o.template_run_id,
        runId: o.run_id,
        runManifest: o.run_manifest,
        taskIdsJson: o.task_ids_json || null,
        status: o.status,
        plannedStartAt: o.planned_start_at,
        scheduledFor: o.scheduled_for,
        grantedAt: o.granted_at,
        grantId: o.grant_id,
        completedAt: o.completed_at,
        errorCode: o.error_code,
        errorMessage: o.error_message,
        attemptCount: o.attempt_count,
        nextRetryAt: o.next_retry_at,
        now: nowIso(),
      });
    }
  });

  const updateNextFire = db.prepare(`
    UPDATE automation_schedules_v1
    SET next_fire_at = ?, last_fire_at = ?, updated_at = ?
    WHERE id = ?
  `);

  const getSchedule = db.prepare(`
    SELECT * FROM automation_schedules_v1 WHERE id = ?
  `);

  const getOccurrence = db.prepare(`
    SELECT * FROM automation_schedule_occurrences_v1 WHERE id = ?
  `);

  const getDueOccurrences = db.prepare(`
    SELECT * FROM automation_schedule_occurrences_v1
    WHERE status = 'pending'
      AND scheduled_for <= ?
    ORDER BY planned_start_at ASC
    LIMIT ?
  `);

  // WMM-20261009-03: occurrences the runtime already offered but that have
  // not been granted yet. Re-offer is idempotent (UNIQUE(schedule_id,
  // planned_start_at)); the tick re-polls them so a grant issued after the
  // first acquire window still gets picked up instead of stalling.
  const getOfferedOccurrences = db.prepare(`
    SELECT * FROM automation_schedule_occurrences_v1
    WHERE status = 'offered'
      AND scheduled_for <= ?
    ORDER BY planned_start_at ASC
    LIMIT ?
  `);

  const getPendingBySchedule = db.prepare(`
    SELECT * FROM automation_schedule_occurrences_v1
    WHERE schedule_id = ? AND status = 'pending'
    ORDER BY planned_start_at ASC
  `);

  // WMM-20261009-01: drawer/history view. Unlike the pending-only helpers
  // above (tick/run-now internals), the UI must see dispatch stages
  // (offered/granted/executing/terminal) — bounded, newest first.
  const getRecentBySchedule = db.prepare(`
    SELECT * FROM automation_schedule_occurrences_v1
    WHERE schedule_id = ?
    ORDER BY updated_at DESC, planned_start_at DESC
    LIMIT 50
  `);

  const updateOccurrenceStatus = db.prepare(`
    UPDATE automation_schedule_occurrences_v1
    SET status = ?, updated_at = ?, granted_at = ?, grant_id = ?,
        run_id = ?, completed_at = ?, error_code = ?, error_message = ?,
        attempt_count = attempt_count + 1, next_retry_at = ?
    WHERE id = ?
  `);

  const getByStatus = db.prepare(`
    SELECT * FROM automation_schedule_occurrences_v1
    WHERE status = ?
    ORDER BY planned_start_at ASC
  `);

  const getActiveSchedules = db.prepare(`
    SELECT * FROM automation_schedules_v1
    WHERE is_active = 1 AND (next_fire_at IS NULL OR next_fire_at <= ?)
    ORDER BY next_fire_at ASC
  `);

  const countByStatus = db.prepare(`
    SELECT status, COUNT(*) as count
    FROM automation_schedule_occurrences_v1
    GROUP BY status
  `);

  return {
    create: (schedule) => {
      schedule.now = nowIso();
      insertSchedule.run(schedule);
      return getSchedule.get(schedule.id);
    },
    createOccurrences: (occurrences) => {
      if (!occurrences.length) return [];
      insertOccurrences(occurrences);
      return occurrences.map((o) => getOccurrence.get(o.id));
    },
    updateNextFire: (scheduleId, nextFireAt, lastFireAt) => {
      updateNextFire.run(nextFireAt || null, lastFireAt || null, nowIso(), scheduleId);
    },
    getSchedule: (id) => getSchedule.get(id) || null,
    getOccurrence: (id) => getOccurrence.get(id) || null,
    getDueOccurrences: (nowIso, limit) => getDueOccurrences.all(nowIso, limit),
    getOfferedOccurrences: (nowIso, limit) => getOfferedOccurrences.all(nowIso, limit),
    getPendingBySchedule: (scheduleId) => getPendingBySchedule.all(scheduleId),
    getRecentBySchedule: (scheduleId) => getRecentBySchedule.all(scheduleId),
    updateStatus: (id, status, opts = {}) => {
      assertOccurrenceState(status);
      updateOccurrenceStatus.run(
        status, nowIso(),
        opts.grantedAt || null,
        opts.grantId || null,
        opts.runId || null,
        opts.completedAt || null,
        opts.errorCode || null,
        opts.errorMessage || null,
        opts.nextRetryAt || null,
        id,
      );
      return getOccurrence.get(id);
    },
    getByStatus: (status) => {
      assertOccurrenceState(status);
      return getByStatus.all(status);
    },
    getActiveSchedules: (nowIso) => getActiveSchedules.all(nowIso),
    countByStatus: () => {
      const rows = countByStatus.all();
      const map = {};
      for (const row of rows) map[row.status] = row.count;
      return map;
    },
  };
}

module.exports = {
  SCHEDULER_V1_TABLES_SQL,
  SCHEDULE_OCCURRENCE_STATES,
  SCHEDULE_OCCURRENCE_NON_TERMINAL,
  SCHEDULE_OCCURRENCE_TERMINAL,
  createSchedulerV1Queries,
  computeDue,
  parseCron,
  computeNextFromTimeOfDay,
  computeNextFromCron,
};
