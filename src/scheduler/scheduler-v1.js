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
  'completed', 'failed', 'cancelled', 'skipped',
]);

const SCHEDULE_OCCURRENCE_NON_TERMINAL = Object.freeze([
  'pending', 'offered', 'granted', 'executing',
]);

const SCHEDULE_OCCURRENCE_TERMINAL = Object.freeze([
  'completed', 'failed', 'cancelled', 'skipped',
]);

// WMM-20261014-03: missed-policy values for automation_schedules_v1.
// skip — every overdue occurrence goes straight to `skipped` (no offer).
// run_once — exactly one compensating occurrence (the oldest) stays
// pending and goes through the ordinary offer path; the rest are skipped.
const SCHEDULE_MISSED_POLICIES = Object.freeze(['skip', 'run_once']);

// WMM-20261014-03: grace window for missed classification. A pending
// occurrence older than now - MISSED_GRACE_MS (and without a run) is
// overdue and gets classified at tick time, before the offer stage.
// 60s = 4x the 15s tick cadence, so a healthy tick never classifies.
const MISSED_GRACE_MS = 60000;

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
  missed_policy TEXT NOT NULL DEFAULT 'skip' CHECK(missed_policy IN ('skip','run_once')),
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
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','offered','granted','executing','completed','failed','cancelled','skipped')),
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

const CRON_MAX_LENGTH = 64;

/** Per-field bounds. dow allows 7 as Sunday alias (normalised to 0). */
const CRON_FIELD_BOUNDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'dom', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'dow', min: 0, max: 7 },
];

const CRON_FIELD_RE = [
  /^\*$/,                 // *
  /^\*\/[1-9]\d*$/,       // */step
  /^\d+-\d+$/,            // a-b
  /^\d+-\d+\/[1-9]\d*$/,  // a-b/step
  /^\d+$/,                // number
];

/**
 * Parse one cron field into { star, set }.
 * Grammar (TASK §4.1): field := item (comma item) star;
 *   item := star | star slash step | a dash b | a dash b slash step | number.
 * Bare step ('/15'), zero step, out-of-range, inverted range, empty items
 * and any non-numeric token are rejected. dow value 7 normalises to 0.
 */
function parseCronField(raw, bounds, expr) {
  const { name, min, max } = bounds;
  const set = new Set();
  let star = false;
  const items = String(raw).split(',');
  if (items.some((it) => !it.trim())) throw new Error(`invalid cron expression: ${expr}`);
  for (const itemRaw of items) {
    const item = itemRaw.trim();
    const kind = CRON_FIELD_RE.findIndex((re) => re.test(item));
    if (kind === -1) throw new Error(`invalid cron expression: ${expr}`);
    if (kind === 0) {
      star = true;
      for (let v = min; v <= max; v++) set.add(v);
      continue;
    }
    if (kind === 1) {
      const step = Number(item.split('/')[1]);
      for (let v = min; v <= max; v += step) set.add(v === 7 && name === 'dow' ? 0 : v);
      continue;
    }
    let lo, hi, step = 1;
    if (kind === 2 || kind === 3) {
      const [rangeRaw, stepRaw] = item.split('/');
      const [aRaw, bRaw] = rangeRaw.split('-');
      lo = Number(aRaw); hi = Number(bRaw);
      if (kind === 3) step = Number(stepRaw);
    } else {
      lo = Number(item); hi = lo;
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`invalid cron expression: ${expr}`);
    for (let v = lo; v <= hi; v += step) set.add(v === 7 && name === 'dow' ? 0 : v);
  }
  if (!set.size) throw new Error(`invalid cron expression: ${expr}`);
  return { name, star, set };
}

const wallFormatterCache = new Map();

/**
 * Wall-clock parts of an instant in an IANA timezone (stdlib Intl only).
 * Throws on invalid timezone — callers (API) map that to 400.
 */
function getWallParts(instant, timeZone) {
  let fmt = wallFormatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
    });
    if (wallFormatterCache.size > 128) wallFormatterCache.clear();
    wallFormatterCache.set(timeZone, fmt);
  }
  const parts = fmt.formatToParts(instant);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const year = get('year');
  const month = get('month');
  const day = get('day');
  // Weekday of the wall date itself (not of the instant's UTC date).
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return { minute: get('minute'), hour: get('hour'), day, month, dow, year };
}

/**
 * Instant of a wall-clock time in a timezone (inverse of getWallParts).
 */
function wallClockInstant(year, month, day, hour, minute, timeZone) {
  // Offset of the wall time treated as if it were UTC (nominal), not of a
  // real instant — a DST-gap wall time (e.g. 02:30 on spring-forward day)
  // has no valid instant, and this convention keeps it consistently mapped
  // instead of picking either side of the gap.
  const nominal = Date.UTC(year, month - 1, day, hour, minute);
  const base = new Date(nominal);
  const p = getWallParts(base, timeZone);
  const offset = nominal - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return new Date(base.getTime() + offset);
}

/**
 * Parse a 5-field cron expression (WMM-20261011-02 §4.1). Returns an object
 * with match(date) -> boolean, dayMatches(y,m,d) and minute/hour/dom/dow
 * sets for day-coarse scanning. Matching is against wall-clock parts in
 * `timeZone` (default UTC) — DST-gap wall times never match (skipped),
 * overlap times match both instants (deterministic).
 */
function parseCron(expr, timeZone = 'UTC') {
  if (typeof expr !== 'string' || !expr.length || expr.length > CRON_MAX_LENGTH) {
    throw new Error(`invalid cron expression: ${expr}`);
  }
  const tz = timeZone || 'UTC';
  // Validate timezone eagerly (Intl is the authority) — lazy validation would
  // let match() throw much later, away from the API's 400 mapping.
  getWallParts(new Date(), tz);
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`invalid cron expression: ${expr}`);
  }
  const [minF, hourF, domF, monthF, dowF] = CRON_FIELD_BOUNDS.map(
    (b, i) => parseCronField(parts[i], b, expr),
  );
  // Vixie dom/dow semantics: when both restricted (not '*'), a day matches
  // when EITHER field matches; when one is '*', the other decides.
  function domDow(day, dow) {
    if (domF.star && dowF.star) return true;
    if (domF.star) return dowF.set.has(dow);
    if (dowF.star) return domF.set.has(day);
    return domF.set.has(day) || dowF.set.has(dow);
  }
  return {
    timeZone: tz,
    minuteSet: minF.set,
    hourSet: hourF.set,
    monthSet: monthF.set,
    domDow,
    dayMatches(year, month, day) {
      // day is a real calendar date here (nextCronMatch only feeds valid
      // wall dates), so dom matching decides — never-fires comes out of the
      // scan finding no valid day, not from a phantom Feb 30.
      if (!monthF.set.has(month)) return false;
      const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
      return domDow(day, dow);
    },
    match(d) {
      const p = d instanceof Date ? getWallParts(d, tz) : d;
      return minF.set.has(p.minute) && hourF.set.has(p.hour)
        && monthF.set.has(p.month) && domDow(p.day, p.dow);
    },
  };
}

function shiftWallDay(parts, days) {
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/**
 * Next fire strictly after `from`, scanning wall days (day-coarse: at most
 * maxDays+1 day checks, then minute scan inside a matching day) in the
 * cron's timezone. Returns null when no fire within maxDays.
 */
function nextCronMatch(cron, from, maxDays) {
  const tz = cron.timeZone;
  const startParts = getWallParts(from, tz);
  for (let d = 0; d <= maxDays; d++) {
    const ymd = shiftWallDay(startParts, d);
    if (!cron.dayMatches(ymd.year, ymd.month, ymd.day)) continue;
    const dayStart = wallClockInstant(ymd.year, ymd.month, ymd.day, 0, 0, tz);
    let t = Math.floor(Math.max(from.getTime(), dayStart.getTime()) / 60000) * 60000;
    if (t <= from.getTime()) t += 60000;
    const dayEnd = dayStart.getTime() + 26 * 3600000; // covers DST overlap days
    for (; t < dayEnd; t += 60000) {
      const p = getWallParts(new Date(t), tz);
      if (p.day !== ymd.day || p.month !== ymd.month || p.year !== ymd.year) break;
      if (cron.minuteSet.has(p.minute) && cron.hourSet.has(p.hour) && cron.domDow(p.day, p.dow)) {
        return new Date(t);
      }
    }
  }
  return null;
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
 * Compute the next fire time after `from` using a cron expression, in the
 * cron's timezone (default UTC). Day-coarse scan up to 31 days ahead
 * (matching the never-fires window semantics of the API layer).
 */
function computeNextFromCron(from, cronExpr, timeZone) {
  const cron = parseCron(cronExpr, timeZone);
  return nextCronMatch(cron, from, 31);
}

function getProp(obj, snakeKey, camelKey) {
  return obj[camelKey] !== undefined ? obj[camelKey]
    : obj[snakeKey];
}

/**
 * WMM-20261014-03: pure missed classifier (no DB). Takes the pending
 * occurrences of one schedule and the schedule's missed policy; returns
 * { keep: [...], skip: [...] }.
 *
 * - overdue = pending, planned_start_at (== scheduled_for for
 *   computeDue rows) strictly older than now - MISSED_GRACE_MS.
 *   The grace boundary is inclusive-safe: 59s stays pending, 61s is
 *   overdue (plannedStart < now - grace → overdue; plannedStart exactly
 *   at now - grace is NOT overdue, plannedStart strictly older is).
 * - skip: every overdue occurrence goes to skip.
 * - run_once: the oldest overdue occurrence is kept pending (ordinary
 *   offer path), the rest go to skip.
 * - Nothing overdue → keep: everything, skip: [].
 *
 * The caller applies the result in one transaction; `skipped` is
 * terminal, so a repeated tick is a no-op.
 */
function classifyOverdue(occurrences, policy, now = new Date()) {
  const list = Array.isArray(occurrences) ? occurrences.slice() : [];
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const cutoff = nowMs - MISSED_GRACE_MS;
  // planned_start_at is the ISO string; Date.parse handles both snake
  // (planned_start_at) and camel (plannedStartAt) row shapes.
  const overdue = list.filter((o) => {
    const planned = Date.parse(getProp(o, 'planned_start_at', 'plannedStartAt'));
    return Number.isFinite(planned) && planned < cutoff;
  });
  overdue.sort((a, b) => {
    const pa = Date.parse(getProp(a, 'planned_start_at', 'plannedStartAt'));
    const pb = Date.parse(getProp(b, 'planned_start_at', 'plannedStartAt'));
    return pa - pb;
  });
  let skipped = [];
  if (policy === 'run_once') {
    // run_once: exactly one compensating occurrence (the oldest) stays
    // pending and goes through the ordinary offer path.
    skipped = overdue.slice(1);
  } else {
    // skip (default): no compensation at all.
    skipped = overdue;
  }
  const skipIds = new Set(skipped.map((o) => getProp(o, 'id', 'id')));
  return {
    keep: list.filter((o) => !skipIds.has(getProp(o, 'id', 'id'))),
    skip: skipped,
  };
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
      const tz = getProp(schedule, 'timezone', 'timezone');
      cursor = computeNextFromCron(cursor, cronExpr, tz);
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
       time_of_day, days_of_week, timezone, is_active, missed_policy,
       next_fire_at, last_fire_at, created_at, updated_at)
    VALUES (@id, @userId, @projectName, @profileId, @templateRunId, @cronExpr,
            @timeOfDay, @daysOfWeek, @timezone, @isActive, @missedPolicy,
            @nextFireAt, @lastFireAt, @now, @now)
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

  // WMM-20261014-03: pending occurrences of one schedule that are older
  // than now - grace (missed candidates). Uses the same (schedule_id,
  // status) shape as getPendingBySchedule; the grace filter runs in SQL so
  // the tick classifies only genuine overdues. run_id IS NULL guard is
  // belt-and-braces (pending rows never carry a run by construction).
  const getOverduePendingBySchedule = db.prepare(`
    SELECT * FROM automation_schedule_occurrences_v1
    WHERE schedule_id = ? AND status = 'pending'
      AND planned_start_at < ?
    ORDER BY planned_start_at ASC
  `);

  // WMM-20261014-03: schedules that HAVE overdue pending occurrences —
  // classification targets. Deliberately NOT restricted to active/due
  // schedules: a pending occurrence can age past the grace while the
  // schedule's next_fire_at has already advanced (e.g. no grant arrived
  // and the server was idle). Those must be classified too. Uses the
  // (status, planned_start_at) shape; the schedule row is fetched after.
  const getSchedulesWithOverduePending = db.prepare(`
    SELECT DISTINCT schedule_id FROM automation_schedule_occurrences_v1
    WHERE status = 'pending' AND planned_start_at < ?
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

  // WMM-20261014-03: terminal transition into `skipped` for a set of
  // occurrence ids in one transaction (the classifier's result, applied
  // per schedule). Does not touch other columns except updated_at — the
  // occurrence never had a run (pending rows carry none by construction).
  const markSkippedStmt = db.prepare(`
    UPDATE automation_schedule_occurrences_v1
    SET status = 'skipped', updated_at = ?
    WHERE id = ?
  `);

  // WMM-20261014-04: re-pend a skipped occurrence (callback «Выполнить»).
  // Conditional UPDATE = atomic idempotency: only a row that is exactly
  // `skipped` with no run moves. planned_start_at/scheduled_for are reset
  // to `nowIso` — a re-pended occurrence with the OLD time would be
  // re-classified as overdue by the next tick's missed classifier (the
  // classifier compares planned_start_at against now - grace), so the
  // fresh timestamp is load-bearing, not cosmetic. attempt_count+1 keeps
  // the manual retry traceable. Returns changes (1 = executed, 0 =
  // already handled / wrong state — double-tap safe).
  const rependSkippedStmt = db.prepare(`
    UPDATE automation_schedule_occurrences_v1
    SET status = 'pending',
        planned_start_at = @now,
        scheduled_for = @now,
        attempt_count = attempt_count + 1,
        updated_at = @now
    WHERE id = @id AND status = 'skipped' AND run_id IS NULL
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
      if (schedule.missedPolicy === undefined || schedule.missedPolicy === null) schedule.missedPolicy = 'skip';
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
    getOverduePendingBySchedule: (scheduleId, cutoffIso) => getOverduePendingBySchedule.all(scheduleId, cutoffIso),
    getSchedulesWithOverduePending: (cutoffIso) => getSchedulesWithOverduePending.all(cutoffIso).map((r) => r.schedule_id),
    markSkipped: (ids) => {
      if (!Array.isArray(ids) || ids.length === 0) return 0;
      const tx = db.transaction(() => {
        const now = nowIso();
        let n = 0;
        for (const id of ids) { markSkippedStmt.run(now, id); n++; }
        return n;
      });
      return tx();
    },
    // WMM-20261014-04: in-place re-pend of a skipped occurrence (callback
    // «Выполнить»). Conditional single-statement UPDATE — atomic across
    // double-taps and GUI races. Returns { changes, occurrence|null }:
    // changes 1 = executed (occurrence is the re-pended row), 0 = already
    // handled or wrong state (occurrence is the current row, unchanged).
    rependSkipped: (id, atIso) => {
      const now = atIso || nowIso();
      const info = rependSkippedStmt.run({ now, id });
      const changes = typeof info.changes === 'number' ? info.changes : 0;
      return { changes, occurrence: getOccurrence.get(id) || null };
    },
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
    // WMM-20261014-04: shared manual-occurrence creation — the body of the
    // run-now route (WMM-20261009-03), extracted verbatim so the callback
    // «Старт» and the HTTP route produce the identical row (same id shape,
    // same now-times, same UNIQUE-conflict semantics). The caller maps the
    // conflict to its own boundary (HTTP 409 / callback toast).
    // Returns { occurrence, conflict }: conflict=true when the UNIQUE
    // (schedule_id, planned_start_at) guard rejected the insert — the
    // occurrence field then carries the existing row (last pending), or
    // null when the schedule is unknown.
    createManualOccurrence: (scheduleId, opts = {}) => {
      const { v4: uuidv4 } = require('uuid');
      const sched = getSchedule.get(scheduleId);
      if (!sched) return { occurrence: null, conflict: false };
      const now = opts.now || nowIso();
      try {
        insertOccurrence.run({
          id: uuidv4(), scheduleId, userId: sched.user_id,
          projectName: sched.project_name, profileId: sched.profile_id,
          templateRunId: sched.template_run_id, runId: null, runManifest: null,
          taskIdsJson: sched.profile_id ? JSON.stringify([sched.profile_id]) : null,
          status: 'pending', plannedStartAt: now, scheduledFor: now,
          grantedAt: null, grantId: null, completedAt: null,
          errorCode: null, errorMessage: null, attemptCount: 0, nextRetryAt: null,
          now,
        });
      } catch (e) {
        if (String(e && e.message || '').includes('UNIQUE')) {
          // Same-minute run-now: the guard row is the existing occurrence.
          const pending = getPendingBySchedule.all(scheduleId);
          return { occurrence: pending[pending.length - 1] || null, conflict: true };
        }
        throw e;
      }
      const pending = getPendingBySchedule.all(scheduleId);
      return { occurrence: pending[pending.length - 1] || null, conflict: false };
    },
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
  SCHEDULE_MISSED_POLICIES,
  MISSED_GRACE_MS,
  createSchedulerV1Queries,
  computeDue,
  classifyOverdue,
  parseCron,
  getWallParts,
  nextCronMatch,
  computeNextFromTimeOfDay,
  computeNextFromCron,
  CRON_MAX_LENGTH,
};
