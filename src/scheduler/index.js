const { logger } = require('../logger');
const { getDatabase } = require('../db');
const { createScheduleQueries, createScheduledRunQueries } = require('../db/queries');
const { broadcast } = require('../core/websocket');
const { v4: uuidv4 } = require('uuid');

let intervalId = null;
let polling = false;
const POLL_MS = 15000;

function parseTimeOfDay(str) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(str);
  if (!m) return null;
  return { h: parseInt(m[1], 10), min: parseInt(m[2], 10) };
}

function toUtcIso(date) {
  return date.toISOString();
}

function fromUtcIso(s) {
  return new Date(s);
}

// Check if local time h:m exists on that date (DST gap detection)
function isValidLocalTime(date, h, m) {
  return date.getHours() === h && date.getMinutes() === m;
}

function computeNextSlot(fromDate, timeOfDay, daysOfWeek) {
  const parsed = parseTimeOfDay(timeOfDay);
  if (!parsed) return null;
  const { h, min } = parsed;
  const daysSet = new Set(daysOfWeek);
  // Start search from next minute after fromDate
  let cursor = new Date(fromDate.getTime() + 60000);
  cursor.setSeconds(0, 0);
  // Search up to 14 days ahead to find next matching weekday
  for (let offset = 0; offset < 14; offset++) {
    const candidate = new Date(cursor);
    candidate.setDate(cursor.getDate() + offset);
    candidate.setHours(h, min, 0, 0);
    if (!isValidLocalTime(candidate, h, min)) continue; // skip non-existent DST time
    if (!daysSet.has(candidate.getDay())) continue;
    if (candidate <= fromDate) continue;
    return candidate;
  }
  return null;
}

function broadcastScheduledRun(run) {
  try {
    broadcast({ type: 'scheduled_run_update', scheduled_run: {
      id: run.id, schedule_id: run.schedule_id, planned_start_at: run.planned_start_at,
      status: run.status, actual_run_id: run.actual_run_id, attempt_count: run.attempt_count,
      last_error: run.last_error, last_error_at: run.last_error_at, next_retry_at: run.next_retry_at,
    }});
  } catch (_e) { /* ignore */ }
}

function broadcastSchedule(schedule) {
  try {
    if (!schedule) return;
    broadcast({ type: 'schedule_update', schedule });
  } catch (_e) { /* ignore */ }
}

async function restoreProcessing(db) {
  const srq = createScheduledRunQueries(db);
  const results = srq.recoverProcessing();
  for (const r of results) {
    const run = srq.getById(r.id);
    if (run) broadcastScheduledRun(run);
    logger.info({ scheduledRunId: r.id, to: r.to }, 'Recovered processing scheduled_run');
  }
  return results;
}

async function handleOverdueAndMissed(db) {
  const now = new Date();
  const nowIso = toUtcIso(now);
  const scheduleQ = createScheduleQueries(db);
  const srq = createScheduledRunQueries(db);

  // 1) Mark existing overdue scheduled as missed
  const overdueCount = srq.markScheduledAsMissedIfOverdue(nowIso);
  if (overdueCount > 0) logger.info({ overdueCount }, 'Marked overdue scheduled as missed');

  // For each overdue that became missed, broadcast
  // (markScheduledAsMissedIfOverdue already updated, need to broadcast those)
  // Instead we query missed after and broadcast? Simpler to query all newly missed by time
  // Already covered partially; broadcast after generation below

  // 2) For each active schedule, generate missing missed slots up to limit 100
  const active = scheduleQ.getAllRaw().filter(s => s.is_active);
  for (const sched of active) {
    let days;
    try { days = JSON.parse(sched.days_of_week); } catch { continue; }
    if (!Array.isArray(days) || days.length === 0) continue;

    // Find last known planned_start_at for this schedule
    const allRuns = srq.getByScheduleId(sched.id);
    let lastDate = null;
    if (allRuns.length > 0) {
      const max = allRuns.reduce((a, b) => a.planned_start_at > b.planned_start_at ? a : b);
      lastDate = fromUtcIso(max.planned_start_at);
    } else {
      lastDate = fromUtcIso(sched.created_at);
    }

    // Generate all candidate slots between lastDate (exclusive) and now (inclusive)
    const candidates = [];
    let cursor = new Date(lastDate);
    // Avoid infinite loop, limit 120 iterations
    for (let i = 0; i < 200; i++) {
      const next = computeNextSlot(cursor, sched.time_of_day, days);
      if (!next) break;
      if (next > now) break;
      candidates.push(next);
      cursor = next;
      if (candidates.length > 200) break;
    }

    // Apply limit 100: keep only nearest 100 if more
    let toCreate = candidates;
    if (candidates.length > 100) {
      toCreate = candidates.slice(candidates.length - 100);
      logger.info({ scheduleId: sched.id, discarded: candidates.length - 100 }, 'Discarded old missed slots beyond limit');
    }

    for (const dt of toCreate) {
      const iso = toUtcIso(dt);
      if (srq.exists(sched.id, iso)) continue;
      const created = srq.updatePlannedAsMissed(sched.id, iso);
      if (created) {
        broadcastScheduledRun(created);
        logger.info({ scheduleId: sched.id, planned: iso }, 'Created missed slot');
      }
    }
  }

  // Broadcast all missed after generation (for modal)
  const missed = srq.getMissed();
  for (const m of missed) broadcastScheduledRun(m);
}

async function ensureFutureSlots(db) {
  const now = new Date();
  const scheduleQ = createScheduleQueries(db);
  const srq = createScheduledRunQueries(db);
  const active = scheduleQ.getAllRaw().filter(s => s.is_active);
  for (const sched of active) {
    if (srq.hasFutureSlot(sched.id)) continue;
    // Compute next slot after now
    let days;
    try { days = JSON.parse(sched.days_of_week); } catch { continue; }
    const next = computeNextSlot(now, sched.time_of_day, days);
    if (!next) continue;
    const iso = toUtcIso(next);
    if (srq.exists(sched.id, iso)) continue;
    const created = srq.createFutureSlot(sched.id, iso);
    if (created) {
      broadcastScheduledRun(created);
      const enriched = scheduleQ.getById(sched.id);
      broadcastSchedule(enriched);
      logger.info({ scheduleId: sched.id, planned: iso }, 'Created future scheduled slot');
    }
  }
}

async function processDueRuns(db) {
  if (polling) return;
  polling = true;
  try {
    const nowIso = new Date().toISOString();
    const srq = createScheduledRunQueries(db);
    const scheduleQ = createScheduleQueries(db);

    // Find due: status scheduled, planned <= now, next_retry_at null or <= now, attempt <3 (handled in query)
    const dueRows = db.prepare(`
      SELECT * FROM scheduled_runs
      WHERE status = 'scheduled' AND planned_start_at <= ?
        AND (next_retry_at IS NULL OR next_retry_at <= ?)
        AND attempt_count < 3
      ORDER BY planned_start_at ASC
    `).all(nowIso, nowIso);

    for (const row of dueRows) {
      // Atomic claim
      const claimed = srq.claim(row.id);
      if (!claimed) continue;
      broadcastScheduledRun(claimed);
      logger.info({ scheduledRunId: row.id, scheduleId: row.schedule_id }, 'Claimed scheduled_run');

      // Try to create run from template and handoff to executor
      try {
        const schedule = scheduleQ.getByIdRaw(row.schedule_id);
        if (!schedule) {
          throw new Error('schedule not found');
        }
        if (!schedule.is_active) {
          // If schedule inactive, don't execute, mark as failed? But spec says overdue already handled; for active check, skip
          throw new Error('schedule inactive');
        }
        const templateId = schedule.template_run_id;
        // Check template exists and has valid tasks will be done inside transaction
        const result = srq.createRunFromTemplateAtomically(claimed.id, templateId);
        // After transaction, broadcast executed
        broadcastScheduledRun(result.scheduledRun);
        logger.info({ scheduledRunId: claimed.id, runId: result.runId }, 'Scheduled run executed, created ordinary run');

        // Handoff to executor after commit
        const { launchRun } = require('../executor/launcher');
        try {
          await launchRun(result.runId, { db });
        } catch (launchErr) {
          logger.error({ err: launchErr.message, runId: result.runId }, 'Failed to launch scheduled run executor');
          // Don't revert scheduled_run executed status; run will be marked failed via executor catch
        }

        // After execution, ensure next future slot
        await ensureFutureSlots(db);
      } catch (err) {
        const msg = err.message || String(err);
        logger.error({ err: msg, scheduledRunId: row.id }, 'Failed to process scheduled run');
        if (msg.includes('template has no valid tasks') || msg.includes('schedule not found') || msg.includes('schedule inactive')) {
          srq.markFailed(row.id, msg);
          const failed = srq.getById(row.id);
          if (failed) broadcastScheduledRun(failed);
        } else {
          // temporary error -> retry
          const updated = srq.markRetryOrFailed(row.id, msg);
          if (updated) broadcastScheduledRun(updated);
        }
        // Even after failure, ensure next future slot not blocked
        try { await ensureFutureSlots(db); } catch (_e) { /* ignore */ }
      }
    }
  } finally {
    polling = false;
  }
}

async function start() {
  if (intervalId) return;
  const db = getDatabase();

  // Strict order per TASK
  await restoreProcessing(db);
  await handleOverdueAndMissed(db);
  await ensureFutureSlots(db);

  // Polling
  intervalId = setInterval(() => {
    const db2 = getDatabase();
    processDueRuns(db2).catch(err => logger.error({ err: err.message }, 'Scheduler poll error'));
  }, POLL_MS);
  // Immediate poll after startup (but after ensuring future slots)
  processDueRuns(db).catch(err => logger.error({ err: err.message }, 'Scheduler initial poll error'));
  logger.info('Scheduler started');
}

function stop() {
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
    logger.info('Scheduler stopped');
  }
}

module.exports = { start, stop, computeNextSlot, parseTimeOfDay, POLL_MS };
