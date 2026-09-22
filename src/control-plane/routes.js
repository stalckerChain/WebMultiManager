'use strict';

/**
 * Control-plane public API (WMM-20260921-01 §4.1 item 4 + §4.3 item 4).
 *
 * ONLY these public endpoints exist in this slice:
 *   POST /api/v1/auth/login { login, password }
 *   POST /api/v1/auth/logout
 *   GET  /api/v1/auth/me
 *   POST /api/v1/runtime/ensure
 *   GET  /api/v1/runtime
 *   POST /api/v1/runtime/stop
 *   GET  /api/v1/runtime/health (restricted gateway, WMM-20260922-01)
 * Plus a narrow operator endpoint (admin session, same deployment boundary):
 *   POST /api/v1/operator/users { action: 'create'|'disable', ... }
 *
 * - No request field/query/header selects userId, image or Docker options.
 *   ensure/status/stop derive userId exclusively from the verified session.
 * - Public runtime responses carry only stable state
 *   (absent|starting|running|stopping|failed). Never container IDs,
 *   hostnames, ports, labels, mounts, internal errors or provisioner output.
 * - Audit: login success/failure, logout, user disable, runtime ensure/stop
 *   and provisioner failure with userId/correlationId only.
 */

const express = require('express');
const { verifyPassword } = require('./password');
const { normalizeLogin } = require('./users');
const { createSession, revokeSession, sessionCookieHeader, clearSessionCookieHeader } = require('./sessions');
const { requireSession, requireCsrf, loginLimiter } = require('./web-auth');
const { serializeUser, getEntry, publicState, setState, ensureRow } = require('./registry');
const { callProvisioner, provisionerConfigFromEnv, correlationId } = require('./provisioner-client');
const { fetchRuntimeHealth } = require('./runtime-gateway');

function getLogger() {
  try { return require('../logger').logger; } catch { return console; }
}

function audit(event, { userId = null, correlation = null, result = null } = {}) {
  try {
    getLogger().info({ component: 'control-plane', audit: event, userId, correlationId: correlation, result });
  } catch { /* ignore */ }
}

function db() {
  return require('./db').getControlPlaneDb();
}

function mapProvisionerError(err) {
  if (err.code === 'PROVISIONER_UNAVAILABLE') return { status: 503, code: 'PROVISIONER_UNAVAILABLE' };
  if (err.code === 'INVALID_USER_ID') return { status: 400, code: 'INVALID_USER_ID' };
  if (err.code === 'RUNTIME_NOT_FOUND') return { status: 404, code: 'RUNTIME_NOT_FOUND' };
  if (err.code === 'RUNTIME_CONFLICT') return { status: 409, code: 'RUNTIME_CONFLICT' };
  return { status: 502, code: 'PROVISIONING_FAILED' };
}

function createControlPlaneRouter(options = {}) {
  const router = express.Router();
  const provisionerConfig = options.provisioner || provisionerConfigFromEnv();
  const provisionerCall = options.provisionerCall || ((method, params) => callProvisioner({
    socketPath: provisionerConfig.socketPath,
    authToken: provisionerConfig.authToken,
    method,
    params,
    timeoutMs: provisionerConfig.timeoutMs,
  }));
  const runtimeAuthKey = options.runtimeAuthKey !== undefined
    ? options.runtimeAuthKey
    : (process.env.WEBMM_RUNTIME_AUTH_KEY || null);
  const gatewayFetch = options.gatewayFetch || fetchRuntimeHealth;

  // --- Auth ---------------------------------------------------------------
  router.post('/auth/login', loginLimiter, async (req, res) => {
    const correlation = correlationId();
    const { login, password } = req.body || {};
    if (typeof login !== 'string' || typeof password !== 'string') {
      audit('login_failure', { correlation, result: 'bad_request' });
      return res.status(400).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Login and password are required' } });
    }
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    const row = database.prepare('SELECT * FROM cp_users WHERE login_norm = ?').get(normalizeLogin(login));
    if (!row || !verifyPassword(password, row.password_hash)) {
      audit('login_failure', { correlation, result: 'invalid_credentials' });
      return res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Invalid login or password' } });
    }
    if (row.disabled_at) {
      audit('login_failure', { userId: row.user_id, correlation, result: 'disabled' });
      return res.status(403).json({ error: { code: 'USER_DISABLED', message: 'User is disabled' } });
    }
    const session = createSession(database, { userId: row.user_id });
    audit('login_success', { userId: row.user_id, correlation, result: 'ok' });
    res.setHeader('Set-Cookie', sessionCookieHeader(session.rawId));
    return res.json({
      user: { userId: row.user_id, login: row.login_display, role: row.role },
      csrfToken: session.csrfToken,
    });
  });

  router.post('/auth/logout', requireSession, requireCsrf, (req, res) => {
    try { revokeSession(db(), req.cpSessionId); } catch { /* ignore */ }
    audit('logout', { userId: req.cpUser.user_id, result: 'ok' });
    res.setHeader('Set-Cookie', clearSessionCookieHeader());
    return res.json({ ok: true });
  });

  router.get('/auth/me', requireSession, (req, res) => {
    const u = req.cpUser;
    return res.json({ user: { userId: u.user_id, login: u.login_display, role: u.role } });
  });

  // --- My runtime ----------------------------------------------------------
  router.get('/runtime', requireSession, async (req, res) => {
    const userId = req.cpUser.user_id;
    const correlation = correlationId();
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    try {
      const result = await provisionerCall('getRuntimeStatus', { userId });
      const entry = ensureRow(database, userId);
      const mapped = result.state;
      if (['absent', 'starting', 'running', 'stopping', 'failed'].includes(mapped) && entry.state !== mapped) {
        try { setState(database, userId, mapped); } catch { /* ignore */ }
      }
      return res.json({ state: mapped });
    } catch (err) {
      if (err.code === 'PROVISIONER_UNAVAILABLE') {
        const entry = getEntry(database, userId);
        audit('provisioner_failure', { userId, correlation, result: 'getRuntimeStatus' });
        return res.json({ state: publicState(entry) });
      }
      const mapped = mapProvisionerError(err);
      audit('provisioner_failure', { userId, correlation, result: 'getRuntimeStatus' });
      return res.status(mapped.status).json({ error: { code: mapped.code, message: 'Runtime status is unavailable' } });
    }
  });

  router.post('/runtime/ensure', requireSession, requireCsrf, async (req, res) => {
    const userId = req.cpUser.user_id;
    const correlation = correlationId();
    // Disabled users lose new runtime access (sessions are revoked on
    // disable, but double-check the row for races).
    if (req.cpUser.disabled_at) {
      return res.status(403).json({ error: { code: 'USER_DISABLED', message: 'User is disabled' } });
    }
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    try {
      const outcome = await serializeUser(userId, async () => {
        setState(database, userId, 'starting', { bumpGeneration: true });
        try {
          const result = await provisionerCall('ensureRuntime', { userId });
          setState(database, userId, result.state === 'running' ? 'running' : 'starting');
          return result.state;
        } catch (err) {
          try { setState(database, userId, 'failed', { errorCode: err.code || 'PROVISIONING_FAILED' }); } catch { /* ignore */ }
          throw err;
        }
      });
      audit('runtime_ensure', { userId, correlation, result: outcome });
      return res.json({ state: ['running', 'starting', 'stopping', 'failed', 'absent'].includes(outcome) ? outcome : 'starting' });
    } catch (err) {
      const mapped = mapProvisionerError(err);
      audit('provisioner_failure', { userId, correlation, result: 'ensureRuntime' });
      return res.status(mapped.status).json({ error: { code: mapped.code, message: 'Runtime provisioning failed' } });
    }
  });

  router.post('/runtime/stop', requireSession, requireCsrf, async (req, res) => {
    const userId = req.cpUser.user_id;
    const correlation = correlationId();
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    try {
      const outcome = await serializeUser(userId, async () => {
        setState(database, userId, 'stopping');
        try {
          const result = await provisionerCall('stopRuntime', { userId });
          setState(database, userId, result.state === 'absent' ? 'absent' : 'stopping');
          return result.state;
        } catch (err) {
          try { setState(database, userId, 'failed', { errorCode: err.code || 'PROVISIONING_FAILED' }); } catch { /* ignore */ }
          throw err;
        }
      });
      audit('runtime_stop', { userId, correlation, result: outcome });
      return res.json({ state: ['running', 'starting', 'stopping', 'failed', 'absent'].includes(outcome) ? outcome : 'stopping' });
    } catch (err) {
      const mapped = mapProvisionerError(err);
      audit('provisioner_failure', { userId, correlation, result: 'stopRuntime' });
      return res.status(mapped.status).json({ error: { code: mapped.code, message: 'Runtime stop failed' } });
    }
  });

  // --- Restricted runtime gateway (WMM-20260922-01 §4.3 + P1 alias fix) ----
  // ONLY routed operation: GET /api/v1/runtime/health. Session-derived user
  // only; no userId/path/host/port input is accepted or forwarded. Per-user
  // upstream: GET http://runtime-<suffix>:3000/health (5s, 16 KiB), where
  // <suffix> derives server-side from the session userId (unique per user;
  // the shared alias `runtime` is DNS-ambiguous on the multi-homed
  // singleton). Success DTO is exactly { status: 'ok' }; no endpoint/IP/
  // port/ID/label/credential is returned.
  router.get('/runtime/health', requireSession, async (req, res) => {
    const userId = req.cpUser.user_id;
    const correlation = correlationId();
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    const entry = getEntry(database, userId);
    if (!entry || entry.state !== 'running') {
      return res.status(409).json({ error: { code: 'RUNTIME_NOT_READY', message: 'Runtime is not running' } });
    }
    let bearer = null;
    let host = null;
    try {
      const { deriveRuntimeApiToken } = require('../runtime-auth');
      const { runtimeAliasForUser } = require('./user-ids');
      bearer = deriveRuntimeApiToken(userId, runtimeAuthKey);
      host = runtimeAliasForUser(userId);
    } catch {
      audit('provisioner_failure', { userId, correlation, result: 'runtime-health-no-key' });
      return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
    }
    try {
      await gatewayFetch({ bearerToken: bearer, host });
      audit('runtime_health', { userId, correlation, result: 'ok' });
      return res.json({ status: 'ok' });
    } catch {
      audit('provisioner_failure', { userId, correlation, result: 'runtime-health' });
      return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
    }
  });

  // --- Narrow operator endpoint (admin only, same deployment boundary) ------
  router.post('/operator/users', requireSession, requireCsrf, (req, res) => {
    if (req.cpUser.role !== 'admin') {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Administrator access required' } });
    }
    const { action, login, password, role } = req.body || {};
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    try {
      const users = require('./users');
      if (action === 'create') {
        const created = users.createUser(database, { login, password, role: role || 'user' });
        return res.status(201).json({ user: created });
      }
      if (action === 'disable') {
        const disabled = users.disableUser(database, { login });
        return res.json({ user: disabled });
      }
      return res.status(400).json({ error: { code: 'INVALID_ACTION', message: "Action must be 'create' or 'disable'" } });
    } catch (err) {
      if (err.code === 'LOGIN_CONFLICT') return res.status(409).json({ error: { code: 'LOGIN_CONFLICT', message: 'Login already exists' } });
      if (err.code === 'USER_NOT_FOUND') return res.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } });
      if (err.code === 'INVALID_LOGIN' || err.code === 'UNSAFE_PASSWORD' || err.code === 'INVALID_ROLE') {
        return res.status(400).json({ error: { code: err.code, message: err.message } });
      }
      return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Operator action failed' } });
    }
  });

  return router;
}

module.exports = { createControlPlaneRouter };
