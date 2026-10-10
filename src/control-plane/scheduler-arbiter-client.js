'use strict';

/**
 * Runtime-side host-arbiter scheduler v1 client (WMM-20261007-01 §5).
 *
 * This module lives in the user-runtime service (src/scheduler/index.js) and
 * connects the existing tick-based scheduler to the control-plane host-arbiter
 * dispatch loop. It replaces the direct automation-v1 executor submission with
 * a grant-gated submission model.
 *
 * Protocol (runtime -> CP via internal endpoints, HMAC-authenticated):
 *  1. POLL  -> GET /internal/scheduler/poll?userId=...&offer_id=...
 *  2a. YES -> runtime submits the run, then RELEASES the grant after completion.
 *  2b. NO  -> runtime OFFERs the due occurrence, then sleeps 30s and re-polls.
 *  All OFFER/HEARTBEAT calls MUST happen over the HMAC-authenticated channel.
 *  The CP arbiter enforces FIFO + round-robin, per-user limits, and a CPU/memory
 *  load-gate before issuing grants. Runtimes MUST NOT self-dispatch outside a
 *  granted slot — doing so violates the concurrency contract and risks
 *  oversubscription of host profile leases.
 */

const crypto = require('crypto');
const { setTimeout: wait } = require('timers/promises');

const POLL_INTERVAL_MS = 30000;
const HEARTBEAT_INTERVAL_MS = 30000;
const DEFAULT_TIMEOUT_MS = 280000; // 280s — safely under the 300s hold window

// Re-export for testing — matches the CP's verifyRuntimeToken / deriveRuntimeApiToken
function deriveRuntimeToken(userId, runtimeAuthKey) {
  // Match runtime-auth.js exactly: context is "webmm-runtime-api-v1\0"
  // (literal backslash-zero, not a null byte, per the source).
  const runtimeAuthContext = 'webmm-runtime-api-v1\\0';
  return crypto.createHmac('sha256', String(runtimeAuthKey))
    .update(`${runtimeAuthContext}${userId}`, 'utf8')
    .digest('hex');
}

/**
 * Resolve the Bearer token for the internal channel.
 *
 * WMM-20261009-03: inside the runtime container the master key is no longer
 * present, so callers pass the already-derived runtime API_TOKEN via
 * `runtimeToken` (provisioner-injected, byte-identical to the derivation).
 * The master-key derivation path remains for CP-side/legacy consumers.
 *
 * @returns {string} Bearer token value
 */
function resolveBearerToken(userId, runtimeAuthKey, runtimeToken) {
  if (typeof runtimeToken === 'string' && runtimeToken.length > 0) {
    return runtimeToken;
  }
  return deriveRuntimeToken(userId, runtimeAuthKey);
}

/**
 * Create a scheduler-arbiter client for a single runtime.
 *
 * @param {object} opts
 * @param {string} opts.controlPlaneBaseUrl - base URL of the CP internal API (e.g. http://cp:8090/api/v1)
 * @param {string} opts.runtimeAuthKey     - shared secret (WEBMM_RUNTIME_AUTH_KEY)
 * @param {string} opts.runtimeId          - this runtime's ID (from provisioner-client)
 * @param {string} opts.userId             - control-plane user ID this runtime is bound to
 * @param {string} [opts.runtimeToken]     - pre-derived Bearer token (provisioner-injected
 *                                            API_TOKEN inside the runtime container);
 *                                            takes priority over runtimeAuthKey derivation
 * @param {function} opts.logger           - optional logger
 */
function createSchedulerArbiterClient(opts) {
  const { controlPlaneBaseUrl, runtimeAuthKey, runtimeId, userId } = opts;
  const logger = opts.logger || { info: () => {}, warn: () => {}, error: () => {} };
  const bearerToken = resolveBearerToken(userId, runtimeAuthKey, opts.runtimeToken);
  const baseHeaders = {
    'authorization': `Bearer ${bearerToken}`,
    'content-type': 'application/json',
  };
  let heartbeatTimer = null;
  let currentGrant = null;

  async function api(path, method, body) {
    const url = `${controlPlaneBaseUrl}/internal/scheduler${path}`;
    const res = await fetch(url, {
      method,
      headers: { ...baseHeaders, 'x-runtime-id': runtimeId, 'x-user-id': userId },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    if (!res.ok) {
      const err = new Error(`Scheduler API ${method} ${path} failed: ${res.status}`);
      err.status = res.status;
      err.body = await res.text().catch(() => '');
      throw err;
    }
    return res.json();
  }

  /**
   * Poll for a grant on a previously-offered occurrence.
   *
   * WMM-20261009-03 bugfix: the CP router answers 404 `NO_GRANT` /
   * `OFFER_NOT_FOUND` while the arbiter has not issued a grant yet — this
   * is the NORMAL waiting state (offer before grant), not a failure.
   * The generic api() throws on !ok; here that 404 must map to null so
   * acquireGrant keeps polling instead of aborting the tick.
   *
   * @param {string} offerId - the offer_id returned from offer()
   * @returns {Promise<object|null>} grant object or null if no grant yet
   */
  async function pollGrant(offerId) {
    const params = new URLSearchParams({ userId, offer_id: offerId });
    const url = `${controlPlaneBaseUrl}/internal/scheduler/poll?${params}`;
    // Network-level failures propagate as real errors.
    const res = await fetch(url, {
      method: 'GET',
      headers: { ...baseHeaders, 'x-runtime-id': runtimeId, 'x-user-id': userId },
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    if (res.status === 404) {
      // No grant yet (arbiter still deciding) — not an error.
      return null;
    }
    if (!res.ok) {
      const err = new Error(`Scheduler API GET /poll failed: ${res.status}`);
      err.status = res.status;
      err.body = await res.text().catch(() => '');
      throw err;
    }
    const result = await res.json();
    if (result && result.grantId && result.holdUntil) {
      currentGrant = {
        grantId: result.grantId,
        offerId,
        holdUntil: result.holdUntil,
      };
      return currentGrant;
    }
    return null;
  }

  /**
   * Offer a due occurrence to the control-plane arbiter.
   * WMM-20261010-03: occurrence may carry `projectName` (string). Sent as a
   * non-empty string only; omitted when absent/empty (never null — the CP
   * treats an explicit null as a bad-shape body).
   * @param {object} occurrence - { runId, profileId, taskIds, plannedAt, scheduledFor, projectName? }
   * @returns {Promise<{offerId: string, status: string}>}
   */
  async function offer(occurrence) {
    const body = {
      userId,
      runId: occurrence.runId,
      profileId: occurrence.profileId,
      taskIds: occurrence.taskIds,
      plannedAt: occurrence.plannedAt,
      scheduledFor: occurrence.scheduledFor,
    };
    if (typeof occurrence.projectName === 'string' && occurrence.projectName.trim()) {
      body.projectName = occurrence.projectName;
    }
    const result = await api('/offer', 'POST', body);
    logger.info({ occurrenceId: occurrence.runId, result }, 'Offered occurrence to arbiter');
    return { offerId: result.offerId, status: result.status };
  }

  /**
   * Report a heartbeat to the control-plane.
   * @param {'idle'|'waiting'|'running'} state
   */
  async function heartbeat(state) {
    return api('/heartbeat', 'POST', { userId, state });
  }

  /**
   * Explicitly release a grant after completing work.
   * @param {string} grantId
   */
  async function releaseGrant(grantId) {
    try {
      return await api('/release', 'POST', { userId, grantId });
    } finally {
      currentGrant = null;
    }
  }

  /**
   * Acquire a grant by offering an occurrence and polling until a grant
   * is issued. Starts a background heartbeat once granted.
   *
   * @param {object} occurrence - { runId, profileId, taskIds, plannedAt, scheduledFor }
   * @param {object} [opts]
   * @param {number} [opts.timeoutMs] - overall timeout for acquiring a grant
   * @returns {Promise<object|null>} The grant object, or null if timed out.
   */
  async function acquireGrant(occurrence, { timeoutMs } = {}) {
    const deadline = Date.now() + (timeoutMs || DEFAULT_TIMEOUT_MS);

    // Step 1: offer the occurrence
    const { offerId } = await offer(occurrence);

    // Step 2: poll for grant
    while (Date.now() < deadline) {
      const grant = await pollGrant(offerId);
      if (grant) {
        currentGrant = grant;
        startHeartbeatLoop();
        logger.info({ grantId: grant.grantId }, 'Acquired scheduler grant');
        return grant;
      }

      const remaining = deadline - Date.now();
      const sleepMs = Math.min(POLL_INTERVAL_MS, Math.max(remaining, 0));
      if (sleepMs > 0) await wait(sleepMs);
    }

    return null;
  }

  /**
   * Poll for any grant on this user's behalf (without offering).
   * Used as a lighter-weight poll when the occurrence has already been offered.
   * @param {string} offerId
   */
  async function pollForGrant(offerId) {
    return pollGrant(offerId);
  }

  function startHeartbeatLoop() {
    if (heartbeatTimer) clearTimeout(heartbeatTimer);
    heartbeatTimer = setTimeout(async () => {
      if (!currentGrant) return;
      try {
        await heartbeat('running');
      } catch (err) {
        logger.warn({ err: err.message, grantId: currentGrant?.grantId }, 'Heartbeat failed');
      }
      // Schedule next heartbeat if still holding a grant
      if (currentGrant) {
        startHeartbeatLoop();
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function getCurrentGrant() {
    return currentGrant;
  }

  function dispose() {
    stopHeartbeat();
    currentGrant = null;
  }

  return {
    pollGrant,
    pollForGrant,
    offer,
    acquireGrant,
    heartbeat,
    releaseGrant,
    getCurrentGrant,
    stopHeartbeat,
    dispose,
    POLL_INTERVAL_MS,
    HEARTBEAT_INTERVAL_MS,
  };
}

module.exports = {
  createSchedulerArbiterClient,
  deriveRuntimeToken,
  resolveBearerToken,
  POLL_INTERVAL_MS,
  HEARTBEAT_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
};
