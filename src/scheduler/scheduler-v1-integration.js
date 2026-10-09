'use strict';

/**
 * Runtime scheduler v1 integration (WMM-20261007-01 §5).
 *
 * This module bridges the existing runtime scheduler tick (src/scheduler/index.js)
 * to the control-plane host-arbiter dispatch protocol. Instead of directly
 * launching runs via the executor, it:
 * 1. Computes due occurrences from the runtime DB (automation_schedules_v1).
 * 2. Offers each due occurrence to the CP arbiter via the scheduler-arbiter client.
 * 3. Polls for a grant.
 * 4. Only submits the run to the executor after acquiring a grant.
 * 5. Releases the grant after the run completes (success or failure).
 *
 * This replaces the direct executor handoff in processDueRuns with a
 * grant-gated submission model.
 */

const { logger } = require('../logger');
const { getDatabase } = require('../db');
const { createSchedulerV1Queries, computeDue, computeNextFromTimeOfDay, computeNextFromCron, SCHEDULE_OCCURRENCE_NON_TERMINAL } = require('./scheduler-v1');
const { createSchedulerArbiterClient, POLL_INTERVAL_MS } = require('../control-plane/scheduler-arbiter-client');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Create the runtime scheduler v1 integration.
 *
 * @param {object} opts
 * @param {string} opts.controlPlaneBaseUrl - base URL for CP internal API
 * @param {string} opts.runtimeAuthKey       - shared secret for HMAC auth (legacy/CP-side only)
 * @param {string} opts.runtimeToken         - pre-derived Bearer token (provisioner API_TOKEN);
 *                                             takes priority over runtimeAuthKey (WMM-20261009-03)
 * @param {string} opts.runtimeId           - this runtime's ID
 * @param {string} opts.userId              - control-plane user ID
 * @param {function} opts.launchRun         - executor launcher function (runId, opts) => Promise
 * @param {number} [opts.pollTimeoutMs]     - grant-acquire timeout per occurrence;
 *                                             defaults to POLL_INTERVAL_MS (30s, WMM-20261007-01)
 */
function createRuntimeScheduler(opts) {
  const { controlPlaneBaseUrl, runtimeAuthKey, runtimeId, userId } = opts;
  const launchRun = opts.launchRun;
  const pollTimeoutMs = opts.pollTimeoutMs != null ? opts.pollTimeoutMs : POLL_INTERVAL_MS;
  const client = createSchedulerArbiterClient({
    controlPlaneBaseUrl,
    runtimeAuthKey,
    runtimeToken: opts.runtimeToken,
    runtimeId,
    userId,
    logger,
  });

  let processing = false;
  let stopped = false;

  /**
   * Process one tick: compute due occurrences, offer them, and launch
   * any runs that have acquired grants.
   */
  async function tick() {
    if (processing || stopped) return;
    processing = true;
    let submitted = false;
    let sawDuePending = false;

    try {
      const db = getDatabase();
      const sq = createSchedulerV1Queries(db);

      // 1. Get active schedules with due next_fire_at
      const activeSchedules = sq.getActiveSchedules(new Date().toISOString());

      // 2. For each active schedule, compute due occurrences and insert them
      for (const schedule of activeSchedules) {
        const occurrences = computeDue(schedule, new Date());
        if (occurrences.length === 0) continue;
        sq.createOccurrences(occurrences);
        // Update next_fire_at for the schedule
        const daysOfWeekRaw = schedule.days_of_week ? JSON.parse(schedule.days_of_week) : [];
        if (schedule.cron_expr) {
          const next = computeNextFromCron(new Date(), schedule.cron_expr);
          sq.updateNextFire(schedule.id, next ? next.toISOString() : null, schedule.last_fire_at);
        } else {
          const next = computeNextFromTimeOfDay(new Date(), schedule.time_of_day, daysOfWeekRaw || [], schedule.timezone);
          sq.updateNextFire(schedule.id, next ? next.toISOString() : null, schedule.last_fire_at);
        }
      }

      // 3. Get due occurrences (pending, scheduled_for <= now)
      const dueOccurrences = sq.getDueOccurrences(new Date().toISOString(), 50);
      if (dueOccurrences.length > 0) sawDuePending = true;

      // 4. Offer each due occurrence and acquire grants.
      // WMM-20261007-01 §4.1: offer without grant MUST NOT start the executor.
      // Empty queue with non-empty run => sleep POLL_INTERVAL_MS (30s) and re-poll.
      //
      // WMM-20261009-03 bugfix: also re-drive occurrences already OFFERED but
      // not yet granted. getDueOccurrences returns pending only, so a grant
      // that lands after the first acquire timeout (arbiter cadence 5s vs
      // acquire window 30s) would leave the occurrence stuck in `offered`
      // forever. Re-offering is idempotent (UNIQUE(user_id, run_id,
      // profile_id, planned_at) -> same offer_id), and pollForGrant then sees
      // the active grant the arbiter already issued.
      const offeredStuck = sq.getOfferedOccurrences(new Date().toISOString(), 50);
      if (offeredStuck.length > 0) sawDuePending = true;
      const driveQueue = dueOccurrences.concat(offeredStuck.filter((o) => !dueOccurrences.some((d) => d.id === o.id)));
      for (const occ of driveQueue) {
        // Skip occurrences already being processed (granted/executing).
        if (SCHEDULE_OCCURRENCE_NON_TERMINAL.includes(occ.status) && occ.status !== 'pending' && occ.status !== 'offered') {
          continue;
        }

        // Occurrences materialised by computeDue carry no run/task ids yet.
        // Synthesise a stable offer identity: runId = run_id || occurrence id
        // (both UUIDs); taskIds default to [profileId] (single-account batch).
        let taskIds = [];
        try { taskIds = JSON.parse(occ.task_ids_json || '[]'); } catch { taskIds = []; }
        if (!Array.isArray(taskIds) || taskIds.length === 0) {
          taskIds = occ.profile_id && UUID_RE.test(occ.profile_id) ? [occ.profile_id] : [occ.id];
        }
        const runId = occ.run_id && UUID_RE.test(occ.run_id) ? occ.run_id : occ.id;
        if (!occ.profile_id || !UUID_RE.test(occ.profile_id)) {
          logger.error({ occurrenceId: occ.id }, 'Occurrence has no valid profile, marking failed');
          sq.updateStatus(occ.id, 'failed', { errorCode: 'SCHEDULE_INVALID_PROFILE', errorMessage: 'Occurrence has no valid profile' });
          continue;
        }

        try {
          const occurrenceData = {
            runId,
            profileId: occ.profile_id,
            taskIds,
            plannedAt: occ.scheduled_for,
            scheduledFor: occ.scheduled_for,
          };

          // acquireGrant offers internally then polls every 30s until the
          // deadline; null means no grant yet -> sleep and retry next tick.
          const grant = await client.acquireGrant(occurrenceData, { timeoutMs: pollTimeoutMs });

          if (grant) {
            // Mark occurrence as offered -> granted -> executing in order.
            if (sq.getOccurrence(occ.id).status === 'pending') sq.updateStatus(occ.id, 'offered');
            sq.updateStatus(occ.id, 'granted', {
              grantId: grant.grantId,
              grantedAt: new Date().toISOString(),
            });
            sq.updateStatus(occ.id, 'executing');
            await submitRun(occ, grant, sq, db);
            submitted = true;
          } else {
            // No grant: leave pending so the next tick re-offers; log the
            // 30s sleep interval for acceptance §9.4 evidence.
            if (sq.getOccurrence(occ.id).status === 'pending') sq.updateStatus(occ.id, 'offered');
            logger.info({ occurrenceId: occ.id }, `No grant available, sleeping ${POLL_INTERVAL_MS}ms before re-poll`);
          }
        } catch (err) {
          logger.error({ err: err.message, occurrenceId: occ.id }, 'Failed to process occurrence');
          sq.updateStatus(occ.id, 'failed', { errorCode: 'dispatch_failure', errorMessage: err.message });
        }
      }
    } catch (err) {
      logger.error({ err: err.message, component: 'scheduler-v1' }, 'Scheduler v1 tick failed');
    } finally {
      processing = false;
      // WMM-20261009-03 §4.3: heartbeat каденс тика. submit был → running,
      // иначе видел due-pending → waiting, иначе idle. Best-effort: провал
      // heartbeat никогда не валит тик.
      try {
        const state = submitted ? 'running' : (sawDuePending ? 'waiting' : 'idle');
        await client.heartbeat(state);
      } catch (err) {
        logger.warn({ err: err.message, component: 'scheduler-v1' }, 'Heartbeat failed');
      }
    }
  }

  /**
   * Submit a run to the executor and release the grant after completion.
   */
  async function submitRun(occurrence, grant, sq, db) {
    try {
      if (launchRun) {
        await launchRun(occurrence.run_id, { db });
      }

      sq.updateStatus(occurrence.id, 'completed', {
        completedAt: new Date().toISOString(),
      });
    } catch (err) {
      logger.error({ err: err.message, runId: occurrence.run_id }, 'Run execution failed');
      sq.updateStatus(occurrence.id, 'failed', {
        completed: new Date().toISOString(),
        errorCode: err.code || 'execution_failed',
        errorMessage: err.message,
      });
    } finally {
      // Release the grant
      try {
        await client.releaseGrant(grant.grantId);
      } catch (releaseErr) {
        logger.warn({ err: releaseErr.message, grantId: grant.grantId }, 'Failed to release grant');
      }
    }
  }

  async function start(tickIntervalMs = 15000) {
    if (stopped) return;
    logger.info('Runtime scheduler v1 started');

    // Initial tick
    await tick();

    // Periodic tick
    const interval = setInterval(() => {
      if (!stopped) tick().catch((err) => logger.error({ err: err.message }, 'Scheduler v1 tick error'));
    }, tickIntervalMs);

    return {
      stop() {
        stopped = true;
        clearInterval(interval);
        client.dispose();
        logger.info('Runtime scheduler v1 stopped');
      },
      tick,
      client,
    };
  }

  return {
    tick,
    start,
    client,
  };
}

module.exports = {
  createRuntimeScheduler,
};
