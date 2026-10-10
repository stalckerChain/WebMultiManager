'use strict';

/**
 * Internal runtime -> control-plane scheduler endpoints (WMM-20261007-01 §4.1).
 *
 * These endpoints are authenticated by HMAC-derived per-runtime tokens
 * (same scheme as RUNTIME_AUTOMATION_OPS in the gateway). The runtime
 * offers due occurrences, reports heartbeat, polls for grants, and
 * explicitly releases grants on completion.
 *
 * No generic proxy: only fixed JSON operations, validated schemas, no
 * caller-supplied host/path/port/credentials.
 *
 * Routes (mounted under /internal/scheduler):
 *   POST /internal/scheduler/offer     { runId, profileId, taskIds[], plannedAt, projectName? }
 *   POST /internal/scheduler/heartbeat { state: 'idle'|'waiting'|'running' }
 *   GET  /internal/scheduler/poll?offer_id=...  -> { grantId, holdUntil } | 404
 *   POST /internal/scheduler/release  { grantId }
 *
 * WMM-20261010-03: the offer route optionally carries `projectName`. When
 * present, the control-plane applies the operator policy BEFORE upsertOffer
 * (the offer-gate): a disabled/unknown/invalid project is rejected with the
 * same stable codes as the manual path (PROJECT_NOT_FOUND 404,
 * PROJECT_NOT_ENABLED 409, PROJECT_UNAVAILABLE 409), so no offer row, no
 * grant, no hold window is ever created for it. Absent projectName keeps the
 * pre-gate behavior (backward compat during rollout).
 */

const express = require('express');
const { deriveRuntimeApiToken } = require('../runtime-auth');
const { assertValidUserId } = require('./user-ids');
const { buildSnapshot } = require('../automation-snapshot');
const cataloguePolicy = require('./catalogue-policy');
const {
  upsertOffer,
  recordHeartbeat,
  pollGrant,
  releaseGrant,
} = require('./scheduler-arbiter');

const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROFILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OFFER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-9][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GRANT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-9][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_TASK_IDS = 10;
const MAX_BODY_BYTES = 64 * 1024;

// WMM-20261010-03: catalogue roots for the offer-gate. Injected for tests;
// falls back to env-derived roots exactly like the admin catalogue routes.
function catalogueConfig(options) {
  if (options && options.catalogue) {
    return { catalogueRoot: options.catalogue.catalogueRoot, policyPath: options.catalogue.policyPath };
  }
  return {
    catalogueRoot: cataloguePolicy.getCatalogueRoot(process.env),
    policyPath: cataloguePolicy.getPolicyPath(process.env),
  };
}

// WMM-20261010-03 §4.1: offer-gate codes — byte-parity with the manual path.
const OFFER_GATE_CODES = {
  PROJECT_NOT_FOUND: [404, 'Project not found'],
  PROJECT_NOT_ENABLED: [409, 'Project is not enabled'],
  PROJECT_UNAVAILABLE: [409, 'Automation source is unavailable'],
};

function getLogger() {
  try { return require('../logger').logger; } catch { return console; }
}

function db() {
  return require('./db').getControlPlaneDb();
}

/**
 * Verify the per-runtime HMAC bearer token for the given userId.
 * Returns true if the token is valid for the userId, false otherwise.
 */
function verifyRuntimeToken(runtimeAuthKey, userId, authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const token = authHeader.slice('Bearer '.length);
  const expected = deriveRuntimeApiToken(userId, runtimeAuthKey);
  // Use crypto.timingSafeEqual for constant-time comparison.
  const tokenBuf = Buffer.from(token, 'hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  if (tokenBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(tokenBuf, expectedBuf);
}

const crypto = require('crypto');

function requireInternalBody(req, res, next) {
  const cl = req.get('content-length');
  if (cl !== undefined && Number(cl) > MAX_BODY_BYTES) {
    return res.status(413).json({ error: { code: 'REQUEST_TOO_LARGE', message: 'Body too large' } });
  }
  next();
}

/**
 * Create the internal scheduler router.
 * The runtimeAuthKey is injected here so the router is testable without env.
 * @param {{runtimeAuthKey: string, catalogue?: {catalogueRoot: string, policyPath: string}}} options
 *        options.catalogue (WMM-20261010-03) — injected catalogue/policy roots
 *        for the offer-gate; falls back to env-derived roots when absent.
 */
function createInternalSchedulerRouter(options = {}) {
  const router = express.Router();
  const runtimeAuthKey = options.runtimeAuthKey;
  if (!runtimeAuthKey) throw new Error('runtimeAuthKey is required');

  // POST /internal/scheduler/offer
  // Offer body: { userId, runId, profileId, taskIds[], plannedAt, projectName? }
  // The userId identifies which runtime is offering; the HMAC token must match.
  // WMM-20261010-03: projectName (optional) — when present, the CP applies the
  // operator policy BEFORE upsertOffer, so a disabled/unknown/invalid project
  // never gets an offer row, a grant, or a hold window.
  router.post('/offer', requireInternalBody, (req, res) => {
    const logger = getLogger();
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    try {
      const { userId, runId, profileId, taskIds, plannedAt, projectName } = req.body || {};
      if (!assertValidUserId(userId)) {
        return res.status(400).json({ error: { code: 'INVALID_USER_ID', message: 'Invalid userId' } });
      }
      const authHeader = req.get('authorization') || '';
      if (!verifyRuntimeToken(runtimeAuthKey, userId, authHeader)) {
        return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid runtime token' } });
      }
      if (!RUN_ID_RE.test(runId)) return res.status(400).json({ error: { code: 'INVALID_RUN_ID', message: 'runId must be a UUID' } });
      if (!PROFILE_ID_RE.test(profileId)) return res.status(400).json({ error: { code: 'INVALID_PROFILE_ID', message: 'profileId must be a UUID' } });
      if (!Array.isArray(taskIds) || taskIds.length < 1 || taskIds.length > MAX_TASK_IDS) {
        return res.status(400).json({ error: { code: 'INVALID_TASK_IDS', message: 'taskIds must be array 1..10' } });
      }
      if (typeof plannedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(plannedAt)) {
        return res.status(400).json({ error: { code: 'INVALID_PLANNED_AT', message: 'plannedAt must be ISO 8601' } });
      }

      // WMM-20261010-03: offer-gate. Order matters — cheap shape checks first,
      // then the (fs-scan) policy gate, exactly like the create-gate. The
      // snapshot is discarded: validation only, execution stays the tick's
      // concern. projectName absent -> skip the gate entirely (compat).
      if (projectName !== undefined) {
        if (typeof projectName !== 'string' || !cataloguePolicy.isValidProjectId(projectName.trim())) {
          return res.status(400).json({ error: { code: 'INVALID_PROJECT_NAME', message: 'projectName must be a valid project id' } });
        }
        const cfg = catalogueConfig(options);
        try {
          buildSnapshot(projectName.trim(), {
            catalogueRoot: cfg.catalogueRoot,
            policyPath: cfg.policyPath,
            requireEnabled: true,
          });
        } catch (gateErr) {
          const mapped = OFFER_GATE_CODES[gateErr && gateErr.code];
          if (mapped) {
            logger.warn({ component: 'arbiter', userId, projectName, code: gateErr.code }, 'Offer rejected by policy gate');
            return res.status(mapped[0]).json({ error: { code: gateErr.code, message: mapped[1] } });
          }
          // Unknown gate error (e.g. bad catalogue config) — fail closed into
          // the generic 500 path below rather than leaking internals.
          throw gateErr;
        }
      }

      const result = upsertOffer(database, userId, { runId, profileId, taskIds, plannedAt, projectName });
      logger.info({ component: 'arbiter', userId, offerId: result.offerId, status: result.status, projectName: projectName ?? null }, 'Offer received');
      return res.status(201).json({ offerId: result.offerId, status: result.status });
    } catch (err) {
      logger.error({ component: 'arbiter', error: err.message }, 'Offer failed');
      if (err.code === 'INVALID_OFFER') return res.status(400).json({ error: { code: err.code, message: err.message } });
      return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Offer rejected' } });
    }
  });

  // POST /internal/scheduler/heartbeat
  // Body: { userId, state: 'idle'|'waiting'|'running' }
  router.post('/heartbeat', requireInternalBody, (req, res) => {
    const logger = getLogger();
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    try {
      const { userId, state } = req.body || {};
      if (!assertValidUserId(userId)) {
        return res.status(400).json({ error: { code: 'INVALID_USER_ID', message: 'Invalid userId' } });
      }
      const authHeader = req.get('authorization') || '';
      if (!verifyRuntimeToken(runtimeAuthKey, userId, authHeader)) {
        return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid runtime token' } });
      }
      if (state !== 'idle' && state !== 'waiting' && state !== 'running') {
        return res.status(400).json({ error: { code: 'INVALID_STATE', message: 'state must be idle, waiting, or running' } });
      }
      recordHeartbeat(database, userId, state);
      return res.json({ ok: true });
    } catch (err) {
      logger.error({ component: 'arbiter', error: err.message }, 'Heartbeat failed');
      if (err.code === 'INVALID_HEARTBEAT_STATE') return res.status(400).json({ error: { code: err.code, message: err.message } });
      return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Heartbeat rejected' } });
    }
  });

  // GET /internal/scheduler/poll?offer_id=...&userId=...
  // Runtime polls for a grant on a previously offered offer.
  router.get('/poll', (req, res) => {
    const logger = getLogger();
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    try {
      const { userId, offer_id } = req.query || {};
      if (!assertValidUserId(userId)) {
        return res.status(400).json({ error: { code: 'INVALID_USER_ID', message: 'Invalid userId' } });
      }
      const authHeader = req.get('authorization') || '';
      if (!verifyRuntimeToken(runtimeAuthKey, userId, authHeader)) {
        return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid runtime token' } });
      }
      if (!offer_id || !OFFER_ID_RE.test(offer_id)) {
        return res.status(400).json({ error: { code: 'INVALID_OFFER_ID', message: 'offer_id must be a UUID' } });
      }
      // Verify the offer belongs to this user
      const offer = database.prepare(
        'SELECT user_id, offer_id FROM cp_schedule_offers WHERE offer_id = ?'
      ).get(offer_id);
      if (!offer || offer.user_id !== userId) {
        return res.status(404).json({ error: { code: 'OFFER_NOT_FOUND', message: 'No grant available for this offer' } });
      }
      const grant = pollGrant(database, userId, offer_id);
      if (!grant) {
        return res.status(404).json({ error: { code: 'NO_GRANT', message: 'No grant available for this offer yet' } });
      }
      logger.info({ component: 'arbiter', userId, offerId: offer_id, grantId: grant.grantId }, 'Grant polled');
      return res.json({ grantId: grant.grantId, holdUntil: grant.holdUntil });
    } catch (err) {
      logger.error({ component: 'arbiter', error: err.message }, 'Poll failed');
      return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Poll failed' } });
    }
  });

  // POST /internal/scheduler/release
  // Body: { userId, grantId }
  // Runtime explicitly releases a grant after completing work.
  router.post('/release', requireInternalBody, (req, res) => {
    const logger = getLogger();
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    try {
      const { userId, grantId } = req.body || {};
      if (!assertValidUserId(userId)) {
        return res.status(400).json({ error: { code: 'INVALID_USER_ID', message: 'Invalid userId' } });
      }
      const authHeader = req.get('authorization') || '';
      if (!verifyRuntimeToken(runtimeAuthKey, userId, authHeader)) {
        return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid runtime token' } });
      }
      if (!grantId || !GRANT_ID_RE.test(grantId)) {
        return res.status(400).json({ error: { code: 'INVALID_GRANT_ID', message: 'grantId must be a UUID' } });
      }
      const ok = releaseGrant(database, userId, grantId);
      if (!ok) {
        return res.status(404).json({ error: { code: 'GRANT_NOT_FOUND', message: 'Grant not found or already released' } });
      }
      logger.info({ component: 'arbiter', userId, grantId }, 'Grant released by runtime');
      return res.json({ ok: true });
    } catch (err) {
      logger.error({ component: 'arbiter', error: err.message }, 'Release failed');
      return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Release failed' } });
    }
  });

  return router;
}

module.exports = {
  createInternalSchedulerRouter,
  assertValidUserId,
  RUN_ID_RE,
  PROFILE_ID_RE,
  OFFER_ID_RE,
  GRANT_ID_RE,
  MAX_TASK_IDS,
};
