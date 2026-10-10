'use strict';

/**
 * Host-arbiter scheduler (WMM-20261007-01 §4).
 *
 * Single-writer control-plane SQLite layer for:
 * - max_concurrent_runtimes (system config, N, default 2)
 * - cp_schedule_offers     (runtime -> CP FIFO queue)
 * - cp_dispatch_grants     (grants issued by the arbiter)
 * - cp_runner_heartbeat    (runtime liveness)
 *
 * The arbiter loop runs in the control plane, NOT in the user runtime.
 * It issues grants only when:
 *   (a) active_grants < N
 *   (b) per-user limit (manual_limit or scheduled_limit) is not exhausted
 *   (c) host load-gate is open (loadavg < cpu_count, mem free > threshold)
 *
 * Round-robin is approximate: an in-memory cursor is persisted to
 * system_config for fairness after restart.
 */

// WMM-20261007-01: tuning constants (documented, not user-facing secrets).
const ARBITER_INTERVAL_MS = 5000;
const GRANT_HOLD_SECONDS = 900;
const HEARTBEAT_TIMEOUT_SECONDS = 900;
const HEARTBEAT_ALIVE_THRESHOLD_SECONDS = 90;
const DEFAULT_MAX_CONCURRENT_RUNTIMES = 2;
const MIN_MAX_CONCURRENT_RUNTIMES = 1;
const MAX_MAX_CONCURRENT_RUNTIMES = 1000;
const ROUND_ROBIN_CURSOR_KEY = 'arbiter_round_robin_cursor';

/** @returns {number} number of CPUs on the host */
function getCpuCount() {
  const cpus = require('os').cpus();
  return Math.max(cpus.length, 1);
}

/** @returns {boolean} true when host load-gate is open (under threshold) */
function isHostLoadGateOpen() {
  try {
    const os = require('os');
    const load = os.loadavg()[0]; // 1-minute load average
    const cpus = getCpuCount();
    if (load >= cpus) return false;
    const memFree = os.freemem();
    const memTotal = os.totalmem();
    if (memTotal > 0 && (memFree / memTotal) < 0.10) return false;
    return true;
  } catch {
    // If we cannot determine loads, fail open (do not block dispatch
    // indefinitely due to a metrics collection error). This matches the
    // WMM-20261007-01 design: pause dispatch only when overload is proven.
    return true;
  }
}

/**
 * @param {import('better-sqlite3').Database} database
 * @param {string} userId
 * @returns {{manual_limit: number, scheduled_limit: number} | null}
 */
function getUserLimits(database, userId) {
  const row = database.prepare(
    'SELECT manual_limit, scheduled_limit FROM cp_users WHERE user_id = ?'
  ).get(userId);
  if (!row) return null;
  return {
    manualLimit: row.manual_limit,
    scheduledLimit: row.scheduled_limit,
  };
}

/**
 * Count active grants for a user (excluding released/cancelled/expired).
 * @param {import('better-sqlite3').Database} database
 * @param {string} userId
 * @returns {number}
 */
function countActiveUserGrants(database, userId) {
  const row = database.prepare(
    'SELECT COUNT(*) AS c FROM cp_dispatch_grants WHERE user_id = ? AND state = ? AND released_at IS NULL'
  ).get(userId, 'active');
  return row ? row.c : 0;
}

/**
 * Count global active grants (state = 'active', not released).
 * @param {import('better-sqlite3').Database} database
 * @returns {number}
 */
function countActiveGlobalGrants(database) {
  const row = database.prepare(
    "SELECT COUNT(*) AS c FROM cp_dispatch_grants WHERE state = 'active' AND released_at IS NULL"
  ).get();
  return row ? row.c : 0;
}

/**
 * Get or default the max_concurrent_runtimes config value (N).
 * @param {import('better-sqlite3').Database} database
 * @returns {number}
 */
function getMaxConcurrentRuntimes(database) {
  const row = database.prepare(
    "SELECT value FROM cp_system_config WHERE key = 'max_concurrent_runtimes'"
  ).get();
  if (!row || row.value === null || row.value === undefined) {
    return DEFAULT_MAX_CONCURRENT_RUNTIMES;
  }
  const n = Number(row.value);
  if (!Number.isInteger(n) || n < MIN_MAX_CONCURRENT_RUNTIMES || n > MAX_MAX_CONCURRENT_RUNTIMES) {
    return DEFAULT_MAX_CONCURRENT_RUNTIMES;
  }
  return n;
}

/**
 * Set the system dispatch config.
 * @param {import('better-sqlite3').Database} database
 * @param {{maxConcurrentRuntimes: number}} opts
 */
function setDispatchConfig(database, { maxConcurrentRuntimes }) {
  const now = new Date().toISOString();
  database.prepare(
    'INSERT INTO cp_system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  ).run('max_concurrent_runtimes', String(maxConcurrentRuntimes), now);
}

/**
 * Get dispatch config as a DTO for the API.
 */
function getDispatchConfig(database) {
  return {
    maxConcurrentRuntimes: getMaxConcurrentRuntimes(database),
    arbiterIntervalMs: ARBITER_INTERVAL_MS,
    grantHoldSeconds: GRANT_HOLD_SECONDS,
    heartbeatTimeoutSeconds: HEARTBEAT_TIMEOUT_SECONDS,
    loadGateOpen: isHostLoadGateOpen(),
    cpuCount: getCpuCount(),
  };
}

/**
 * Upsert an offer from a runtime. Idempotent on UNIQUE(user_id, run_id, profile_id, planned_at).
 * If the offer already exists with status 'granted', re-upsert is a no-op (the runtime is
 * polling for the grant, not re-offering). Existing 'offered' rows are refreshed (offered_at).
 * @param {import('better-sqlite3').Database} database
 * @param {string} userId
 * @param {object} offer
 * @param {string} offer.runId
 * @param {string} offer.profileId
 * @param {string[]} offer.taskIds
 * @param {string} offer.plannedAt
 * @param {string} [offer.projectName] - WMM-20261010-03: optional project
 *   identifier for audit/observability (never used in grant decisions).
 *   NULL for offers from the pre-projectName era.
 * @returns {{offerId: string, status: string}}
 */
function upsertOffer(database, userId, offer) {
  const { runId, profileId, taskIds, plannedAt, projectName } = offer;
  if (!runId || !profileId || !Array.isArray(taskIds) || !plannedAt) {
    const err = new Error('Invalid offer fields');
    err.code = 'INVALID_OFFER';
    throw err;
  }
  const projectNameValue = typeof projectName === 'string' && projectName.trim() ? projectName.trim() : null;
  const offerId = require('crypto').randomUUID();
  const taskIdsJson = JSON.stringify(taskIds);
  const now = new Date().toISOString();

  const existing = database.prepare(
    'SELECT offer_id, status FROM cp_schedule_offers WHERE user_id = ? AND run_id = ? AND profile_id = ? AND planned_at = ?'
  ).get(userId, runId, profileId, plannedAt);

  if (existing) {
    if (existing.status === 'granted') {
      // Already granted — don't overwrite. Runtime should poll, not re-offer.
      return { offerId: existing.offer_id, status: existing.status };
    }
    // Refresh offered_at for idempotency (re-offer from runtime re-connect).
    // WMM-20261010-03: the re-offer refresh also updates project_name so an
    // old-runtime->new-runtime upgrade fixes up the name on the same row.
    database.prepare(
      'UPDATE cp_schedule_offers SET offered_at = ?, status = ?, project_name = ? WHERE offer_id = ?'
    ).run(now, 'offered', projectNameValue, existing.offer_id);
    return { offerId: existing.offer_id, status: 'offered' };
  }

  database.prepare(
    'INSERT INTO cp_schedule_offers (offer_id, user_id, run_id, profile_id, task_ids_json, planned_at, offered_at, status, project_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(offerId, userId, runId, profileId, taskIdsJson, plannedAt, now, 'offered', projectNameValue);
  return { offerId, status: 'offered' };
}

/**
 * Record a heartbeat from a runtime. Upsert the heartbeat row.
 * @param {import('better-sqlite3').Database} database
 * @param {string} userId
 * @param {'idle'|'waiting'|'running'} state
 * @returns {void}
 */
function recordHeartbeat(database, userId, state) {
  if (state !== 'idle' && state !== 'waiting' && state !== 'running') {
    const err = new Error('Invalid heartbeat state');
    err.code = 'INVALID_HEARTBEAT_STATE';
    throw err;
  }
  const now = new Date().toISOString();
  database.prepare(
    'INSERT INTO cp_runner_heartbeat (user_id, updated_at, state) VALUES (?, ?, ?) ' +
    'ON CONFLICT(user_id) DO UPDATE SET updated_at = excluded.updated_at, state = excluded.state'
  ).run(userId, now, state);
}

/**
 * Check if a user's heartbeat is alive.
 * @param {import('better-sqlite3').Database} database
 * @param {string} userId
 * @returns {boolean}
 */
function isHeartbeatAlive(database, userId) {
  const row = database.prepare(
    'SELECT updated_at FROM cp_runner_heartbeat WHERE user_id = ?'
  ).get(userId);
  if (!row || !row.updated_at) return false;
  const elapsed = (Date.now() - new Date(row.updated_at).getTime()) / 1000;
  return elapsed < HEARTBEAT_ALIVE_THRESHOLD_SECONDS;
}

/**
 * Poll for a grant for a given offer. Returns the grant_id if one has been
 * issued for this offer and is still active, otherwise null.
 * @param {import('better-sqlite3').Database} database
 * @param {string} userId
 * @param {string} offerId
 * @returns {{grantId: string, holdUntil: string} | null}
 */
function pollGrant(database, userId, offerId) {
  const row = database.prepare(
    'SELECT grant_id, hold_until, state, released_at FROM cp_dispatch_grants ' +
    'WHERE offer_id = ? AND user_id = ? AND (released_at IS NULL) ORDER BY issued_at DESC LIMIT 1'
  ).get(offerId, userId);
  if (!row) return null;
  if (row.released_at !== null) return null;
  if (row.state === 'expired' || row.state === 'cancelled' || row.state === 'released') {
    return null;
  }
  // Check if hold has expired
  if (row.hold_until && new Date(row.hold_until).getTime() < Date.now()) {
    // Grant has expired due to hold timeout
    return null;
  }
  return { grantId: row.grant_id, holdUntil: row.hold_until };
}

/**
 * Release a grant (runtime signals completion/cancellation).
 * @param {import('better-sqlite3').Database} database
 * @param {string} userId
 * @param {string} grantId
 * @returns {boolean} true if grant was released
 */
function releaseGrant(database, userId, grantId) {
  const now = new Date().toISOString();
  const result = database.prepare(
    'UPDATE cp_dispatch_grants SET state = ?, released_at = ? WHERE grant_id = ? AND user_id = ? AND released_at IS NULL'
  ).run('released', now, grantId, userId);
  return result.changes > 0;
}

/**
 * Read-only status readers (WMM-20261009-02). No schema change, no dispatch
 * decisions — pure SELECTs for the self/admin status API. Never expose
 * container names, ports, paths or secrets (rows carry none).
 */

/**
 * Active grants of one user with hold windows. profileId comes from the
 * parent offer (join key shared with the runtime occurrence grantId).
 * @returns {Array<{grantId: string, offerId: string, profileId: string, holdUntil: string, issuedAt: string}>}
 */
function getActiveGrantsForUser(database, userId) {
  const rows = database.prepare(
    'SELECT g.grant_id, g.offer_id, g.hold_until, g.issued_at, o.profile_id ' +
    'FROM cp_dispatch_grants g LEFT JOIN cp_schedule_offers o ON o.offer_id = g.offer_id ' +
    "WHERE g.user_id = ? AND g.state = 'active' AND g.released_at IS NULL " +
    'ORDER BY g.issued_at ASC'
  ).all(userId);
  return rows.map((r) => ({
    grantId: r.grant_id,
    offerId: r.offer_id,
    profileId: r.profile_id || null,
    holdUntil: r.hold_until,
    issuedAt: r.issued_at,
  }));
}

/**
 * One runner heartbeat row with liveness. Null when the runtime never beat.
 * @returns {{state: string, updatedAt: string, alive: boolean} | null}
 */
function getHeartbeat(database, userId) {
  const row = database.prepare(
    'SELECT state, updated_at FROM cp_runner_heartbeat WHERE user_id = ?'
  ).get(userId);
  if (!row) return null;
  return { state: row.state, updatedAt: row.updated_at, alive: isHeartbeatAlive(database, userId) };
}

/**
 * Liveness of all runners (admin view). loginDisplay joined for display;
 * userIds never leave the server (keyed map instead).
 * @returns {Array<{login: string, state: string, updatedAt: string, alive: boolean, activeGrants: number}>}
 */
function listRunners(database) {
  const rows = database.prepare(
    'SELECT h.user_id, h.state, h.updated_at, u.login_display, ' +
    '(SELECT COUNT(*) FROM cp_dispatch_grants g ' +
    "WHERE g.user_id = h.user_id AND g.state = 'active' AND g.released_at IS NULL) AS active_grants " +
    'FROM cp_runner_heartbeat h LEFT JOIN cp_users u ON u.user_id = h.user_id ' +
    'ORDER BY h.updated_at DESC'
  ).all();
  return rows.map((r) => ({
    login: r.login_display || '—',
    state: r.state,
    updatedAt: r.updated_at,
    alive: isHeartbeatAlive(database, r.user_id),
    activeGrants: r.active_grants || 0,
  }));
}

/**
 * The core arbiter step: issue grants to offers in FIFO order, respecting:
 * - global limit N (active_grants < N)
 * - per-user limits (manual_limit / scheduled_limit)
 * - load-gate (host not overloaded)
 * - round-robin across users for fairness
 *
 * @param {import('better-sqlite3').Database} database
 * @returns {{grantsIssued: number, paused: boolean, cursorUserId: ?string}}
 */
function arbiterStep(database) {
  const n = getMaxConcurrentRuntimes(database);
  const globalActive = countActiveGlobalGrants(database);
  if (globalActive >= n) {
    return { grantsIssued: 0, paused: false, cursorUserId: null };
  }
  if (!isHostLoadGateOpen()) {
    return { grantsIssued: 0, paused: true, cursorUserId: null };
  }

  // Get round-robin cursor (persisted for fairness after restart)
  const cursorRow = database.prepare(
    'SELECT value FROM cp_system_config WHERE key = ?'
  ).get(ROUND_ROBIN_CURSOR_KEY);
  let cursorUserId = cursorRow ? cursorRow.value : null;

  // Get offers in FIFO order (oldest first), only 'offered' status.
  // WMM-20261010-03: project_name is selected for audit/observability only —
  // grant decisions never read it (the policy gate lives in the offer route).
  const offers = database.prepare(
    "SELECT offer_id, user_id, run_id, profile_id, task_ids_json, planned_at, offered_at, project_name " +
    "FROM cp_schedule_offers WHERE status = 'offered' ORDER BY offered_at ASC"
  ).all();

  if (offers.length === 0) return { grantsIssued: 0, paused: false, cursorUserId: null };

  // Round-robin: start from cursor, then wrap around
  const eligible = offers.slice();
  if (cursorUserId) {
    const cursorIdx = eligible.findIndex(o => o.user_id >= cursorUserId);
    if (cursorIdx > 0) {
      eligible.splice(0, cursorIdx);
    }
  }

  let grantsIssued = 0;
  let lastGrantedUserId = cursorUserId;

  for (const offer of eligible) {
    const globalActiveNow = countActiveGlobalGrants(database);
    if (globalActiveNow >= n) break;
    if (!isHostLoadGateOpen()) break;

    const limits = getUserLimits(database, offer.user_id);
    if (!limits) continue; // user not found (may have been deleted)

    const userActive = countActiveUserGrants(database, offer.user_id);
    // TASK.md: per-user limit applies per type — scheduled_limit for scheduled,
    // manual_limit for manual. We track by offer type. For the v1 slice,
    // all offers go through the scheduled path (scheduled_limit).
    // Manual runs are gated separately by POST /api/v1/runs.
    if (userActive >= limits.scheduledLimit) continue;

    // Issue grant
    const now = new Date().toISOString();
    const holdUntil = new Date(Date.now() + GRANT_HOLD_SECONDS * 1000).toISOString();

    // Generate grant_id
    const grantId = require('crypto').randomUUID();

    database.prepare(
      'INSERT INTO cp_dispatch_grants (grant_id, user_id, offer_id, issued_at, hold_until, state) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(grantId, offer.user_id, offer.offer_id, now, holdUntil, 'active');

    // Mark offer as granted
    database.prepare(
      'UPDATE cp_schedule_offers SET status = ? WHERE offer_id = ?'
    ).run('granted', offer.offer_id);

    grantsIssued++;
    lastGrantedUserId = offer.user_id;

    // Update round-robin cursor to the next user
    const currentUserIdx = offers.findIndex(o => o.user_id === offer.user_id);
    // Find next distinct user after current
    let nextUser = null;
    for (let i = currentUserIdx + 1; i < offers.length; i++) {
      if (offers[i].user_id !== offer.user_id) {
        nextUser = offers[i].user_id;
        break;
      }
    }
    if (nextUser) {
      cursorUserId = nextUser;
    } else {
      // Wrap around to first offer's user
      cursorUserId = offers[0].user_id;
    }
  }

  // Persist cursor
  if (lastGrantedUserId) {
    database.prepare(
      'INSERT INTO cp_system_config (key, value, updated_at) VALUES (?, ?, strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\')) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    ).run(ROUND_ROBIN_CURSOR_KEY, cursorUserId);
  }

  return {
    grantsIssued,
    paused: false,
    cursorUserId,
  };
}

/**
 * Reclaim expired grants: grants whose hold_until has passed and that haven't
 * been released, and grants whose runtime heartbeat is stale (>900s).
 * @param {import('better-sqlite3').Database} database
 * @returns {{expired: number, reclaimed: number}}
 */
function reclaimExpiredGrants(database) {
  const now = new Date().toISOString();
  let expired = 0;
  let reclaimed = 0;

  // Expire grants whose hold_until has passed
  const expiredResult = database.prepare(
    "UPDATE cp_dispatch_grants SET state = 'expired' WHERE state = 'active' AND hold_until < ? AND released_at IS NULL"
  ).run(now);
  expired = expiredResult.changes;

  // Mark corresponding offers as expired (they were granted but the grant expired)
  database.prepare(
    "UPDATE cp_schedule_offers SET status = 'expired' WHERE status = 'granted' AND offer_id IN " +
    "(SELECT offer_id FROM cp_dispatch_grants WHERE state = 'expired')"
  ).run();

  // Reclaim grants where heartbeat is stale (>900s)
  const staleThreshold = new Date(Date.now() - HEARTBEAT_TIMEOUT_SECONDS * 1000).toISOString();
  const staleUsers = database.prepare(
    'SELECT user_id FROM cp_runner_heartbeat WHERE updated_at < ? AND updated_at IS NOT NULL'
  ).all(staleThreshold);

  for (const { user_id } of staleUsers) {
    const result = database.prepare(
      "UPDATE cp_dispatch_grants SET state = 'expired', released_at = ? " +
      "WHERE user_id = ? AND state = 'active' AND released_at IS NULL"
    ).run(now, user_id);
    if (result.changes > 0) {
      reclaimed++;
    }
  }

  // Cancel offers belonging to users whose heartbeat is stale
  for (const { user_id } of staleUsers) {
    database.prepare(
      "UPDATE cp_schedule_offers SET status = 'cancelled' WHERE user_id = ? AND status = 'offered'"
    ).run(user_id);
  }

  return { expired, reclaimed };
}

/**
 * Evaluate the manual-run gate (WMM-20261007-01 §4.1, live model).
 * Manual POST /api/v1/runs is admitted iff, at gate time:
 *   (a) the host load-gate is open,
 *   (b) global pressure (active scheduled grants + live manual runs across
 *       running runtimes) is below max_concurrent_runtimes,
 *   (c) this user's live manual runs are below manual_limit.
 * Live runs (not 900s holds) are counted: terminal runs hold nothing, so
 * sequential runs by one user are never serialized by the gate.
 * @param {{ownActive: number, globalActive: number, manualLimit: number, maxConcurrent: number, loadOpen: boolean}} args
 * @returns {{ok: true}}
 */
function evaluateManualGate({ ownActive, globalActive, manualLimit, maxConcurrent, loadOpen }) {
  if (!loadOpen) {
    const err = new Error('Dispatch paused: host overloaded');
    err.code = 'DISPATCH_PAUSED_OVERLOAD';
    throw err;
  }
  if (globalActive >= maxConcurrent) {
    const err = new Error('No free dispatch slots');
    err.code = 'DISPATCH_BUSY';
    err.details = { used: globalActive, limit: maxConcurrent };
    throw err;
  }
  if (ownActive >= manualLimit) {
    const err = new Error('Manual run quota exceeded');
    err.code = 'MANUAL_QUOTA_EXCEEDED';
    err.details = { used: ownActive, limit: manualLimit };
    throw err;
  }
  return { ok: true };
}

/**
 * Start the arbiter loop. Runs arbiterStep + reclaimExpiredGrants at ARBITER_INTERVAL_MS.
 * @param {import('better-sqlite3').Database} database
 * @param {function} [onStep] optional callback after each step
 * @returns {{stop: function}} a stop handle
 */
function startArbiterLoop(database, onStep) {
  let running = true;
  let timer = null;

  const logger = getLogger();

  async function tick() {
    if (!running) return;
    try {
      const reclaim = reclaimExpiredGrants(database);
      const step = arbiterStep(database);
      if (onStep) onStep(step, reclaim);
    } catch (err) {
      logger.error({ component: 'arbiter', error: err.message, code: err.code }, 'Arbiter step failed');
    }
    if (running) {
      timer = setTimeout(() => {
        // Use setImmediate to prevent stack overflow from deep recursion
        setImmediate(tick);
      }, ARBITER_INTERVAL_MS);
      if (timer.unref) timer.unref();
    }
  }

  // Start immediately, then on interval
  tick();

  return {
    stop() {
      running = false;
      if (timer) clearTimeout(timer);
    },
  };
}

function getLogger() {
  try { return require('../logger').logger; } catch { return console; }
}

module.exports = {
  // Constants
  ARBITER_INTERVAL_MS,
  GRANT_HOLD_SECONDS,
  HEARTBEAT_TIMEOUT_SECONDS,
  HEARTBEAT_ALIVE_THRESHOLD_SECONDS,
  DEFAULT_MAX_CONCURRENT_RUNTIMES,
  MIN_MAX_CONCURRENT_RUNTIMES,
  MAX_MAX_CONCURRENT_RUNTIMES,

  // Host load
  getCpuCount,
  isHostLoadGateOpen,

  // Config
  getMaxConcurrentRuntimes,
  setDispatchConfig,
  getDispatchConfig,

  // User limits
  getUserLimits,
  countActiveUserGrants,
  countActiveGlobalGrants,

  // Offer/grant/heartbeat
  upsertOffer,
  recordHeartbeat,
  isHeartbeatAlive,
  pollGrant,
  releaseGrant,

  // Read-only status (WMM-20261009-02)
  getActiveGrantsForUser,
  getHeartbeat,
  listRunners,

  // Arbiter
  arbiterStep,
  reclaimExpiredGrants,
  startArbiterLoop,
  evaluateManualGate,
};
