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
const { createSchedulerV1Queries, computeDue, computeNextFromTimeOfDay, computeNextFromCron, SCHEDULE_OCCURRENCE_NON_TERMINAL, classifyOverdue, MISSED_GRACE_MS } = require('./scheduler-v1');
const { createSchedulerArbiterClient, POLL_INTERVAL_MS } = require('../control-plane/scheduler-arbiter-client');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// WMM-20261010-03: offer-gate rejection codes mirrored from the CP internal
// scheduler router (internal-scheduler-routes.js). The tick maps a rejected
// offer (CP policy gate, before upsert — no grant ever exists) to occurrence
// failed with the SAME code; safe error messages carry no paths/secrets.
const OFFER_GATE_MESSAGES = {
  PROJECT_NOT_FOUND: 'Project not found',
  PROJECT_NOT_ENABLED: 'Project is not enabled',
  PROJECT_UNAVAILABLE: 'Automation source is unavailable',
};

/**
 * Parse the offer-gate code out of a rejected-offer error. The CP answers
 * with a stable envelope ({ error: { code } }); upstream legacy bodies may
 * use the flat { code } shape — accept both (same pattern as upstreamRunCode).
 * Returns the mapped code, or null for any other error (dispatch_failure).
 * @param {Error & {body?: string}} err
 * @returns {string|null}
 */
function parseOfferGateCode(err) {
  let body = null;
  if (err && typeof err.body === 'string') {
    try { body = JSON.parse(err.body); } catch { return null; }
  } else if (err && typeof err.body === 'object') {
    body = err.body;
  }
  if (!body || typeof body !== 'object') return null;
  const code = (body.error && body.error.code) || body.code;
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(OFFER_GATE_MESSAGES, code)) return code;
  return null;
}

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
 * @param {object} [opts.executor]          - AutomationV1Executor instance (WMM-20261009-04);
 *                                             required for the tick to submit runs
 * @param {string} [opts.catalogueRoot]     - automation catalogue root (default: env resolution)
 * @param {number} [opts.pollIntervalMs]    - terminal poll interval (default 2000ms, §2 bounded poll)
 * @param {number} [opts.terminalMarginMs]  - margin over manifest.timeoutSeconds (default 60000ms)
 */
function createRuntimeScheduler(opts) {
  const { controlPlaneBaseUrl, runtimeAuthKey, runtimeId, userId } = opts;
  // WMM-20261010-01 slice 1: the legacy launchRun-compat parameter was
  // removed from the signature — WMM-20261009-04 already moved every caller
  // to the injected AutomationV1Executor (submitRun), so no caller passes it.
  const pollTimeoutMs = opts.pollTimeoutMs != null ? opts.pollTimeoutMs : POLL_INTERVAL_MS;
  const pollIntervalMs = opts.pollIntervalMs != null ? opts.pollIntervalMs : 2000;
  const terminalMarginMs = opts.terminalMarginMs != null ? opts.terminalMarginMs : 60000;
  const executor = opts.executor || null;
  const catalogueRoot = opts.catalogueRoot || process.env.WEBMM_CATALOGUE_ROOT || process.env.WEBMM_AUTOMATION_ROOT;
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
          const next = computeNextFromCron(new Date(), schedule.cron_expr, schedule.timezone);
          sq.updateNextFire(schedule.id, next ? next.toISOString() : null, schedule.last_fire_at);
        } else {
          const next = computeNextFromTimeOfDay(new Date(), schedule.time_of_day, daysOfWeekRaw || [], schedule.timezone);
          sq.updateNextFire(schedule.id, next ? next.toISOString() : null, schedule.last_fire_at);
        }
      }

      // WMM-20261014-03: missed classification — AFTER generation, BEFORE
      // the offer stage. A pending occurrence older than now - grace with
      // no run is overdue; the schedule's missed_policy decides what
      // happens (skip → all skipped; run_once → oldest stays pending for
      // the ordinary offer, the rest skipped). Idempotent: skipped is
      // terminal, so a repeated tick sees no overdue pending rows. The
      // UNIQUE(schedule, planned_start_at) guard plus the advancing
      // next_fire_at above ensure the same window is never regenerated.
      // Targets are ALL schedules with overdue pending rows — not just
      // active/due ones: a pending occurrence can age past the grace while
      // next_fire_at already advanced (no grant + idle server).
      const classifyNow = new Date();
      const graceCutoff = new Date(classifyNow.getTime() - MISSED_GRACE_MS).toISOString();
      for (const scheduleId of sq.getSchedulesWithOverduePending(graceCutoff)) {
        const overdue = sq.getOverduePendingBySchedule(scheduleId, graceCutoff);
        if (overdue.length === 0) continue;
        const schedule = sq.getSchedule(scheduleId);
        if (!schedule) continue;
        // Pre-slice rows carry missed_policy='skip' by DEFAULT — the column
        // default matches the pre-slice behaviour (no compensation).
        const policy = schedule.missed_policy === 'run_once' ? 'run_once' : 'skip';
        const { skip } = classifyOverdue(overdue, policy, classifyNow);
        const skipIds = skip.map((o) => o.id);
        if (skipIds.length > 0) {
          const n = sq.markSkipped(skipIds);
          logger.info({ scheduleId, policy, skipped: n }, 'Missed occurrences classified');
          // WMM-20261014-04: emit the proactive-button event (same
          // registry as run.finished). One message per schedule with
          // ≤5 button pairs is the notifier's job; the payload carries
          // ids + names only (allowlisted projection, no secrets).
          try {
            const { getEventRegistry } = require('../notify/events');
            getEventRegistry().emit('occurrences.skipped', {
              scheduleId,
              occurrences: skip.map((o) => ({
                id: o.id,
                projectName: o.project_name || null,
                plannedStartAt: o.planned_start_at || null,
              })),
            });
          } catch { /* notifications are best-effort */ }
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

        // WMM-20261010-02: pre-offer catalogue gate — fail-fast BEFORE the
        // grant is acquired (scan-level exists && valid; no policy in the
        // runtime by design). A broken occurrence must not consume global
        // slots, per-user limits or the 900s hold window: no acquireGrant,
        // no executor.submitRun, no releaseGrant (nothing was granted).
        // Scan is per-tick (freshness over perf — catalogue is operator-managed
        // and may change between ticks). projectId is not a secret.
        try {
          const { scanCatalogue, getCatalogueRoot } = require('../control-plane/catalogue-policy');
          const gateRoot = catalogueRoot || getCatalogueRoot(process.env);
          const gateRecord = scanCatalogue(gateRoot).get(occ.project_name);
          if (!gateRecord) {
            logger.warn({ occurrenceId: occ.id }, 'Pre-offer gate: unknown project, occurrence failed');
            sq.updateStatus(occ.id, 'failed', {
              completedAt: new Date().toISOString(),
              errorCode: 'PROJECT_NOT_FOUND',
              errorMessage: `Unknown project: ${occ.project_name}`,
            });
            continue;
          }
          if (!gateRecord.valid) {
            logger.warn({ occurrenceId: occ.id }, 'Pre-offer gate: invalid project, occurrence failed');
            sq.updateStatus(occ.id, 'failed', {
              completedAt: new Date().toISOString(),
              errorCode: 'PROJECT_UNAVAILABLE',
              errorMessage: `Automation source unavailable for project: ${occ.project_name}`,
            });
            continue;
          }
        } catch (gateErr) {
          // Fail-open to the submit path: buildSnapshot's MANIFEST_* mapping
          // there is the existing contract and stays the backstop.
          logger.warn({ err: gateErr.message, occurrenceId: occ.id }, 'Pre-offer gate scan failed, deferring to submitRun');
        }

        try {
          const occurrenceData = {
            runId,
            profileId: occ.profile_id,
            taskIds,
            plannedAt: occ.scheduled_for,
            scheduledFor: occ.scheduled_for,
            // WMM-20261010-03: the CP offer-gate needs the project name to
            // apply the operator policy before upsert. Always present on the
            // occurrence row (schedule-created occurrences carry it).
            projectName: occ.project_name,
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
            await submitRun(occ, grant, sq);
            submitted = true;
          } else {
            // No grant: leave pending so the next tick re-offers; log the
            // 30s sleep interval for acceptance §9.4 evidence.
            if (sq.getOccurrence(occ.id).status === 'pending') sq.updateStatus(occ.id, 'offered');
            logger.info({ occurrenceId: occ.id }, `No grant available, sleeping ${POLL_INTERVAL_MS}ms before re-poll`);
          }
        } catch (err) {
          // WMM-20261010-03: the CP offer-gate rejects offers of
          // disabled/unknown/invalid projects BEFORE upsert (no grant ever
          // exists). Map those stable codes to occurrence failed with the SAME
          // code; anything else stays dispatch_failure. Both body shapes are
          // accepted (nested { error: { code } } and flat { code }).
          const offerGateCode = parseOfferGateCode(err);
          if (offerGateCode) {
            logger.warn({ occurrenceId: occ.id, code: offerGateCode }, 'Offer rejected by control-plane policy gate');
            sq.updateStatus(occ.id, 'failed', {
              completedAt: new Date().toISOString(),
              errorCode: offerGateCode,
              errorMessage: OFFER_GATE_MESSAGES[offerGateCode],
            });
            continue;
          }
          logger.error({ err: err.message, occurrenceId: occ.id }, 'Failed to process occurrence');
          sq.updateStatus(occ.id, 'failed', { errorCode: 'dispatch_failure', errorMessage: err.message });
        }
      }

      // WMM-20261216-01: scheduler lag measurement (TS §23.3) — stamp the
      // last successful tick into the runtime KV. Best-effort: a failed stamp
      // never fails the tick (lag then reports null until the next success).
      try {
        const { createSystemConfigQueries } = require('../db');
        createSystemConfigQueries(db).set('scheduler_last_tick_at', new Date().toISOString());
      } catch (err) {
        logger.warn({ err: err.message, component: 'scheduler-v1' }, 'Failed to stamp scheduler_last_tick_at');
      }
    } catch (err) {
      logger.error({ err: err.message, component: 'scheduler-v1' }, 'Scheduler v1 tick failed');
      // WMM-20261014-01: emit scheduler.tick_failed alongside the existing
      // log (behaviour unchanged). Payload is the error message only,
      // truncated; the registry isolates subscriber throws so a broken
      // notifier can never stop the tick loop.
      try {
        const { getEventRegistry } = require('../notify/events');
        getEventRegistry().emit('scheduler.tick_failed', { error: String(err && err.message || err).slice(0, 200) });
      } catch { /* notifications are best-effort */ }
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
   * Submit a run to the local AutomationV1Executor and release the grant after
   * terminal (WMM-20261009-04 §4.2).
   *
   * - Snapshot is built server-side from the catalogue (no policy gate).
   * - After submit, run_id is backfilled on the occurrence.
   * - Bounded poll: manifest.timeoutSeconds + terminalMarginMs, every
   *   pollIntervalMs. Terminal run status maps to occurrence status per §4.2.
   * - Poll timeout does NOT kill the run (executor lives its own lifecycle).
   * - The grant is released in finally regardless of outcome.
   */
  async function submitRun(occurrence, grant, sq) {
    let runId = null;
    try {
      if (!executor) {
        throw Object.assign(new Error('executor missing'), { code: 'EXECUTOR_UNAVAILABLE' });
      }
      // Server-side snapshot; policy-check is a create-time concern (out of
      // scope for the tick). MANIFEST_* → occurrence failed with the code.
      const { buildSnapshot } = require('../automation-snapshot');
      const snapshot = buildSnapshot(occurrence.project_name, {
        catalogueRoot: catalogueRoot || undefined,
        requireEnabled: false,
      });
      const run = executor.submitRun({
        snapshot,
        profileIds: [occurrence.profile_id],
        maxParallel: 1,
      });
      runId = run.id;
      sq.updateStatus(occurrence.id, 'executing', { runId });

      const timeoutMs = Math.max(1, Math.floor(Number(snapshot.manifest.timeoutSeconds) * 1000)) + terminalMarginMs;
      const deadline = Date.now() + timeoutMs;
      const terminal = await new Promise((resolve) => {
        const poll = () => {
          const current = executor.queries.getRun(runId);
          if (current && ['completed', 'partial', 'failed', 'cancelled', 'timed_out'].includes(current.status)) {
            resolve(current);
            return;
          }
          if (Date.now() >= deadline) {
            resolve(null);
            return;
          }
          setTimeout(poll, pollIntervalMs);
        };
        poll();
      });

      if (!terminal) {
        // Poll timeout: occurrence failed, run untouched.
        logger.warn({ runId, occurrenceId: occurrence.id }, 'Run terminal poll timed out; run left running');
        sq.updateStatus(occurrence.id, 'failed', {
          runId,
          completedAt: new Date().toISOString(),
          errorCode: 'EXECUTION_TIMEOUT',
          errorMessage: 'Run did not reach terminal within poll window',
        });
        return;
      }

      // Terminal mapping (§4.2). runId is re-passed on every update: the
      // occurrence UPDATE rewrites all optional columns, so omitting it
      // would wipe the backfilled run_id.
      if (terminal.status === 'completed') {
        sq.updateStatus(occurrence.id, 'completed', { runId, completedAt: new Date().toISOString() });
      } else if (terminal.status === 'cancelled') {
        sq.updateStatus(occurrence.id, 'failed', {
          runId,
          completedAt: new Date().toISOString(),
          errorCode: 'RUN_CANCELLED',
          errorMessage: 'Run was cancelled',
        });
      } else {
        // partial | failed | timed_out
        const code = terminal.error_code && String(terminal.error_code).length <= 64
          ? String(terminal.error_code)
          : 'EXECUTION_FAILED';
        sq.updateStatus(occurrence.id, 'failed', {
          runId,
          completedAt: new Date().toISOString(),
          errorCode: code,
          errorMessage: `Run ${terminal.status}`,
        });
      }
    } catch (err) {
      logger.error({ err: err.message, runId, occurrenceId: occurrence.id }, 'Run execution failed');
      sq.updateStatus(occurrence.id, 'failed', {
        ...(runId ? { runId } : {}),
        completedAt: new Date().toISOString(),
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
