'use strict';

/**
 * Control-plane public API (WMM-20260921-01 §4.1 item 4 + §4.3 item 4).
 *
 * ONLY these public endpoints exist in this slice:
 *   POST /api/v1/auth/login { login, password }
 *   POST /api/v1/auth/logout
 *   GET  /api/v1/auth/me  (also rotates + returns the session CSRF token)
 *   POST /api/v1/runtime/ensure
 *   GET  /api/v1/runtime
 *   POST /api/v1/runtime/stop
 *   GET  /api/v1/runtime/health (restricted gateway, WMM-20260922-01)
 *   Profile slice (WMM-20260922-02, session-owner runtime only):
 *   GET    /api/v1/profiles
 *   GET    /api/v1/profiles/:profileId
 *   POST   /api/v1/profiles
 *   POST   /api/v1/profiles/batch
 *   PUT    /api/v1/profiles/:profileId
 *   POST   /api/v1/profiles/:profileId/regenerate
 *   POST   /api/v1/profiles/:profileId/assign-email
 *   DELETE /api/v1/profiles/:profileId
 *   User proxy catalogue (WMM-20260926-02, session-owner runtime only):
 *   GET    /api/v1/proxies
 *   GET    /api/v1/proxies/:proxyId
 *   POST   /api/v1/proxies
 *   PUT    /api/v1/proxies/:proxyId
 *   DELETE /api/v1/proxies/:proxyId
 *   POST   /api/v1/proxies/:proxyId/check   (WMM-20261207-03)
 *   POST   /api/v1/proxies/import           (WMM-20261207-03)
 *   Proxy distribution (WMM-20261013-02, session-owner runtime only):
 *   POST /api/v1/proxies/distribute/preview
 *   GET  /api/v1/proxies/distribute/preview/active
 *   GET  /api/v1/proxies/distribute/preview/:operationId
 *   POST /api/v1/proxies/distribute/preview/:operationId/stop
 *   POST /api/v1/proxies/distribute
 *   GET    /api/v1/extensions
 *   Browser lifecycle slice (WMM-20260922-03, session-owner runtime only):
 *   POST   /api/v1/profiles/:profileId/browser/start
 *   POST   /api/v1/profiles/:profileId/browser/stop
 *   GET    /api/v1/profiles/:profileId/browser/status
 *   Profile cookie queue (WMM-20260928-02, session-owner runtime only):
 *   GET    /api/v1/profiles/:profileId/cookies
 *   POST   /api/v1/profiles/:profileId/cookies/import
 *   GET    /api/v1/profiles/:profileId/cookies/export/json
 *   GET    /api/v1/profiles/:profileId/cookies/export/netscape
 *   DELETE /api/v1/profiles/:profileId/cookies
 * Plus catalogue policy slice (WMM-20260929-01, control-plane local only):
 *   GET  /api/v1/projects (admin or user, session)
 *   GET  /api/v1/operator/projects (admin session)
 *   PUT  /api/v1/operator/projects/enabled { projectIds } (admin session + CSRF, If-Match optional)
 * Plus a narrow operator endpoint (admin session, same deployment boundary):
 *   GET  /api/v1/operator/users (admin session, pagination)
 *   POST /api/v1/operator/users { action: 'create'|'disable'|'enable', ... }
 *   PATCH /api/v1/operator/users/:userId { loginDisplay?, password?, maxProfiles? }
 *   PATCH /api/v1/auth/me { loginDisplay?, password? } (self-service)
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
const {
  fetchRuntimeHealth,
  requestRuntime,
  requestBrowserRuntime,
  requestCookieRuntime,
  requestAutomationRuntime,
  RUNTIME_PROFILE_MAX_BODY_BYTES,
  RUNTIME_PROFILE_BATCH_MAX_BODY_BYTES,
  RUNTIME_BROWSER_MAX_BODY_BYTES,
  RUNTIME_BROWSER_START_TIMEOUT_MS,
  RUNTIME_BROWSER_STOP_TIMEOUT_MS,
  RUNTIME_COOKIE_MAX_BODY_BYTES,
  DISTRIBUTE_OP_MAX_BODY_BYTES,
  DISTRIBUTE_OP_APPLY_TIMEOUT_MS,
  RUNTIME_PROXY_CHECK_TIMEOUT_MS,
  RUNTIME_PROXY_IMPORT_TIMEOUT_MS,
  RUNTIME_PROXY_IMPORT_MAX_BODY_BYTES,
  requestBackupRuntime,
  requestSystemStats,
  RUNTIME_SYSTEM_TIMEOUT_MS,
  // WMM-20261216-02: log-retention slice (TS §23.4).
  requestRetentionRuntime,
  RUNTIME_RETENTION_RUN_TIMEOUT_MS,
} = require('./runtime-gateway');
const profileSerializers = require('./profile-serializers');
const profileValidation = require('./profile-validation');
const proxyValidation = require('./proxy-validation');
const proxySerializers = require('./proxy-serializers');
const cookieValidation = require('./cookie-validation');
const cookieSerializers = require('./cookie-serializers');
const browserSerializers = require('./browser-serializers');
const streamTickets = require('./stream-tickets');
const cataloguePolicy = require('./catalogue-policy');
const backupValidation = require('./backup-serializers');
// WMM-20261216-01: system status (TS §23.3) — serializers + shared
// process/disk collectors + CP KV helpers.
const systemSerializers = require('./system-serializers');
const { collectProcessSnapshot, collectDiskSnapshots } = require('../core/system-metrics');
const { getCpConfigInt } = require('./db');
const { buildSnapshot } = require('../automation-snapshot');

// WMM-20260930-04: server-owned caps for multi-profile runs. Must match the
// runtime executor (single source of truth lives in the runtime; these are
// pre-validation bounds only — the runtime clamps again before admission).
const MAX_TASKS_PER_RUN = 10;
const DEFAULT_MAX_PARALLEL = 2;
const MAX_PARALLEL_LIMIT = 10;

// WMM-20261215-01: «Check selected» — CP fan-out на существующий checkProxy.
// Пул параллелизма и дедлайн ответа фиксированы на стороне CP (runtime-настройка
// proxy_check_parallel сюда не читается — CP не ходит в БД runtime). Дедлайн
// ограничивает длину синхронного ответа: недопроверенные ids возвращаются
// флагом truncated, а не ошибкой (FR2/FR3). Byte-limit — под bound ≤1000 ids.
// Parallel и budget инжектируются опцией роутера (паттерн options.runtimeRequest):
// тесты доказывают пул и truncated без реальных 120с.
const CHECK_SELECTED_PARALLEL = 5;
const CHECK_SELECTED_BUDGET_MS = 120000;
const CHECK_SELECTED_MAX_BODY_BYTES = 64 * 1024;

function getLogger() {
  try { return require('../logger').logger; } catch { return console; }
}

function audit(event, { userId = null, correlation = null, result = null, gateway = null } = {}) {
  try {
    getLogger().info({ component: 'control-plane', audit: event, userId, correlationId: correlation, result, ...(gateway ? { gateway } : {}) });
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
  // WMM-20261215-01: injectable bulk-check pool size and response deadline
  // (tests prove parallelism and truncated without real 120s waits).
  const checkSelectedParallel = options.checkSelectedParallel !== undefined
    ? options.checkSelectedParallel
    : CHECK_SELECTED_PARALLEL;
  const checkSelectedBudgetMs = options.checkSelectedBudgetMs !== undefined
    ? options.checkSelectedBudgetMs
    : CHECK_SELECTED_BUDGET_MS;
  // DEV ONLY: without a Docker daemon the user runtime runs as a host process
  // and the gateway dials it over loopback instead of `runtime-<suffix>:3000`.
  // Enabled exclusively by WEBMM_DEV_RUNTIME_URL; production never sets it, so
  // the fixed-target container path stays the default.
  const devLoopback = require('./webmm-dev-host-runtime');
  const loopbackTarget = devLoopback.resolveLoopbackTarget(process.env);
  // Injectable typed runtime transport for the profile slice (tests stub
  // this; production uses the fixed-target gateway client above).
  // With WEBMM_DEV_RUNTIME_URL set, every gateway client below dials the
  // host-run runtime instead of the container DNS alias. Partial application:
  // the per-op allowlist still runs first and only the transport is replaced.
  const withLoopback = (fn) => (loopbackTarget ? (call) => fn({ ...call, requestFn: devLoopback.createLoopbackRequestFn(loopbackTarget) }) : fn);
  const gatewayFetch = withLoopback(options.gatewayFetch || fetchRuntimeHealth);
  const profileRequest = options.runtimeRequest || withLoopback(requestRuntime);
  // Injectable typed runtime transport for the browser lifecycle slice.
  const browserRequest = options.browserRequest || withLoopback(requestBrowserRuntime);
  // Injectable typed runtime transport for the cookie slice.
  const cookieRequest = options.cookieRequest || withLoopback(requestCookieRuntime);
  // Injectable typed runtime transport for the backup export slice.
  const backupRequest = options.backupRequest || withLoopback(requestBackupRuntime);
  const automationRequest = options.automationRequest || withLoopback(requestAutomationRuntime);
  // WMM-20261216-01: typed runtime transport for the system-stats slice.
  const systemStatsRequest = options.systemStatsRequest || withLoopback(requestSystemStats);
  const systemStatsTimeoutMs = options.systemStatsTimeoutMs !== undefined
    ? options.systemStatsTimeoutMs
    : RUNTIME_SYSTEM_TIMEOUT_MS;
  // WMM-20261216-02: typed runtime transport for the log-retention slice.
  const retentionRequest = options.retentionRequest || withLoopback(requestRetentionRuntime);
  const streamRegistry = options.streamRegistry || null;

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
    // Dev loop runs over plain HTTP (http://127.0.0.1:5173 / LAN IP); a
    // Secure cookie would be dropped by the browser and login would never
    // stick. Production stays Secure (fail-closed).
    const cookieSecure = process.env.WEBMM_CP_DEV_MODE !== 'true';
    res.setHeader('Set-Cookie', sessionCookieHeader(session.rawId, { secure: cookieSecure }));
    return res.json({
      user: { userId: row.user_id, login: row.login_display, role: row.role, maxProfiles: row.max_profiles === null || row.max_profiles === undefined ? null : row.max_profiles, manualLimit: row.manual_limit !== undefined ? row.manual_limit : 1, scheduledLimit: row.scheduled_limit !== undefined ? row.scheduled_limit : 1 },
      csrfToken: session.csrfToken,
    });
  });

  router.post('/auth/logout', requireSession, requireCsrf, (req, res) => {
    try {
      const database = db();
      revokeSession(database, req.cpSessionId);
      const sessionHash = streamTickets.sha256Hex(req.cpSessionId);
      streamTickets.revokeSessionTickets(database, sessionHash);
      if (streamRegistry && typeof streamRegistry.closeSession === 'function') {
        streamRegistry.closeSession(sessionHash);
      }
    } catch { /* ignore */ }
    audit('logout', { userId: req.cpUser.user_id, result: 'ok' });
    const logoutCookieSecure = process.env.WEBMM_CP_DEV_MODE !== 'true';
    res.setHeader('Set-Cookie', clearSessionCookieHeader({ secure: logoutCookieSecure }));
    return res.json({ ok: true });
  });

  // Successful restore also (re)issues the session CSRF token (WMM-20260922-02
  // P1): only the hash is stored server-side, so a page reload cannot
  // recover the login-time token. Rotation is fail-closed: no token means
  // the session is gone and the client stays logged out.
  router.get('/auth/me', requireSession, (req, res) => {
    const u = req.cpUser;
    let database;
    try {
      database = db();
    } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    const { rotateCsrf } = require('./sessions');
    const csrfToken = rotateCsrf(database, req.cpSessionId);
    if (!csrfToken) {
      return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or expired session' } });
    }
    return res.json({ user: { userId: u.user_id, login: u.login_display, role: u.role, maxProfiles: u.max_profiles === null || u.max_profiles === undefined ? null : u.max_profiles, manualLimit: u.manual_limit !== undefined ? u.manual_limit : 1, scheduledLimit: u.scheduled_limit !== undefined ? u.scheduled_limit : 1 }, csrfToken });
  });

  // Self-service profile (WMM-20261006-01): user edits own display name and/or
  // password. Password change revokes every other session of the same user.
  router.patch('/auth/me', requireSession, requireCsrf, (req, res) => {
    const correlation = correlationId();
    const userId = req.cpUser.user_id;
    const { loginDisplay, password } = req.body || {};
    if (loginDisplay === undefined && password === undefined) {
      return res.status(400).json({ error: { code: 'INVALID_USER_INPUT', message: 'Nothing to update' } });
    }
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    try {
      const users = require('./users');
      let updated = require('./users').getUserById(database, userId);
      if (!updated) return res.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } });
      if (loginDisplay !== undefined) updated = users.setDisplayName(database, { userId, loginDisplay });
      if (password !== undefined) {
        updated = users.setPassword(database, { userId, password });
        const { revokeOtherUserSessions } = require('./sessions');
        revokeOtherUserSessions(database, userId, req.cpSessionId);
      }
      audit('self_update', { userId, correlation, result: 'ok' });
      return res.json({ user: updated });
    } catch (err) {
      if (err.code === 'INVALID_DISPLAY_NAME' || err.code === 'UNSAFE_PASSWORD') {
        return res.status(400).json({ error: { code: err.code, message: err.message } });
      }
      return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Update failed' } });
    }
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

  // --- Authenticated profile slice (WMM-20260922-02 §5) ----------------------
  // Finite literal operation allowlist over the session owner's runtime.
  // userId, Bearer and runtime-<suffix> derive server-side only from the
  // verified session; no query/param/header/body field selects a user,
  // container, network, hostname, port, URL, method or upstream path.
  function profileTarget(userId) {
    const { deriveRuntimeApiToken } = require('../runtime-auth');
    const { runtimeAliasForUser } = require('./user-ids');
    return {
      bearerToken: deriveRuntimeApiToken(userId, runtimeAuthKey),
      host: runtimeAliasForUser(userId),
    };
  }

  function requireRunningRegistry(database, userId) {
    const entry = getEntry(database, userId);
    if (!entry || entry.state !== 'running') return null;
    return entry;
  }

  // WMM-20261013-03 (MM P-3): closed allowlist for the upstream email-conflict
  // details. Only non-empty strings for email and owner.id/owner.name survive;
  // anything else (arrays, objects, numbers, blank strings) is dropped. When
  // nothing survives, the details field is omitted entirely — never faked.
  function emailConflictDetails(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const keep = (v) => (typeof v === 'string' && v.trim() !== '' ? v : null);
    const out = {};
    const email = keep(raw.email);
    if (email) out.email = email;
    const owner = raw.owner;
    if (owner && typeof owner === 'object' && !Array.isArray(owner)) {
      const o = {};
      const id = keep(owner.id);
      if (id) o.id = id;
      const name = keep(owner.name);
      if (name) o.name = name;
      if (Object.keys(o).length > 0) out.owner = o;
    }
    return Object.keys(out).length > 0 ? out : null;
  }

  function sendProfileError(res, err, { userId, correlation, action }) {
    if (err && err.code === 'INVALID_PROFILE_INPUT') {
      audit(action, { userId, correlation, result: 'invalid_input' });
      return res.status(400).json({ error: { code: 'INVALID_PROFILE_INPUT', message: 'Invalid profile input' } });
    }
    if (err && err.code === 'PROFILE_REFERENCE_NOT_FOUND') {
      audit(action, { userId, correlation, result: 'reference_not_found' });
      return res.status(404).json({ error: { code: 'PROFILE_REFERENCE_NOT_FOUND', message: 'Referenced proxy or extension does not exist in this runtime' } });
    }
    if (err && err.code === 'RUNTIME_UPSTREAM') {
      const st = err.upstreamStatus;
      const upstream = err.upstreamBody && typeof err.upstreamBody === 'object' ? err.upstreamBody : {};
      const upstreamCode = upstream.code || (upstream.error && upstream.error.code) || null;
      const gateway = { operation: 'profile', upstreamStatus: Number.isInteger(st) ? st : null, errorClass: 'RUNTIME_UPSTREAM' };
      if (st === 404) {
        audit(action, { userId, correlation, result: 'not_found', gateway });
        return res.status(404).json({ error: { code: 'PROFILE_NOT_FOUND', message: 'Profile not found' } });
      }
      // WMM-20261013-03 (MM P-3): email assigned to another profile keeps its
      // specific code and allowlisted details through the gateway so the GUI
      // can name the owner. Any other 409 stays generic PROFILE_CONFLICT.
      if (st === 409 && upstreamCode === 'EMAIL_ALREADY_ASSIGNED') {
        const details = emailConflictDetails(upstream.details || (upstream.error && upstream.error.details));
        const payload = {
          error: {
            code: 'EMAIL_ALREADY_ASSIGNED',
            message: 'Email is already assigned to another profile',
          },
        };
        if (details) payload.error.details = details;
        audit(action, { userId, correlation, result: 'email_conflict', gateway });
        return res.status(409).json(payload);
      }
      if (st === 409) {
        audit(action, { userId, correlation, result: 'conflict', gateway });
        return res.status(409).json({ error: { code: 'PROFILE_CONFLICT', message: 'Profile operation conflict' } });
      }
      if (st === 400) {
        audit(action, { userId, correlation, result: 'invalid_input', gateway });
        return res.status(400).json({ error: { code: 'INVALID_PROFILE_INPUT', message: 'Invalid profile input' } });
      }
      audit(action, { userId, correlation, result: 'unavailable', gateway });
      return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
    }
    audit(action, { userId, correlation, result: 'unavailable' });
    return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
  }

  function checkBodyLimit(body, isBatch) {
    const limit = isBatch ? RUNTIME_PROFILE_BATCH_MAX_BODY_BYTES : RUNTIME_PROFILE_MAX_BODY_BYTES;
    return profileValidation.bodyByteSize(body) <= limit;
  }

  // WMM-20261006-01: profile quota preflight. Counts profiles in the caller's
  // own runtime and fails closed (503) when the runtime is unreachable, so a
  // blind create can never bypass the limit. Admin with NULL quota is unlimited.
  async function checkProfileQuota({ database, userId, target, additional = 1 }) {
    const row = database.prepare('SELECT user_id, role, max_profiles FROM cp_users WHERE user_id = ?').get(userId);
    if (!row) {
      const err = new Error('User not found');
      err.code = 'USER_NOT_FOUND';
      throw err;
    }
    if (row.max_profiles === null || row.max_profiles === undefined) return { used: null, limit: null };
    const upstream = await profileRequest({ bearerToken: target.bearerToken, host: target.host, op: 'listProfiles' });
    const list = profileSerializers.serializeProfileList(upstream.body);
    if (!list) {
      const err = new Error('Runtime service is unavailable');
      err.code = 'RUNTIME_UNAVAILABLE';
      throw err;
    }
    const used = list.length;
    const limit = row.max_profiles;
    if (used + additional > limit) {
      const err = new Error('Profile quota exceeded');
      err.code = 'PROFILE_QUOTA_EXCEEDED';
      err.used = used;
      err.limit = limit;
      throw err;
    }
    return { used, limit };
  }

  function sendQuotaExceeded(res, err, { userId, correlation, action }) {
    audit(action, { userId, correlation, result: 'quota_exceeded' });
    return res.status(409).json({ error: { code: 'PROFILE_QUOTA_EXCEEDED', message: 'Profile limit reached', details: { used: err.used, limit: err.limit } } });
  }

  async function ensureReferences(target, data, items) {
    // Resolve proxy/extension assignments only inside the current runtime.
    // Unknown references are a stable safe 404, never a cross-user lookup.
    const proxyIds = new Set();
    const extIds = new Set();
    const collect = (d) => {
      if (!d || typeof d !== 'object') return;
      if (d.proxy_id !== undefined && d.proxy_id !== null) proxyIds.add(d.proxy_id);
      if (Array.isArray(d.extensions)) {
        for (const id of d.extensions) extIds.add(id);
      }
    };
    if (data) collect(data);
    if (Array.isArray(items)) {
      for (const item of items) collect(item);
    }
    if (proxyIds.size > 0) {
      const res = await profileRequest({ bearerToken: target.bearerToken, host: target.host, op: 'listProxies' });
      const list = profileSerializers.serializeProxyList(res.body);
      if (!list) {
        const err = new Error('malformed upstream');
        err.code = 'RUNTIME_UNAVAILABLE';
        throw err;
      }
      const known = new Set(list.map((p) => p.id));
      for (const id of proxyIds) {
        if (!known.has(id)) {
          const err = new Error('unknown proxy reference');
          err.code = 'PROFILE_REFERENCE_NOT_FOUND';
          throw err;
        }
      }
    }
    if (extIds.size > 0) {
      const res = await profileRequest({ bearerToken: target.bearerToken, host: target.host, op: 'listExtensions' });
      const list = profileSerializers.serializeExtensionList(res.body);
      if (!list) {
        const err = new Error('malformed upstream');
        err.code = 'RUNTIME_UNAVAILABLE';
        throw err;
      }
      const known = new Set(list.map((e) => e.id));
      for (const id of extIds) {
        if (!known.has(id)) {
          const err = new Error('unknown extension reference');
          err.code = 'PROFILE_REFERENCE_NOT_FOUND';
          throw err;
        }
      }
    }
  }

  function profileContext(req, res) {
    const userId = req.cpUser.user_id;
    const correlation = correlationId();
    let database;
    try {
      database = db();
    } catch {
      res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
      return null;
    }
    if (!requireRunningRegistry(database, userId)) {
      res.status(409).json({ error: { code: 'RUNTIME_NOT_READY', message: 'Runtime is not running' } });
      return null;
    }
    let target;
    try {
      target = profileTarget(userId);
    } catch {
      audit('profile_target_unavailable', { userId, correlation, result: 'unavailable' });
      res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
      return null;
    }
    return { userId, correlation, target };
  }

  router.get('/profiles', requireSession, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    try {
      const upstream = await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'listProfiles' });
      const list = profileSerializers.serializeProfileList(upstream.body);
      if (!list) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('profile_list', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.json(list);
    } catch (err) {
      return sendProfileError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_list' });
    }
  });

  router.get('/profiles/:profileId', requireSession, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    const profileId = String(req.params.profileId || '');
    if (!profileValidation.isValidProfileId(profileId)) {
      return sendProfileError(res, profileValidation.invalidInput(), { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_get' });
    }
    try {
      const upstream = await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'getProfile', profileId });
      const item = profileSerializers.serializeProfile(upstream.body);
      if (!item) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('profile_get', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.json(item);
    } catch (err) {
      return sendProfileError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_get' });
    }
  });

  router.post('/profiles', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    let data;
    try {
      if (!checkBodyLimit(req.body, false)) throw profileValidation.invalidInput();
      data = profileValidation.parseOrThrow(profileValidation.profileCreateSchema, req.body);
    } catch (err) {
      return sendProfileError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_create' });
    }
    try {
      const result = await serializeUser(ctx.userId, async () => {
        let database;
        try { database = db(); } catch {
          const err = new Error('Control plane is not initialized');
          err.code = 'CONTROL_PLANE_UNAVAILABLE';
          throw err;
        }
        await checkProfileQuota({ database, userId: ctx.userId, target: ctx.target, additional: 1 });
        await ensureReferences(ctx.target, data, null);
        const upstream = await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'createProfile', body: data });
        const item = profileSerializers.serializeProfile(upstream.body);
        if (!item) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
        return item;
      });
      audit('profile_create', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.status(201).json(result);
    } catch (err) {
      if (err && err.code === 'PROFILE_QUOTA_EXCEEDED') {
        return sendQuotaExceeded(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_create' });
      }
      if (err && err.code === 'CONTROL_PLANE_UNAVAILABLE') {
        return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
      }
      return sendProfileError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_create' });
    }
  });

  router.post('/profiles/batch', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    let data;
    try {
      if (!checkBodyLimit(req.body, true)) throw profileValidation.invalidInput();
      data = profileValidation.parseOrThrow(profileValidation.profileBatchSchema, req.body);
    } catch (err) {
      return sendProfileError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_batch' });
    }
    try {
      const result = await serializeUser(ctx.userId, async () => {
        let database;
        try { database = db(); } catch {
          const err = new Error('Control plane is not initialized');
          err.code = 'CONTROL_PLANE_UNAVAILABLE';
          throw err;
        }
        await checkProfileQuota({ database, userId: ctx.userId, target: ctx.target, additional: data.accounts.length });
        await ensureReferences(ctx.target, null, data.accounts);
        const upstream = await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'batchCreate', body: data });
        const list = profileSerializers.serializeProfileList(upstream.body);
        if (!list) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
        return list;
      });
      audit('profile_batch', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.status(201).json(result);
    } catch (err) {
      if (err && err.code === 'PROFILE_QUOTA_EXCEEDED') {
        return sendQuotaExceeded(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_batch' });
      }
      if (err && err.code === 'CONTROL_PLANE_UNAVAILABLE') {
        return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
      }
      return sendProfileError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_batch' });
    }
  });

  router.put('/profiles/:profileId', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    const profileId = String(req.params.profileId || '');
    if (!profileValidation.isValidProfileId(profileId)) {
      return sendProfileError(res, profileValidation.invalidInput(), { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_update' });
    }
    let data;
    try {
      if (!checkBodyLimit(req.body, false)) throw profileValidation.invalidInput();
      data = profileValidation.parseOrThrow(profileValidation.profileUpdateSchema, req.body);
    } catch (err) {
      return sendProfileError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_update' });
    }
    try {
      await ensureReferences(ctx.target, data, null);
      const upstream = await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'updateProfile', profileId, body: data });
      const item = profileSerializers.serializeProfile(upstream.body);
      if (!item) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('profile_update', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.json(item);
    } catch (err) {
      return sendProfileError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_update' });
    }
  });

  router.post('/profiles/:profileId/regenerate', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    const profileId = String(req.params.profileId || '');
    if (!profileValidation.isValidProfileId(profileId)) {
      return sendProfileError(res, profileValidation.invalidInput(), { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_regenerate' });
    }
    try {
      const upstream = await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'regenerate', profileId });
      const item = profileSerializers.serializeProfile(upstream.body);
      if (!item) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('profile_regenerate', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.json(item);
    } catch (err) {
      return sendProfileError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_regenerate' });
    }
  });

  router.post('/profiles/:profileId/assign-email', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    const profileId = String(req.params.profileId || '');
    if (!profileValidation.isValidProfileId(profileId)) {
      return sendProfileError(res, profileValidation.invalidInput(), { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_assign_email' });
    }
    let data;
    try {
      if (!checkBodyLimit(req.body, false)) throw profileValidation.invalidInput();
      data = profileValidation.parseOrThrow(profileValidation.assignEmailSchema, req.body);
    } catch (err) {
      return sendProfileError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_assign_email' });
    }
    try {
      const upstream = await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'assignEmail', profileId, body: data });
      const item = profileSerializers.serializeProfile(upstream.body);
      if (!item) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('profile_assign_email', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.json(item);
    } catch (err) {
      return sendProfileError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_assign_email' });
    }
  });

  router.delete('/profiles/:profileId', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    const profileId = String(req.params.profileId || '');
    if (!profileValidation.isValidProfileId(profileId)) {
      return sendProfileError(res, profileValidation.invalidInput(), { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_delete' });
    }
    try {
      await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'deleteProfile', profileId });
      audit('profile_delete', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.status(204).send();
    } catch (err) {
      return sendProfileError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'profile_delete' });
    }
  });

  router.get('/proxies', requireSession, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    try {
      const upstream = await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'listProxies' });
      const list = proxySerializers.serializeProxyList(upstream.body);
      if (!list) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('proxy_refs', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.json(list);
    } catch (err) {
      return sendProfileError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_refs' });
    }
  });

  // --- User proxy catalogue (WMM-20260926-02 §4) -----------------------------
  // Five literal operations onto the session owner's runtime only. proxyId
  // is canonical (positive decimal integer) and validated before any runtime
  // contact; caller selects nothing else. Mutations require CSRF. Bodies are
  // revalidated here (strict schemas, unknown keys rejected) and bounded to
  // the profile CRUD limit. Every upstream response passes through the
  // dedicated safe proxy serializer; stable errors only.
  // format — необязательная метаданная для audit (WMM-20261214-01): при
  // передаче каждая запись получает gateway {format} и никогда — тело,
  // credentials или URL. Без format поведение прежнее.
  function sendProxyError(res, err, { userId, correlation, action, format = null }) {
    const gw = format ? { format } : undefined;
    if (err && err.code === 'INVALID_PROXY_INPUT') {
      audit(action, { userId, correlation, result: 'invalid_input', gateway: gw });
      return res.status(400).json({ error: { code: 'INVALID_PROXY_INPUT', message: 'Invalid proxy input' } });
    }
    if (err && err.code === 'RUNTIME_UPSTREAM') {
      const st = err.upstreamStatus;
      const upstreamCode = err.upstreamBody && typeof err.upstreamBody === 'object'
        ? err.upstreamBody.code || (err.upstreamBody.error && err.upstreamBody.error.code)
        : null;
      if (st === 404 || upstreamCode === 'PROXY_NOT_FOUND') {
        audit(action, { userId, correlation, result: 'not_found', gateway: gw });
        return res.status(404).json({ error: { code: 'PROXY_NOT_FOUND', message: 'Proxy not found' } });
      }
      if (st === 409 && upstreamCode === 'PROXY_IN_USE') {
        audit(action, { userId, correlation, result: 'in_use', gateway: gw });
        return res.status(409).json({ error: { code: 'PROXY_IN_USE', message: 'Proxy is assigned to profiles' } });
      }
      if (st === 409) {
        audit(action, { userId, correlation, result: 'duplicate', gateway: gw });
        return res.status(409).json({ error: { code: 'PROXY_DUPLICATE', message: 'Proxy already exists' } });
      }
      if (st === 400) {
        audit(action, { userId, correlation, result: 'invalid_input', gateway: gw });
        return res.status(400).json({ error: { code: 'INVALID_PROXY_INPUT', message: 'Invalid proxy input' } });
      }
      // WMM-20261207-03: upstream 502 — ошибка ротации/транспорта check.
      // Это не «runtime недоступен»: стенд отвечает 502 PROXY_CHECK_FAILED,
      // а не 503 (E2E-контракт TASK.md §8).
      if (st === 502 || upstreamCode === 'PROXY_ROTATION_FAILED' || upstreamCode === 'PROXY_CHECK_FAILED') {
        audit(action, { userId, correlation, result: 'check_failed', gateway: gw });
        return res.status(502).json({ error: { code: 'PROXY_CHECK_FAILED', message: 'Proxy check failed' } });
      }
      audit(action, { userId, correlation, result: 'unavailable', gateway: gw });
      return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
    }
    audit(action, { userId, correlation, result: 'unavailable', gateway: gw });
    return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
  }

  function sendExtensionError(res, err, ctx) {
    const upstream = err && err.upstreamBody && (err.upstreamBody.error || err.upstreamBody);
    const code = upstream && upstream.code;
    const status = code === 'EXTENSION_NOT_FOUND' ? 404 : code === 'EXTENSION_IN_USE' || code === 'EXTENSION_INVALID' ? 409 : code === 'INVALID_EXTENSION_INPUT' ? 400 : 503;
    audit(ctx.action, { userId: ctx.userId, correlation: ctx.correlation, result: status === 503 ? 'unavailable' : code });
    return res.status(status).json({ error: { code: status === 503 ? 'RUNTIME_UNAVAILABLE' : code, message: status === 503 ? 'Runtime service is unavailable' : 'Extension operation failed' } });
  }

  function checkProxyBodyLimit(body) {
    return profileValidation.bodyByteSize(body) <= RUNTIME_PROFILE_MAX_BODY_BYTES;
  }

  function rejectProxyQuery(req) {
    if (req.query && Object.keys(req.query).length > 0) throw proxyValidation.invalidProxyInput('Query parameters are not accepted');
  }

  router.get('/proxies/:proxyId', requireSession, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    let proxyId;
    try {
      rejectProxyQuery(req);
      proxyId = proxyValidation.parseProxyIdOrThrow(req.params.proxyId);
    } catch (err) {
      return sendProxyError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_get' });
    }
    try {
      const upstream = await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'getProxy', proxyId });
      const item = proxySerializers.serializeProxyRecord(upstream.body);
      if (!item) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('proxy_get', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.json(item);
    } catch (err) {
      return sendProxyError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_get' });
    }
  });

  router.post('/proxies', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    let data;
    try {
      rejectProxyQuery(req);
      if (!checkProxyBodyLimit(req.body)) throw proxyValidation.invalidProxyInput('Body too large');
      data = proxyValidation.parseOrThrow(proxyValidation.proxyWriteSchema, req.body);
    } catch (err) {
      return sendProxyError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_create' });
    }
    try {
      const upstream = await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'createProxy', body: data });
      const item = proxySerializers.serializeProxyRecord(upstream.body);
      if (!item) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('proxy_create', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.status(201).json(item);
    } catch (err) {
      return sendProxyError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_create' });
    }
  });

  router.put('/proxies/:proxyId', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    let proxyId;
    let data;
    try {
      rejectProxyQuery(req);
      proxyId = proxyValidation.parseProxyIdOrThrow(req.params.proxyId);
      if (!checkProxyBodyLimit(req.body)) throw proxyValidation.invalidProxyInput('Body too large');
      data = proxyValidation.parseOrThrow(proxyValidation.proxyUpdateSchema, req.body);
    } catch (err) {
      return sendProxyError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_update' });
    }
    try {
      const upstream = await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'updateProxy', proxyId, body: data });
      const item = proxySerializers.serializeProxyRecord(upstream.body);
      if (!item) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('proxy_update', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.json(item);
    } catch (err) {
      return sendProxyError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_update' });
    }
  });

  router.delete('/proxies/:proxyId', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    let proxyId;
    try {
      rejectProxyQuery(req);
      proxyId = proxyValidation.parseProxyIdOrThrow(req.params.proxyId);
    } catch (err) {
      return sendProxyError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_delete' });
    }
    try {
      await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'deleteProxy', proxyId });
      audit('proxy_delete', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.status(204).send();
    } catch (err) {
      return sendProxyError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_delete' });
    }
  });

  // --- Proxy check/import slice (WMM-20261207-03) ---------------------------
  // Две литеральные операции поверх runtime /api/internal/proxy-ops. Сессия
  // + CSRF на обеих; строгая zod-схема импорта; allowlist-сериализаторы
  // (никаких credentials/last_ip/rotation в ответах); audit proxy_check /
  // proxy_import (TS.md §21.5). check без тела; бюджет 45с (per-op таймаут
  // gateway), импорт — отдельный body-limit 128 КиБ (текст до 100000 симв.).
  router.post('/proxies/:proxyId/check', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    let proxyId;
    try {
      rejectProxyQuery(req);
      proxyId = proxyValidation.parseProxyIdOrThrow(req.params.proxyId);
    } catch (err) {
      return sendProxyError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_check' });
    }
    try {
      const upstream = await profileRequest({
        bearerToken: ctx.target.bearerToken,
        host: ctx.target.host,
        op: 'checkProxy',
        proxyId,
        timeoutMs: RUNTIME_PROXY_CHECK_TIMEOUT_MS,
      });
      const item = proxySerializers.serializeProxyCheckResult(upstream.body);
      if (!item) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('proxy_check', { userId: ctx.userId, correlation: ctx.correlation, result: item.ok ? 'ok' : 'unreachable' });
      return res.json(item);
    } catch (err) {
      return sendProxyError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_check' });
    }
  });

  router.post('/proxies/import', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    let data;
    try {
      rejectProxyQuery(req);
      if (profileValidation.bodyByteSize(req.body) > RUNTIME_PROXY_IMPORT_MAX_BODY_BYTES) {
        throw proxyValidation.invalidProxyInput('Body too large');
      }
      data = proxyValidation.parseOrThrow(proxyValidation.proxyImportSchema, req.body);
    } catch (err) {
      return sendProxyError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_import' });
    }
    try {
      const upstream = await profileRequest({
        bearerToken: ctx.target.bearerToken,
        host: ctx.target.host,
        op: 'importProxies',
        body: data,
        timeoutMs: RUNTIME_PROXY_IMPORT_TIMEOUT_MS,
      });
      const item = proxySerializers.serializeProxyImportResult(upstream.body);
      if (!item) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('proxy_import', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok', gateway: { count: item.count, duplicates: item.duplicate_count } });
      return res.status(201).json(item);
    } catch (err) {
      return sendProxyError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_import' });
    }
  });

  // --- Proxy export slice (WMM-20261214-01) ---------------------------------
  // Два литеральных GET поверх уже существующего listProxies: CP собирает
  // text/JSON из owner DTO — ни одного нового gateway-op, runtime-роута или
  // ошибки. Session, без CSRF (safe method), без query (rejectProxyQuery).
  // Оба пути содержат два сегмента после /proxies, поэтому не матчатся
  // GET /proxies/:proxyId. Attachment + no-store: файл скачивается, а
  // секреты не кэшируются в браузере/прокси. Audit proxy_export — только
  // {format, result}, без тела ответа, credentials и URL (FR6).
  function proxyExportFilename(format) {
    // Дата — только UTC, filename детерминирован (injection исключён).
    const ext = format === 'text' ? 'txt' : 'json';
    return `webmm-proxies-${new Date().toISOString().slice(0, 10)}.${ext}`;
  }

  async function sendProxyExport(req, res, format) {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    try {
      rejectProxyQuery(req);
    } catch (err) {
      return sendProxyError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_export', format });
    }
    try {
      const upstream = await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'listProxies' });
      const list = proxySerializers.serializeProxyList(upstream.body);
      if (!list) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      const payload = format === 'text'
        ? proxySerializers.serializeProxyExportText(list)
        : proxySerializers.serializeProxyExportJson(list);
      if (payload === null) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('proxy_export', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok', gateway: { format } });
      res.setHeader('Content-Type', format === 'text' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${proxyExportFilename(format)}"`);
      res.setHeader('Cache-Control', 'no-store');
      // Пустой список: text → 200 с пустым телом, JSON → 200 [].
      return format === 'text' ? res.send(payload) : res.json(payload);
    } catch (err) {
      return sendProxyError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_export', format });
    }
  }

  router.get('/proxies/export/text', requireSession, (req, res) => sendProxyExport(req, res, 'text'));
  router.get('/proxies/export/json', requireSession, (req, res) => sendProxyExport(req, res, 'json'));

  // --- Proxy bulk check slice (WMM-20261215-01) -----------------------------
  // «Check selected»: массовый check выделенных строк. Один CP-роут
  // фан-аутит на уже существующий gateway-op checkProxy (пул
  // CHECK_SELECTED_PARALLEL + дедлайн CHECK_SELECTED_BUDGET_MS) — ни одного
  // нового gateway-op, runtime-роута или ошибки. Негативы (session/CSRF/
  // query/валидация) идут до profileContext и до любого runtime-контакта;
  // дубликаты ids дедуплицируются (порядок первого вхождения). Ответ —
  // allowlist {id, ok, ip, timezone, error} + счётчики + truncated; per-id
  // 404 (устаревшая строка) и 502 (rotation/check transport) не валят батч,
  // инфраструктурный сбой/timeout/malformed — fail-closed 503 (FR4). Audit —
  // только счётчики, без ids, credentials, ip/timezone (FR6).
  router.post('/proxies/check-selected', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    let ids;
    try {
      rejectProxyQuery(req);
      if (profileValidation.bodyByteSize(req.body) > CHECK_SELECTED_MAX_BODY_BYTES) {
        throw proxyValidation.invalidProxyInput('Body too large');
      }
      const data = proxyValidation.parseOrThrow(proxyValidation.proxyCheckSelectedSchema, req.body);
      ids = [...new Set(data.proxy_ids)]; // дедуп, порядок первого вхождения
    } catch (err) {
      return sendProxyError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_check_selected' });
    }
    try {
      const deadline = Date.now() + checkSelectedBudgetMs;
      const results = new Array(ids.length);
      let cursor = 0;
      let infraError = null;
      const worker = async () => {
        while (!infraError) {
          const index = cursor;
          cursor += 1;
          if (index >= ids.length) return;
          if (Date.now() >= deadline) return; // дедлайн: хвост не диспатчим
          const id = ids[index];
          let upstream;
          try {
            upstream = await profileRequest({
              bearerToken: ctx.target.bearerToken,
              host: ctx.target.host,
              op: 'checkProxy',
              proxyId: id,
              timeoutMs: RUNTIME_PROXY_CHECK_TIMEOUT_MS,
            });
          } catch (err) {
            const status = err && err.code === 'RUNTIME_UPSTREAM' ? err.upstreamStatus : null;
            if (status === 404 || status === 502) {
              const code = status === 404
                ? 'PROXY_NOT_FOUND'
                : ((err.upstreamBody && err.upstreamBody.code) || 'PROXY_CHECK_FAILED');
              results[index] = { id, ok: false, ip: null, timezone: null, error: code };
              continue;
            }
            infraError = err; // fail-closed: 503 на инфраструктурный сбой
            return;
          }
          const item = proxySerializers.serializeProxyCheckSelectedResult(id, upstream.body);
          if (!item) {
            infraError = Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
            return;
          }
          results[index] = item;
        }
      };
      const workers = [];
      for (let i = 0; i < checkSelectedParallel; i += 1) workers.push(worker());
      await Promise.all(workers);
      if (infraError) throw infraError;
      const list = results.filter((item) => item !== undefined);
      const okCount = list.filter((item) => item.ok).length;
      const payload = {
        results: list,
        selected_count: ids.length,
        checked_count: list.length,
        ok_count: okCount,
        failed_count: list.length - okCount,
        truncated: list.length < ids.length,
      };
      audit('proxy_check_selected', {
        userId: ctx.userId,
        correlation: ctx.correlation,
        result: 'ok',
        gateway: {
          selected: payload.selected_count,
          checked: payload.checked_count,
          ok: payload.ok_count,
          failed: payload.failed_count,
          truncated: payload.truncated,
        },
      });
      return res.json(payload);
    } catch (err) {
      return sendProxyError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'proxy_check_selected' });
    }
  });

  // --- Proxy distribution slice (WMM-20261013-02) ---------------------------
  // Пять литеральных операций поверх runtime /api/internal/distribute
  // (фоновая операция: POST -> 202, poll, stop, синхронный apply). Сессия
  // + CSRF на мутациях; строгие zod-схемы; allowlist-сериализаторы;
  // operation_id при 409 едет топ-полем (GUI не читает details).
  const distributeRequest = withLoopback(options.distributeRequest || ((...args) => require('./runtime-gateway').requestDistributeRuntime(...args)));
  const distributeValidation = require('./distribute-validation');
  const distributeSerializers = require('./distribute-serializers');

  function sendDistributeError(res, err, { userId, correlation, action }) {
    if (err && err.code === 'INVALID_PROXY_INPUT') {
      audit(action, { userId, correlation, result: 'invalid_input' });
      return res.status(400).json({ error: { code: 'INVALID_PROXY_INPUT', message: 'Invalid distribute input' } });
    }
    if (err && err.code === 'RUNTIME_UPSTREAM') {
      const st = err.upstreamStatus;
      const upstreamCode = err.upstreamBody && typeof err.upstreamBody === 'object'
        ? err.upstreamBody.code || (err.upstreamBody.error && err.upstreamBody.error.code)
        : null;
      const upstreamOperationId = err.upstreamBody && typeof err.upstreamBody === 'object'
        && distributeValidation.isOperationUuid(err.upstreamBody.operation_id)
        ? err.upstreamBody.operation_id
        : null;
      if (st === 409 && (upstreamCode === 'ALREADY_RUNNING' || upstreamOperationId)) {
        audit(action, { userId, correlation, result: 'already_running' });
        const body = { error: { code: 'DISTRIBUTE_ALREADY_RUNNING', message: 'Proxy distribution is already running' } };
        if (upstreamOperationId) body.operation_id = upstreamOperationId;
        return res.status(409).json(body);
      }
      if (st === 404 || upstreamCode === 'NOT_FOUND' || upstreamCode === 'NO_DATA') {
        audit(action, { userId, correlation, result: 'not_found' });
        return res.status(404).json({ error: { code: 'DISTRIBUTE_NOT_FOUND', message: 'Distribution operation not found' } });
      }
      if (st === 400) {
        audit(action, { userId, correlation, result: 'invalid_input' });
        return res.status(400).json({ error: { code: 'INVALID_PROXY_INPUT', message: 'Invalid distribute input' } });
      }
      audit(action, { userId, correlation, result: 'unavailable' });
      return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
    }
    audit(action, { userId, correlation, result: 'unavailable' });
    return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
  }

  function rejectDistributeQuery(req) {
    if (req.query && Object.keys(req.query).length > 0) throw distributeValidation.invalidDistributeInput('Query parameters are not accepted');
  }

  function checkDistributeBodyLimit(body) {
    return profileValidation.bodyByteSize(body) <= DISTRIBUTE_OP_MAX_BODY_BYTES;
  }

  router.post('/proxies/distribute/preview', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    let data;
    try {
      rejectDistributeQuery(req);
      if (!checkDistributeBodyLimit(req.body)) throw distributeValidation.invalidDistributeInput('Body too large');
      data = distributeValidation.parseOrThrow(distributeValidation.previewSchema, req.body);
    } catch (err) {
      return sendDistributeError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'distribute_preview' });
    }
    try {
      const upstream = await distributeRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'distributePreviewStart', body: { mode: data.mode } });
      const dto = distributeSerializers.serializePreviewStart(upstream.body);
      if (!dto) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('distribute_preview', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.status(upstream.status === 202 ? 202 : 200).json(dto);
    } catch (err) {
      return sendDistributeError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'distribute_preview' });
    }
  });

  router.get('/proxies/distribute/preview/active', requireSession, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    try {
      rejectDistributeQuery(req);
    } catch (err) {
      return sendDistributeError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'distribute_preview_active' });
    }
    try {
      const upstream = await distributeRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'distributePreviewActive' });
      const dto = distributeSerializers.serializePreviewStatus(upstream.body);
      if (!dto) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('distribute_preview_active', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.status(200).json(dto);
    } catch (err) {
      return sendDistributeError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'distribute_preview_active' });
    }
  });

  router.get('/proxies/distribute/preview/:operationId', requireSession, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    let operationId;
    try {
      rejectDistributeQuery(req);
      operationId = distributeValidation.parseOperationIdOrThrow(req.params.operationId);
    } catch (err) {
      return sendDistributeError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'distribute_preview_status' });
    }
    try {
      const upstream = await distributeRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'distributePreviewStatus', operationId });
      const dto = distributeSerializers.serializePreviewStatus(upstream.body);
      if (!dto) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('distribute_preview_status', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.status(200).json(dto);
    } catch (err) {
      return sendDistributeError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'distribute_preview_status' });
    }
  });

  router.post('/proxies/distribute/preview/:operationId/stop', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    let operationId;
    try {
      rejectDistributeQuery(req);
      operationId = distributeValidation.parseOperationIdOrThrow(req.params.operationId);
      if (req.body !== undefined && req.body !== null
        && (typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length > 0)) {
        throw distributeValidation.invalidDistributeInput('Body must be empty');
      }
    } catch (err) {
      return sendDistributeError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'distribute_preview_stop' });
    }
    try {
      const upstream = await distributeRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'distributePreviewStop', operationId, body: {} });
      const dto = distributeSerializers.serializePreviewStatus(upstream.body);
      if (!dto) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('distribute_preview_stop', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.status(200).json(dto);
    } catch (err) {
      return sendDistributeError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'distribute_preview_stop' });
    }
  });

  router.post('/proxies/distribute', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    let data;
    try {
      rejectDistributeQuery(req);
      if (!checkDistributeBodyLimit(req.body)) throw distributeValidation.invalidDistributeInput('Body too large');
      data = distributeValidation.parseOrThrow(distributeValidation.applySchema, req.body);
    } catch (err) {
      return sendDistributeError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'distribute_apply' });
    }
    try {
      const upstream = await distributeRequest({
        bearerToken: ctx.target.bearerToken,
        host: ctx.target.host,
        op: 'distributeApply',
        body: { mode: data.mode, working_proxy_ids: data.working_proxy_ids },
        timeoutMs: DISTRIBUTE_OP_APPLY_TIMEOUT_MS,
      });
      const dto = distributeSerializers.serializeApplyResult(upstream.body);
      // WMM-20261013-02 review D: fail-closed guard — как у четырёх
      // остальных операций среза.
      if (!dto) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('distribute_apply', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.status(200).json(dto);
    } catch (err) {
      return sendDistributeError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'distribute_apply' });
    }
  });

  router.get('/extensions', requireSession, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    try {
      if (Object.keys(req.query || {}).length) throw Object.assign(new Error(), { code: 'INVALID_EXTENSION_INPUT' });
      const upstream = await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'listExtensions' });
      const list = profileSerializers.serializeExtensionList(upstream.body);
      if (!list) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('extension_refs', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.json(list);
    } catch (err) {
      return sendExtensionError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'extension_list' });
    }
  });
  router.post('/extensions', requireSession, requireCsrf, express.raw({ type: 'application/zip', limit: '20mb' }), async (req, res) => {
    const ctx = profileContext(req, res); if (!ctx) return;
    try { if (Object.keys(req.query || {}).length || req.get('content-type') !== 'application/zip' || !Buffer.isBuffer(req.body)) throw Object.assign(new Error(), { code: 'INVALID_EXTENSION_INPUT' }); const up = await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'uploadExtension', body: req.body, timeoutMs: 30000 }); const item = profileSerializers.serializeExtension(up.body); if (!item) throw Object.assign(new Error(), { code: 'RUNTIME_UNAVAILABLE' }); return res.status(201).json(item); } catch (err) { return sendExtensionError(res, err, { ...ctx, action: 'extension_upload' }); }
  });
  router.patch('/extensions/:extensionId', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res); if (!ctx) return;
    try { if (Object.keys(req.query || {}).length || !/^(?:[0-9a-f-]{36}|[A-Za-z0-9_-]{1,128})$/i.test(req.params.extensionId) || !req.body || Object.keys(req.body).length !== 1 || typeof req.body.enabled !== 'boolean' || profileValidation.bodyByteSize(req.body) > 4096) throw Object.assign(new Error(), { code: 'INVALID_EXTENSION_INPUT' }); const up = await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'updateExtension', extensionId: req.params.extensionId, body: req.body }); const item = profileSerializers.serializeExtension(up.body); if (!item) throw Object.assign(new Error(), { code: 'RUNTIME_UNAVAILABLE' }); return res.json(item); } catch (err) { return sendExtensionError(res, err, { ...ctx, action: 'extension_update' }); }
  });
  router.delete('/extensions/:extensionId', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res); if (!ctx) return;
    try { if (Object.keys(req.query || {}).length || !/^(?:[0-9a-f-]{36}|[A-Za-z0-9_-]{1,128})$/i.test(req.params.extensionId)) throw Object.assign(new Error(), { code: 'INVALID_EXTENSION_INPUT' }); await profileRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'deleteExtension', extensionId: req.params.extensionId }); return res.status(204).send(); } catch (err) { return sendExtensionError(res, err, { ...ctx, action: 'extension_delete' }); }
  });

  // --- Manual browser lifecycle slice (WMM-20260922-03 §5) ------------------
  // Three literal operations onto the session owner's runtime narrow adapter.
  // userId, Bearer and runtime-<suffix> derive server-side only; browser
  // input cannot choose user/instance/container/host/port/method/token/path.
  function sendBrowserError(res, err, { userId, correlation, action }) {
    if (err && (err.code === 'INVALID_BROWSER_INPUT' || err.code === 'INVALID_PROFILE_INPUT')) {
      audit(action, { userId, correlation, result: 'invalid_input' });
      return res.status(400).json({ error: { code: 'INVALID_BROWSER_INPUT', message: 'Invalid browser input' } });
    }
    if (err && err.code === 'RUNTIME_UPSTREAM') {
      const st = err.upstreamStatus;
      const upstreamCode = err.upstreamBody && typeof err.upstreamBody === 'object'
        ? err.upstreamBody.code || (err.upstreamBody.error && err.upstreamBody.error.code)
        : null;
      if (st === 404 || upstreamCode === 'PROFILE_NOT_FOUND') {
        audit(action, { userId, correlation, result: 'not_found' });
        return res.status(404).json({ error: { code: 'PROFILE_NOT_FOUND', message: 'Profile not found' } });
      }
      if (st === 409 && upstreamCode === 'BROWSER_START_REJECTED') {
        audit(action, { userId, correlation, result: 'start_rejected' });
        return res.status(409).json({ error: { code: 'BROWSER_START_REJECTED', message: 'Browser launch configuration is invalid' } });
      }
      if (st === 409 || upstreamCode === 'PROFILE_BUSY') {
        audit(action, { userId, correlation, result: 'busy' });
        return res.status(409).json({ error: { code: 'PROFILE_BUSY', message: 'Profile browser is busy' } });
      }
      if (upstreamCode === 'BROWSER_START_FAILED' || st === 502 || st === 503) {
        audit(action, { userId, correlation, result: 'start_failed' });
        return res.status(503).json({ error: { code: 'BROWSER_START_FAILED', message: 'Browser failed to start' } });
      }
      if (st === 400) {
        audit(action, { userId, correlation, result: 'invalid_input' });
        return res.status(400).json({ error: { code: 'INVALID_BROWSER_INPUT', message: 'Invalid browser input' } });
      }
      audit(action, { userId, correlation, result: 'unavailable' });
      return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
    }
    audit(action, { userId, correlation, result: 'unavailable' });
    return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
  }

  function browserContext(req, res) {
    // Same gating as the profile slice: session user only, running registry,
    // server-derived target. Never implicit ensureRuntime.
    return profileContext(req, res);
  }

  function checkBrowserMutation(req) {
    // Start/Stop accept only an empty JSON object, bounded to 4 KiB.
    // No query, redirect, upgrade, WebSocket or user-selected route.
    if (req.query && Object.keys(req.query).length > 0) {
      const err = new Error('query not accepted');
      err.code = 'INVALID_BROWSER_INPUT';
      throw err;
    }
    const body = req.body === undefined ? {} : req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > 0) {
      const err = new Error('body must be an empty JSON object');
      err.code = 'INVALID_BROWSER_INPUT';
      throw err;
    }
    if (profileValidation.bodyByteSize(body) > RUNTIME_BROWSER_MAX_BODY_BYTES) {
      const err = new Error('body too large');
      err.code = 'INVALID_BROWSER_INPUT';
      throw err;
    }
    return {};
  }

  function checkBrowserStatusQuery(req) {
    if (req.query && Object.keys(req.query).length > 0) {
      const err = new Error('query not accepted');
      err.code = 'INVALID_BROWSER_INPUT';
      throw err;
    }
  }

  router.post('/profiles/:profileId/browser/start', requireSession, requireCsrf, async (req, res) => {
    const ctx = browserContext(req, res);
    if (!ctx) return;
    const profileId = String(req.params.profileId || '');
    if (!profileValidation.isValidProfileId(profileId)) {
      return sendBrowserError(res, profileValidation.invalidInput(), { userId: ctx.userId, correlation: ctx.correlation, action: 'browser_start' });
    }
    try {
      checkBrowserMutation(req);
    } catch (err) {
      return sendBrowserError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'browser_start' });
    }
    try {
      const upstream = await browserRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'browserStart', profileId, body: {}, timeoutMs: RUNTIME_BROWSER_START_TIMEOUT_MS });
      const dto = browserSerializers.serializeBrowserStatus(upstream.body);
      if (!dto) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('browser_start', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.status(upstream.status === 202 ? 202 : 200).json(dto);
    } catch (err) {
      return sendBrowserError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'browser_start' });
    }
  });

  router.post('/profiles/:profileId/browser/stop', requireSession, requireCsrf, async (req, res) => {
    const ctx = browserContext(req, res);
    if (!ctx) return;
    const profileId = String(req.params.profileId || '');
    if (!profileValidation.isValidProfileId(profileId)) {
      return sendBrowserError(res, profileValidation.invalidInput(), { userId: ctx.userId, correlation: ctx.correlation, action: 'browser_stop' });
    }
    try {
      checkBrowserMutation(req);
    } catch (err) {
      return sendBrowserError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'browser_stop' });
    }
    try {
      let activeInstanceId = null;
      try {
        const beforeStop = await browserRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'browserStatus', profileId });
        const beforeDto = browserSerializers.serializeBrowserStatus(beforeStop.body);
        if (beforeDto && beforeDto.state === 'running') activeInstanceId = beforeDto.browser_instance_id;
      } catch { /* idempotent stop proceeds even if pre-stop status is unavailable */ }
      const upstream = await browserRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'browserStop', profileId, body: {}, timeoutMs: RUNTIME_BROWSER_STOP_TIMEOUT_MS });
      const dto = browserSerializers.serializeBrowserStatus(upstream.body);
      if (!dto) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      // Stop revokes only this browser instance's unused tickets and closes
      // only its active viewers. No other profile/user stream is affected.
      if (activeInstanceId) {
        try {
          streamTickets.revokeInstanceTickets(db(), { userId: ctx.userId, browserInstanceId: activeInstanceId });
          if (streamRegistry && typeof streamRegistry.closeInstance === 'function') {
            streamRegistry.closeInstance({ browserInstanceId: activeInstanceId });
          }
        } catch { /* lifecycle stop itself remains authoritative */ }
      }
      audit('browser_stop', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.status(200).json(dto);
    } catch (err) {
      return sendBrowserError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'browser_stop' });
    }
  });

  router.get('/profiles/:profileId/browser/status', requireSession, async (req, res) => {
    const ctx = browserContext(req, res);
    if (!ctx) return;
    const profileId = String(req.params.profileId || '');
    if (!profileValidation.isValidProfileId(profileId)) {
      return sendBrowserError(res, profileValidation.invalidInput(), { userId: ctx.userId, correlation: ctx.correlation, action: 'browser_status' });
    }
    try {
      checkBrowserStatusQuery(req);
    } catch (err) {
      return sendBrowserError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'browser_status' });
    }
    try {
      const upstream = await browserRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'browserStatus', profileId });
      const dto = browserSerializers.serializeBrowserStatus(upstream.body);
      if (!dto) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('browser_status', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.status(200).json(dto);
    } catch (err) {
      return sendBrowserError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'browser_status' });
    }
  });

  router.post('/profiles/:profileId/browser/stream-ticket', requireSession, requireCsrf, async (req, res) => {
    const ctx = browserContext(req, res);
    if (!ctx) return;
    const profileId = String(req.params.profileId || '');
    if (!profileValidation.isValidProfileId(profileId)) {
      return sendBrowserError(res, profileValidation.invalidInput(), { userId: ctx.userId, correlation: ctx.correlation, action: 'stream_ticket' });
    }
    try {
      checkBrowserMutation(req);
    } catch (err) {
      return sendBrowserError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'stream_ticket' });
    }
    try {
      const upstream = await browserRequest({
        bearerToken: ctx.target.bearerToken,
        host: ctx.target.host,
        op: 'browserStatus',
        profileId,
      });
      const dto = browserSerializers.serializeBrowserStatus(upstream.body);
      if (!dto) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      if (dto.state !== 'running' || !dto.browser_instance_id) {
        audit('stream_ticket', { userId: ctx.userId, correlation: ctx.correlation, result: 'not_running' });
        return res.status(409).json({ error: { code: 'BROWSER_NOT_RUNNING', message: 'Browser is not running' } });
      }
      const created = streamTickets.createStreamTicket(db(), {
        userId: ctx.userId,
        sessionHash: streamTickets.sha256Hex(req.cpSessionId),
        profileId,
        browserInstanceId: dto.browser_instance_id,
      });
      audit('stream_ticket', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.status(201).json({
        browserInstanceId: dto.browser_instance_id,
        expiresAt: created.expiresAt,
        wsPath: '/api/v1/browser-stream',
        protocol: streamTickets.protocolForToken(created.token),
      });
    } catch (err) {
      return sendBrowserError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'stream_ticket' });
    }
  });

  // --- Profile cookie queue (WMM-20260928-02 §5) ---------------------------
  // Five literal operations onto the session owner's runtime narrow cookie
  // adapter. profileId is a canonical UUID validated before any runtime
  // contact; caller selects nothing else. Import/export formats are separate
  // literal paths, never query parameters. Mutations require CSRF. Import
  // stays a one-shot pending queue for the existing CDP apply at browser
  // start: no second store, no browser start/stop/reconcile. Export of a
  // running browser reads CDP, of a stopped browser the pending queue; GETs
  // never change lifecycle. Owner responses intentionally carry cookie data;
  // values, domains, source and raw parser/CDP errors never enter logs,
  // audit, errors, console or evidence — only the import count is logged.
  function sendCookieError(res, err, { userId, correlation, action }) {
    if (err && err.code === 'INVALID_COOKIE_INPUT') {
      audit(action, { userId, correlation, result: 'invalid_input' });
      return res.status(400).json({ error: { code: 'INVALID_COOKIE_INPUT', message: 'Invalid cookie input' } });
    }
    if (err && err.code === 'RUNTIME_UPSTREAM') {
      const st = err.upstreamStatus;
      const upstreamCode = err.upstreamBody && typeof err.upstreamBody === 'object'
        ? err.upstreamBody.code || (err.upstreamBody.error && err.upstreamBody.error.code)
        : null;
      if (st === 404 || upstreamCode === 'PROFILE_NOT_FOUND') {
        audit(action, { userId, correlation, result: 'not_found' });
        return res.status(404).json({ error: { code: 'PROFILE_NOT_FOUND', message: 'Profile not found' } });
      }
      if (st === 400 || upstreamCode === 'INVALID_COOKIE_INPUT') {
        audit(action, { userId, correlation, result: 'invalid_input' });
        return res.status(400).json({ error: { code: 'INVALID_COOKIE_INPUT', message: 'Invalid cookie input' } });
      }
      audit(action, { userId, correlation, result: 'unavailable' });
      return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
    }
    audit(action, { userId, correlation, result: 'unavailable' });
    return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
  }

  function rejectCookieQuery(req) {
    if (req.query && Object.keys(req.query).length > 0) throw cookieValidation.invalidCookieInput('Query parameters are not accepted');
  }

  router.get('/profiles/:profileId/cookies', requireSession, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    const profileId = String(req.params.profileId || '');
    if (!profileValidation.isValidProfileId(profileId)) {
      return sendCookieError(res, cookieValidation.invalidCookieInput(), { userId: ctx.userId, correlation: ctx.correlation, action: 'cookie_list' });
    }
    try {
      rejectCookieQuery(req);
    } catch (err) {
      return sendCookieError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'cookie_list' });
    }
    try {
      const upstream = await cookieRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'listCookies', profileId });
      const list = cookieSerializers.serializeCookieList(upstream.body);
      if (!list) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('cookie_list', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.json(list);
    } catch (err) {
      return sendCookieError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'cookie_list' });
    }
  });

  router.post('/profiles/:profileId/cookies/import', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    const profileId = String(req.params.profileId || '');
    if (!profileValidation.isValidProfileId(profileId)) {
      return sendCookieError(res, cookieValidation.invalidCookieInput(), { userId: ctx.userId, correlation: ctx.correlation, action: 'cookie_import' });
    }
    let data;
    try {
      rejectCookieQuery(req);
      if (cookieValidation.bodyByteSize(req.body) > RUNTIME_COOKIE_MAX_BODY_BYTES) {
        throw cookieValidation.invalidCookieInput('Body too large');
      }
      data = cookieValidation.parseImportOrThrow(req.body);
    } catch (err) {
      return sendCookieError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'cookie_import' });
    }
    try {
      const upstream = await cookieRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'importCookies', profileId, body: data });
      const result = cookieSerializers.serializeImportResult(upstream.body);
      if (!result) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('cookie_import', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      getLogger().info({ component: 'control-plane', profileId, cookieCount: result.count }, 'Cookie queue imported');
      return res.json(result);
    } catch (err) {
      return sendCookieError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'cookie_import' });
    }
  });

  router.get('/profiles/:profileId/cookies/export/json', requireSession, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    const profileId = String(req.params.profileId || '');
    if (!profileValidation.isValidProfileId(profileId)) {
      return sendCookieError(res, cookieValidation.invalidCookieInput(), { userId: ctx.userId, correlation: ctx.correlation, action: 'cookie_export' });
    }
    try {
      rejectCookieQuery(req);
    } catch (err) {
      return sendCookieError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'cookie_export' });
    }
    try {
      const upstream = await cookieRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'exportCookiesJson', profileId });
      const list = cookieSerializers.serializeCookieList(upstream.body);
      if (!list) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('cookie_export', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.json(list);
    } catch (err) {
      return sendCookieError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'cookie_export' });
    }
  });

  router.get('/profiles/:profileId/cookies/export/netscape', requireSession, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    const profileId = String(req.params.profileId || '');
    if (!profileValidation.isValidProfileId(profileId)) {
      return sendCookieError(res, cookieValidation.invalidCookieInput(), { userId: ctx.userId, correlation: ctx.correlation, action: 'cookie_export' });
    }
    try {
      rejectCookieQuery(req);
    } catch (err) {
      return sendCookieError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'cookie_export' });
    }
    try {
      const upstream = await cookieRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'exportCookiesNetscape', profileId });
      if (typeof upstream.body !== 'string') {
        throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      }
      audit('cookie_export', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.send(upstream.body);
    } catch (err) {
      return sendCookieError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'cookie_export' });
    }
  });

  router.delete('/profiles/:profileId/cookies', requireSession, requireCsrf, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    const profileId = String(req.params.profileId || '');
    if (!profileValidation.isValidProfileId(profileId)) {
      return sendCookieError(res, cookieValidation.invalidCookieInput(), { userId: ctx.userId, correlation: ctx.correlation, action: 'cookie_clear' });
    }
    try {
      rejectCookieQuery(req);
    } catch (err) {
      return sendCookieError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'cookie_clear' });
    }
    try {
      await cookieRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'clearCookies', profileId });
      audit('cookie_clear', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.status(204).send();
    } catch (err) {
      return sendCookieError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'cookie_clear' });
    }
  });

  // --- Trusted automation v1 (WMM-20260930-01) ----------------------------
  // The client selects only an enabled catalogue ID and one profile UUID.
  // Snapshot material and the fixed private runtime target are server-derived.
  // Public failure codes are a closed set (WMM-20260930-01 §4.2). Any other
  // upstream marker (raw errno, stack-derived code) degrades to a fixed safe
  // code and never reaches the client verbatim.
  const PUBLIC_RUN_FAILURES = new Set([
    'BROWSER_START_FAILED', 'EXECUTION_SETUP_FAILED', 'PROCESS_START_FAILED',
    'PROCESS_FAILED', 'TIMED_OUT', 'LEASE_WAIT_TIMEOUT', 'PARTIAL_FAILURE',
    'INTERRUPTED_BY_RESTART', 'EXECUTOR_UNAVAILABLE',
    'PROJECT_SOURCE_CHANGED', 'PROJECT_UNAVAILABLE', 'PROFILE_BUSY',
  ]);

  const RUN_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const RUN_DTO_STATUSES = ['queued', 'running', 'completed', 'partial', 'cancelling', 'failed', 'cancelled', 'timed_out'];

  // WMM-20261212-01 (фикс A): failure crosses the runtime boundary either as
  // a bare stable code (create/retry dto()) or as {code, message}
  // (runtime safeRunDto + history list). Accept both shapes and bucket the
  // code through the CP public set with the fixed message; anything else is
  // treated as "no failure" instead of stringifying into "[object Object]".
  function normalizeRunFailure(value) {
    let code = null;
    if (typeof value === 'string') code = value;
    else if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.code === 'string') code = value.code;
    if (!code) return null;
    return { code: PUBLIC_RUN_FAILURES.has(code) ? code : 'EXECUTION_FAILED', message: 'Automation task failed' };
  }

  // Common scalar validation + normalization shared by safeRunDto (detail)
  // and safeRunSummaryDto (history list) so the two forms cannot drift.
  // WMM-20261212-01 (фикс B): retriedFrom:null from the runtime create/retry
  // dto() is accepted — provenance stays key-absent unless it is a real UUID.
  function runScalarFields(body) {
    if (typeof body.runId !== 'string' || !RUN_UUID_RE.test(body.runId)
      || typeof body.projectId !== 'string' || !cataloguePolicy.isValidProjectId(body.projectId)
      || typeof body.profileId !== 'string' || !profileValidation.isValidProfileId(body.profileId)
      || !RUN_DTO_STATUSES.includes(body.status)) return null;
    if (body.retriedFrom !== undefined && body.retriedFrom !== null
      && (typeof body.retriedFrom !== 'string' || !RUN_UUID_RE.test(body.retriedFrom))) return null;
    if (body.maxParallel !== undefined && body.maxParallel !== null) {
      if (typeof body.maxParallel !== 'number' || !Number.isInteger(body.maxParallel) || body.maxParallel < 1 || body.maxParallel > MAX_PARALLEL_LIMIT) return null;
    }
    const failure = normalizeRunFailure(body.failure);
    return {
      runId: body.runId, projectId: body.projectId, profileId: body.profileId,
      maxParallel: typeof body.maxParallel === 'number' ? body.maxParallel : null,
      status: body.status, createdAt: body.createdAt || null, startedAt: body.startedAt || null,
      completedAt: body.completedAt || null,
      ...(failure ? { failure } : {}),
      // WMM-20261015-01: retriedFrom is present only when the run is a retry
      // (non-null provenance). A plain run keeps the original DTO shape.
      ...(body.retriedFrom ? { retriedFrom: body.retriedFrom } : {}),
    };
  }

  function safeRunDto(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const keys = ['runId', 'projectId', 'profileId', 'maxParallel', 'status', 'createdAt', 'startedAt', 'completedAt', 'tasks', 'failure', 'retriedFrom'];
    if (Object.keys(body).some((key) => !keys.includes(key))) return null;
    const core = runScalarFields(body);
    if (!core) return null;
    if (body.tasks !== undefined) {
      if (!Array.isArray(body.tasks)) return null;
      for (const t of body.tasks) {
        if (!t || typeof t !== 'object' || Array.isArray(t)) return null;
        const tk = Object.keys(t);
        if (tk.some((k) => !['taskId', 'profileId', 'status', 'exitCode', 'createdAt', 'startedAt', 'completedAt', 'failure'].includes(k))) return null;
        if (typeof t.taskId !== 'string' || !RUN_UUID_RE.test(t.taskId)) return null;
        if (typeof t.profileId !== 'string' || !profileValidation.isValidProfileId(t.profileId)) return null;
        // Task statuses are a subset of run statuses (internal: waiting_lease,
        // starting_browser, cancelling) — only the public subset is relayed.
        if (!['queued', 'running', 'completed', 'failed', 'cancelled', 'timed_out'].includes(t.status)) return null;
      }
    }
    return { ...core, tasks: body.tasks || [] };
  }

  // WMM-20261212-01: history list item — the same validation as safeRunDto
  // without the per-task array (list rows carry no tasks by contract).
  function safeRunSummaryDto(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const keys = ['runId', 'projectId', 'profileId', 'maxParallel', 'status', 'createdAt', 'startedAt', 'completedAt', 'failure', 'retriedFrom'];
    if (Object.keys(body).some((key) => !keys.includes(key))) return null;
    return runScalarFields(body);
  }

  function rejectRunQuery(req) {
    if (req.query && Object.keys(req.query).length) throw Object.assign(new Error('query'), { code: 'INVALID_RUN_INPUT' });
  }

  // WMM-20261212-01: strict list query — exactly limit/offset, canonical
  // unsigned integers inside the same bounds the gateway path-encodes.
  // Returns validated values; anything else is INVALID_RUN_INPUT (400).
  function parseRunListQuery(req) {
    const q = req.query || {};
    if (Object.keys(q).some((key) => key !== 'limit' && key !== 'offset')) {
      throw Object.assign(new Error('query'), { code: 'INVALID_RUN_INPUT' });
    }
    const parse = (raw, fallback, min, max) => {
      if (raw === undefined) return fallback;
      if (typeof raw !== 'string' || !/^(?:0|[1-9]\d*)$/.test(raw)) {
        throw Object.assign(new Error('query'), { code: 'INVALID_RUN_INPUT' });
      }
      const n = Number(raw);
      if (n < min || n > max) throw Object.assign(new Error('query'), { code: 'INVALID_RUN_INPUT' });
      return n;
    };
    return { limit: parse(q.limit, 20, 1, 100), offset: parse(q.offset, 0, 0, 999999) };
  }

  // Upstream runtime bodies carry flat stable codes ({ error, code }); legacy
  // ApiError bodies nest under error.code. Accept either shape, never relay.
  function upstreamRunCode(err) {
    const body = err && err.upstreamBody;
    if (!body || typeof body !== 'object') return null;
    if (typeof body.code === 'string') return body.code;
    const nested = body.error;
    if (nested && typeof nested === 'object' && typeof nested.code === 'string') return nested.code;
    return null;
  }

  function sendRunError(res, err) {
    const code = err && err.code;
    if (code === 'MANUAL_QUOTA_EXCEEDED') {
      return res.status(409).json({ error: { code, message: 'Manual run quota exceeded', ...(err.details ? { details: err.details } : {}) } });
    }
    if (code === 'SCHEDULED_QUOTA_EXCEEDED') {
      return res.status(409).json({ error: { code, message: 'Scheduled run quota exceeded', ...(err.details ? { details: err.details } : {}) } });
    }
    if (code === 'DISPATCH_BUSY') {
      return res.status(429).json({ error: { code, message: 'No free dispatch slots', ...(err.details ? { details: err.details } : {}) } });
    }
    if (code === 'DISPATCH_PAUSED_OVERLOAD') {
      return res.status(503).json({ error: { code, message: 'Dispatch paused: host overloaded' } });
    }
    const map = {
      INVALID_RUN_INPUT: [400, 'Invalid run input'], PROJECT_NOT_FOUND: [404, 'Project not found'],
      PROJECT_NOT_ENABLED: [409, 'Project is not enabled'],
      PROJECT_SOURCE_CHANGED: [409, 'Automation source changed'],
      PROJECT_UNAVAILABLE: [409, 'Automation source is unavailable'],
      PROFILE_NOT_FOUND: [404, 'Profile not found'],
      PROFILE_BUSY: [409, 'Profile is busy'], RUN_NOT_FOUND: [404, 'Run not found'],
      RUN_CONFLICT: [409, 'Run conflict'], RUNTIME_NOT_READY: [409, 'Runtime is not running'],
      RUN_LOG_UNAVAILABLE: [503, 'Run log is unavailable'],
      // WMM-20261015-01: retry-specific codes (1:1 with runtime stable codes).
      NO_RETRYABLE_TASKS: [409, 'Run has no failed or timed-out tasks to retry'],
      RETRY_PROFILE_MISSING: [409, 'Retry profile no longer exists'],
      RUN_NOT_RETRYABLE: [409, 'Run is not in a retryable terminal state'],
    };
    // WMM-20261011-04: genuinely unknown upstream failures stay 503 — the
    // upstream is truly unreachable/undecodable from CP. Unknown LOCAL codes
    // are server bugs and map to 500, not 503.
    if (code === 'RUNTIME_UPSTREAM') {
      return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
    }
    const result = map[code] || (code === 'RUNTIME_UNAVAILABLE'
      ? [503, 'Runtime service is unavailable']
      : [500, 'Internal error']);
    return res.status(result[0]).json({ error: { code: code && map[code] ? code : (result[0] === 503 ? 'RUNTIME_UNAVAILABLE' : 'INTERNAL_ERROR'), message: result[1] } });
  }

  function runContext(req, res) {
    const ctx = profileContext(req, res);
    return ctx;
  }

  // WMM-20261007-01 §4.1: live manual-run accounting for the host-arbiter
  // gate. Own live runs come from the session runtime (fail-closed when the
  // runtime is unreachable — preflight/proxy need it anyway). Other users'
  // live runs are summed best-effort over running runtimes; a down runtime
  // contributes 0 (its executor holds nothing while down).
  async function liveManualRuns(target) {
    const upstream = await automationRequest({ ...target, op: 'countActiveRuns' });
    if (!upstream.body || typeof upstream.body.active !== 'number') {
      throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
    }
    return upstream.body.active;
  }
  async function otherUsersLiveManuals(database, exceptUserId) {
    if (!runtimeAuthKey) return 0;
    const { deriveRuntimeApiToken } = require('../runtime-auth');
    const { runtimeAliasForUser } = require('./user-ids');
    let entries = [];
    try {
      entries = require('./registry').listEntries(database);
    } catch { return 0; }
    let sum = 0;
    for (const e of entries) {
      if (!e || e.user_id === exceptUserId || e.state !== 'running') continue;
      try {
        const upstream = await automationRequest({
          bearerToken: deriveRuntimeApiToken(e.user_id, runtimeAuthKey),
          host: runtimeAliasForUser(e.user_id),
          op: 'countActiveRuns',
        });
        if (upstream.body && typeof upstream.body.active === 'number') sum += upstream.body.active;
      } catch { /* down runtime contributes 0 */ }
    }
    return sum;
  }

  router.post('/runs', requireSession, requireCsrf, async (req, res) => {
    const ctx = runContext(req, res); if (!ctx) return;
    try {
      rejectRunQuery(req);
      const { profileId, profileIds, maxParallel } = req.body || {};
      const isMulti = Array.isArray(profileIds);
      const isLegacy = typeof profileId === 'string' && !isMulti;
      if (!isMulti && !isLegacy) throw Object.assign(new Error('invalid'), { code: 'INVALID_RUN_INPUT' });
      if (typeof req.body !== 'object' || Array.isArray(req.body)) throw Object.assign(new Error('invalid'), { code: 'INVALID_RUN_INPUT' });
      const keys = Object.keys(req.body);
      if (isMulti) {
        // The manifest snapshot is always resolved server-side via
        // runSnapshot(); a client-supplied snapshot is never accepted.
        const extra = keys.filter((k) => !['projectId', 'profileIds', 'maxParallel'].includes(k));
        if (extra.length > 0) throw Object.assign(new Error('invalid'), { code: 'INVALID_RUN_INPUT' });
      } else {
        const extra = keys.filter((k) => !['projectId', 'profileId'].includes(k));
        if (extra.length > 0) throw Object.assign(new Error('invalid'), { code: 'INVALID_RUN_INPUT' });
      }
      if (typeof req.body.projectId !== 'string' || !cataloguePolicy.isValidProjectId(req.body.projectId)) throw Object.assign(new Error('invalid'), { code: 'INVALID_RUN_INPUT' });
      const runProfiles = isMulti ? profileIds : [profileId];
      if (!isMulti && !profileValidation.isValidProfileId(profileId)) throw Object.assign(new Error('invalid'), { code: 'INVALID_RUN_INPUT' });
      if (isMulti) {
        if (runProfiles.length < 1 || runProfiles.length > MAX_TASKS_PER_RUN) throw Object.assign(new Error('invalid'), { code: 'INVALID_RUN_INPUT' });
        const uniq = new Set();
        for (const pid of runProfiles) {
          if (typeof pid !== 'string' || !profileValidation.isValidProfileId(pid) || uniq.has(pid)) {
            throw Object.assign(new Error('invalid'), { code: 'INVALID_RUN_INPUT' });
          }
          uniq.add(pid);
        }
      }
      let clampedParallel;
      if (maxParallel === undefined || maxParallel === null) {
        clampedParallel = DEFAULT_MAX_PARALLEL;
      } else {
        const n = Number(maxParallel);
        // Per §4.1: invalid hint (< 1, non-integer) is rejected; values above
        // the server cap are clamped, not rejected.
        if (!Number.isInteger(n) || n < 1) throw Object.assign(new Error('invalid'), { code: 'INVALID_RUN_INPUT' });
        clampedParallel = Math.min(n, MAX_PARALLEL_LIMIT);
      }
      const snapshotResult = buildSnapshot(req.body.projectId, {
        catalogueRoot: catalogueConfig().catalogueRoot,
        policyPath: catalogueConfig().policyPath,
        requireEnabled: true,
      });
      // WMM-20260930-04: preflight every profile — stable 404 for absent, no run record.
      for (const pid of runProfiles) {
        await profileRequest({ ...ctx.target, op: 'getProfile', profileId: pid });
      }
      // WMM-20261007-01 §4.1: manual runs require a host-arbiter grant
      // (manual_limit default 1), counted LIVE — active scheduled grants +
      // live manual runs. Terminal runs hold nothing, so sequential runs by
      // one user are never serialized by the gate. No grant => no executor
      // submission.
      try {
        const arbiter = require('./scheduler-arbiter');
        const database = db();
        const limits = arbiter.getUserLimits(database, ctx.userId) || { manualLimit: 1, scheduledLimit: 1 };
        const ownActive = await liveManualRuns(ctx.target);
        const globalActive = arbiter.countActiveGlobalGrants(database)
          + ownActive
          + await otherUsersLiveManuals(database, ctx.userId);
        arbiter.evaluateManualGate({
          ownActive,
          globalActive,
          manualLimit: limits.manualLimit || 1,
          maxConcurrent: arbiter.getMaxConcurrentRuntimes(database),
          loadOpen: arbiter.isHostLoadGateOpen(),
        });
      } catch (gateErr) {
        return sendRunError(res, gateErr);
      }
      const body = isMulti
        ? { snapshot: snapshotResult, profileIds: runProfiles, maxParallel: clampedParallel }
        : { snapshot: snapshotResult, profileId: profileId };
      const upstream = await automationRequest({ ...ctx.target, op: 'createRun', body });
      const dto = safeRunDto(upstream.body); if (!dto) throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('automation_run_create', { userId: ctx.userId, correlation: ctx.correlation, result: 'accepted' });
      return res.status(201).json(dto);
    } catch (err) {
      if (err && err.code === 'RUNTIME_UPSTREAM') {
        const upstreamCode = upstreamRunCode(err);
        if (err.upstreamStatus === 400) err.code = 'INVALID_RUN_INPUT';
        else if (err.upstreamStatus === 404) err.code = 'PROFILE_NOT_FOUND';
        else if (err.upstreamStatus === 409) {
          err.code = upstreamCode === 'PROFILE_BUSY' ? 'PROFILE_BUSY'
            : upstreamCode === 'PROJECT_SOURCE_CHANGED' ? 'PROJECT_SOURCE_CHANGED'
              : upstreamCode === 'PROJECT_UNAVAILABLE' ? 'PROJECT_UNAVAILABLE'
                : 'RUN_CONFLICT';
        }
      }
      return sendRunError(res, err);
    }
  });

  // WMM-20261212-01: bounded runs history (TS §18.2 list, §25.7 pagination).
  // Server-side total is the first one the GUI consumes (Proxies paginates
  // client-side); every item passes the shared list serializer — never tasks.
  router.get('/runs', requireSession, async (req, res) => {
    const ctx = runContext(req, res); if (!ctx) return;
    try {
      const { limit, offset } = parseRunListQuery(req);
      const upstream = await automationRequest({ ...ctx.target, op: 'listRuns', limit, offset });
      const body = upstream && upstream.body;
      if (!body || !Array.isArray(body.runs) || !Number.isInteger(body.total)) {
        throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      }
      const runs = [];
      for (const item of body.runs) {
        const dto = safeRunSummaryDto(item);
        if (!dto) throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
        runs.push(dto);
      }
      return res.json({ runs, total: body.total });
    } catch (err) {
      return sendRunError(res, err);
    }
  });

  async function proxyRun(req, res, op, text = false) {
    const ctx = runContext(req, res); if (!ctx) return;
    try {
      rejectRunQuery(req);
      const runId = String(req.params.runId || '');
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(runId)) throw Object.assign(new Error('invalid'), { code: 'INVALID_RUN_INPUT' });
      if (op === 'cancelRun' && (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length)) throw Object.assign(new Error('invalid'), { code: 'INVALID_RUN_INPUT' });
      if (op === 'retryRun' && (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length)) throw Object.assign(new Error('invalid'), { code: 'INVALID_RUN_INPUT' });
      const upstream = await automationRequest({ ...ctx.target, op, runId, ...(op === 'cancelRun' || op === 'retryRun' ? { body: {} } : {}) });
      if (text) { res.setHeader('Content-Type', 'text/plain; charset=utf-8'); return res.send(typeof upstream.body === 'string' ? upstream.body : ''); }
      const dto = safeRunDto(upstream.body); if (!dto) throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      // WMM-20261015-01: retry creates a new resource → 201, like POST /runs.
      return res.status(op === 'retryRun' ? 201 : 200).json(dto);
    } catch (err) {
      if (err && err.code === 'RUNTIME_UPSTREAM') {
        const upstreamCode = upstreamRunCode(err);
        if (err.upstreamStatus === 404) err.code = 'RUN_NOT_FOUND';
        else if (err.upstreamStatus === 400) err.code = 'INVALID_RUN_INPUT';
        else if (err.upstreamStatus === 409) {
          err.code = upstreamCode === 'PROFILE_BUSY' ? 'PROFILE_BUSY'
            : upstreamCode === 'PROJECT_SOURCE_CHANGED' ? 'PROJECT_SOURCE_CHANGED'
              : upstreamCode === 'PROJECT_UNAVAILABLE' ? 'PROJECT_UNAVAILABLE'
                : upstreamCode === 'NO_RETRYABLE_TASKS' ? 'NO_RETRYABLE_TASKS'
                  : upstreamCode === 'RETRY_PROFILE_MISSING' ? 'RETRY_PROFILE_MISSING'
                    : upstreamCode === 'RUN_NOT_RETRYABLE' ? 'RUN_NOT_RETRYABLE'
                      : 'RUN_CONFLICT';
        } else if (err.upstreamStatus === 503 && upstreamCode === 'RUN_LOG_UNAVAILABLE') {
          err.code = 'RUN_LOG_UNAVAILABLE';
        }
      }
      return sendRunError(res, err);
    }
  }
  router.get('/runs/:runId', requireSession, (req, res) => proxyRun(req, res, 'getRun'));
  router.post('/runs/:runId/cancel', requireSession, requireCsrf, (req, res) => proxyRun(req, res, 'cancelRun'));
  // WMM-20261015-01: retry of a terminal run's failed/timed_out tasks.
  // proxyRun pattern (session + CSRF, empty body, 1:1 code mapping below).
  // Non-idempotent: repeat POST creates another new run (documented).
  router.post('/runs/:runId/retry', requireSession, requireCsrf, (req, res) => proxyRun(req, res, 'retryRun'));
  router.get('/runs/:runId/log', requireSession, (req, res) => proxyRun(req, res, 'getRunLog', true));

  // --- Scheduler v1 public API (WMM-20261007-01 §4.2) ----------------------
  // Session-owner runtime only, via the fixed scheduler gateway ops. Safe
  // DTOs only (ids/names/times/statuses); never paths/ports/argv/CDP.
  // Missed-policy is skip|run_once (one bounded compensation); retry is
  // transient-only at the runtime layer. Idempotency: UNIQUE(schedule,
  // plannedStartAt) enforced in the runtime DB.
  const SCHED_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  function safeScheduleDto(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const keys = ['id', 'projectName', 'profileId', 'timeOfDay', 'daysOfWeek', 'timezone', 'isActive', 'nextFireAt', 'lastFireAt', 'createdAt', 'updatedAt', 'cronExpr', 'missedPolicy'];
    if (Object.keys(body).some((k) => !keys.includes(k))) return null;
    if (typeof body.id !== 'string' || !SCHED_UUID_RE.test(body.id)) return null;
    if (typeof body.projectName !== 'string' || !body.projectName) return null;
    if (body.profileId !== null && body.profileId !== undefined && (typeof body.profileId !== 'string' || !SCHED_UUID_RE.test(body.profileId))) return null;
    if (body.cronExpr !== undefined && body.cronExpr !== null && typeof body.cronExpr !== 'string') return null;
    if (body.missedPolicy !== undefined && body.missedPolicy !== 'skip' && body.missedPolicy !== 'run_once') return null;
    return {
      id: body.id, projectName: body.projectName, profileId: body.profileId || null,
      cronExpr: body.cronExpr || null,
      timeOfDay: body.timeOfDay, daysOfWeek: body.daysOfWeek, timezone: body.timezone || 'UTC',
      isActive: !!body.isActive, missedPolicy: body.missedPolicy || 'skip',
      nextFireAt: body.nextFireAt || null, lastFireAt: body.lastFireAt || null,
      createdAt: body.createdAt || null, updatedAt: body.updatedAt || null,
    };
  }
  function safeOccurrenceDto(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const keys = ['id', 'scheduleId', 'projectName', 'profileId', 'status', 'plannedStartAt', 'scheduledFor', 'grantId', 'grantedAt', 'runId', 'attemptCount', 'errorCode', 'createdAt', 'updatedAt'];
    if (Object.keys(body).some((k) => !keys.includes(k))) return null;
    if (typeof body.id !== 'string' || !SCHED_UUID_RE.test(body.id)) return null;
    if (!['pending', 'offered', 'granted', 'executing', 'completed', 'failed', 'cancelled', 'skipped'].includes(body.status)) return null;
    return { ...body };
  }
  function sendScheduleError(res, err) {
    const code = err && err.code;
    if (err && err.code === 'RUNTIME_UPSTREAM') {
      const nested = err.upstreamBody;
      const upstreamCode = (nested && (nested.code || (nested.error && nested.error.code))) || null;
      if (err.upstreamStatus === 400) return res.status(400).json({ error: { code: 'INVALID_SCHEDULE_INPUT', message: 'Invalid schedule input' } });
      if (err.upstreamStatus === 404) {
        // WMM-20261010-02: upstream runtime scan-gate refused an unknown
        // project (defense in depth — CP validation ran first).
        if (upstreamCode === 'PROJECT_NOT_FOUND') return res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: 'Project not found' } });
        return res.status(404).json({ error: { code: 'SCHEDULE_NOT_FOUND', message: 'Schedule not found' } });
      }
      if (err.upstreamStatus === 409) {
        // WMM-20261010-02: passthrough of the new create-time project codes
        // from the runtime scan-gate (defense in depth — CP validation ran
        // first; this catches catalogue drift between CP and runtime).
        if (upstreamCode === 'PROJECT_UNAVAILABLE') return res.status(409).json({ error: { code: 'PROJECT_UNAVAILABLE', message: 'Automation source is unavailable' } });
        if (upstreamCode === 'SCHEDULE_CONFLICT') return res.status(409).json({ error: { code: 'SCHEDULE_CONFLICT', message: 'Schedule conflict' } });
        return res.status(409).json({ error: { code: 'SCHEDULE_CONFLICT', message: 'Schedule conflict' } });
      }
    }
    if (code === 'INVALID_SCHEDULE_INPUT') return res.status(400).json({ error: { code, message: 'Invalid schedule input' } });
    if (code === 'SCHEDULE_NOT_FOUND') return res.status(404).json({ error: { code, message: 'Schedule not found' } });
    if (code === 'SCHEDULE_CONFLICT') return res.status(409).json({ error: { code, message: 'Schedule conflict' } });
    const result = sendRunError(res, err);
    return result;
  }
  async function proxySchedule(req, res, op) {
    const ctx = runContext(req, res); if (!ctx) return;
    try {
      if (req.query && Object.keys(req.query).length) throw Object.assign(new Error('query'), { code: 'INVALID_SCHEDULE_INPUT' });
      const { requestSchedulerRuntime } = require('./runtime-gateway');
      const invoke = withLoopback(options.schedulerRequest || requestSchedulerRuntime).bind(null);
      let upstream;
      if (op === 'listSchedules') {
        upstream = await invoke({ ...ctx.target, op });
        if (!upstream.body || !Array.isArray(upstream.body.items)) throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
        const items = upstream.body.items.map(safeScheduleDto).filter(Boolean);
        if (items.length !== upstream.body.items.length) throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
        return res.json({ items });
      }
      if (op === 'createSchedule') {
        const b = req.body || {};
        const allowed = ['projectName', 'profileId', 'timeOfDay', 'daysOfWeek', 'timezone', 'isActive', 'cronExpr', 'missedPolicy'];
        if (typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => !allowed.includes(k))) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
        if (typeof b.projectName !== 'string' || !b.projectName.trim() || b.projectName.length > 128) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
        if (typeof b.profileId !== 'string' || !SCHED_UUID_RE.test(b.profileId)) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
        if (b.missedPolicy !== undefined && b.missedPolicy !== 'skip' && b.missedPolicy !== 'run_once') throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
        // WMM-20261011-02: single-mode contract (cron XOR weekly) — CP holds
        // its own copy of validation (fail-fast before proxying; runtime
        // re-validates as defense, like projectName in 10-02).
        // WMM-20261011-03: cronExpr:null is NOT a mode value — it means the
        // key is absent (null = clear/reset, same as PATCH and preview).
        // Effective cron presence: key present && value !== undefined && value !== null.
        const hasCron = b.cronExpr !== undefined && b.cronExpr !== null;
        if (hasCron) {
          if (b.timeOfDay !== undefined || b.daysOfWeek !== undefined) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
          if (typeof b.cronExpr !== 'string' || !b.cronExpr.trim() || b.cronExpr.length > 64) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
        } else {
          if (typeof b.timeOfDay !== 'string' || !/^([01]\d|2[0-3]):([0-5]\d)$/.test(b.timeOfDay)) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
          if (!Array.isArray(b.daysOfWeek) || !b.daysOfWeek.length) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
        }
        if (b.timezone !== undefined && (typeof b.timezone !== 'string' || !b.timezone.length || b.timezone.length > 64)) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
        if (hasCron) {
          // Grammar + never-fires (<=366d) in the schedule's wall clock —
          // same engine check as the runtime (fail-fast without the round trip).
          try {
            const { parseCron, nextCronMatch } = require('../scheduler/scheduler-v1');
            const tz = typeof b.timezone === 'string' && b.timezone ? b.timezone : 'UTC';
            const cron = parseCron(b.cronExpr.trim(), tz);
            if (!nextCronMatch(cron, new Date(), 366)) throw Object.assign(new Error('never fires'), { code: 'INVALID_SCHEDULE_INPUT' });
          } catch (e) {
            if (e.code === 'INVALID_SCHEDULE_INPUT') throw e;
            throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
          }
        }
        // WMM-20261010-02: create-time project gate — same policy-gated
        // snapshot resolution as the manual path (:1458-1462), so the
        // scheduled path gets byte-identical codes (PROJECT_NOT_FOUND 404,
        // PROJECT_NOT_ENABLED 409, PROJECT_UNAVAILABLE 409). The snapshot is
        // discarded: validation only, execution remains the tick's concern.
        buildSnapshot(b.projectName, {
          catalogueRoot: catalogueConfig().catalogueRoot,
          policyPath: catalogueConfig().policyPath,
          requireEnabled: true,
        });
        upstream = await invoke({ ...ctx.target, op, body: b });
        const dto = safeScheduleDto(upstream.body); if (!dto) throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
        audit('schedule_create', { userId: ctx.userId, correlation: ctx.correlation, result: 'accepted' });
        return res.status(201).json(dto);
      }
      const scheduleId = String(req.params.scheduleId || req.params.id || '');
      if (!SCHED_UUID_RE.test(scheduleId)) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
      if (op === 'getSchedule') {
        upstream = await invoke({ ...ctx.target, op, scheduleId });
        const dto = safeScheduleDto(upstream.body); if (!dto) throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
        return res.json(dto);
      }
      if (op === 'patchSchedule') {
        const b = req.body || {};
        const allowed = ['timeOfDay', 'daysOfWeek', 'timezone', 'isActive', 'cronExpr', 'missedPolicy'];
        if (typeof b !== 'object' || Array.isArray(b) || !Object.keys(b).length || Object.keys(b).some((k) => !allowed.includes(k))) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
        if (b.missedPolicy !== undefined && b.missedPolicy !== 'skip' && b.missedPolicy !== 'run_once') throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
        // WMM-20261011-02: cronExpr in patch — string (set/switch) or null
        // (clear back to weekly). Same grammar + never-fires fail-fast.
        if (b.cronExpr !== undefined && b.cronExpr !== null) {
          if (typeof b.cronExpr !== 'string' || !b.cronExpr.trim() || b.cronExpr.length > 64) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
          // WMM-20261011-02 review: mixed patch (cron expr + weekly fields)
          // is ambiguous — 400. Legal switch: cronExpr:null + weekly (to
          // weekly) or cronExpr alone (to cron).
          if (b.timeOfDay !== undefined || b.daysOfWeek !== undefined) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
          try {
            const { parseCron, nextCronMatch } = require('../scheduler/scheduler-v1');
            const tz = typeof b.timezone === 'string' && b.timezone ? b.timezone : 'UTC';
            const cron = parseCron(b.cronExpr.trim(), tz);
            if (!nextCronMatch(cron, new Date(), 366)) throw Object.assign(new Error('never fires'), { code: 'INVALID_SCHEDULE_INPUT' });
          } catch (e) {
            if (e.code === 'INVALID_SCHEDULE_INPUT') throw e;
            throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
          }
        }
        if (b.timezone !== undefined && (typeof b.timezone !== 'string' || !b.timezone.length || b.timezone.length > 64)) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
        upstream = await invoke({ ...ctx.target, op, scheduleId, body: b });
        const dto = safeScheduleDto(upstream.body); if (!dto) throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
        return res.json(dto);
      }
      if (op === 'deleteSchedule') {
        await invoke({ ...ctx.target, op, scheduleId });
        return res.json({ status: 'deleted' });
      }
      if (op === 'listOccurrences') {
        upstream = await invoke({ ...ctx.target, op, scheduleId });
        if (!upstream.body || !Array.isArray(upstream.body.items)) throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
        const items = upstream.body.items.map(safeOccurrenceDto).filter(Boolean);
        if (items.length !== upstream.body.items.length) throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
        return res.json({ items });
      }
      if (op === 'runNow') {
        if (req.body && (typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length)) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
        upstream = await invoke({ ...ctx.target, op, scheduleId, body: {} });
        const dto = safeOccurrenceDto(upstream.body); if (!dto) throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
        return res.status(201).json(dto);
      }
      throw Object.assign(new Error('unknown'), { code: 'INVALID_SCHEDULE_INPUT' });
    } catch (err) {
      return sendScheduleError(res, err);
    }
  }
  router.get('/schedules', requireSession, (req, res) => proxySchedule(req, res, 'listSchedules'));
  router.post('/schedules', requireSession, requireCsrf, (req, res) => proxySchedule(req, res, 'createSchedule'));
  router.get('/schedules/:scheduleId', requireSession, (req, res) => proxySchedule(req, res, 'getSchedule'));
  router.patch('/schedules/:scheduleId', requireSession, requireCsrf, (req, res) => proxySchedule(req, res, 'patchSchedule'));
  router.delete('/schedules/:scheduleId', requireSession, requireCsrf, (req, res) => proxySchedule(req, res, 'deleteSchedule'));
  router.get('/schedules/:scheduleId/occurrences', requireSession, (req, res) => proxySchedule(req, res, 'listOccurrences'));
  router.post('/schedules/:scheduleId/run-now', requireSession, requireCsrf, (req, res) => proxySchedule(req, res, 'runNow'));

  // WMM-20261011-02 §4.3: CP-local schedule preview — the next fire
  // instants for a not-yet-saved schedule, computed by the same engine the
  // runtime uses. No DB, catalogue, grants or runtime contact: pure
  // function of (mode, timezone). Same requireSession as the rest of the
  // scheduler API (no auth model change).
  router.post('/schedules/preview', requireSession, requireCsrf, async (req, res) => {
    const ctx = runContext(req, res); if (!ctx) return;
    try {
      if (req.query && Object.keys(req.query).length) throw Object.assign(new Error('query'), { code: 'INVALID_SCHEDULE_INPUT' });
      const b = req.body || {};
      if (typeof b !== 'object' || Array.isArray(b)) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
      if (b.timezone !== undefined && (typeof b.timezone !== 'string' || !b.timezone.length || b.timezone.length > 64)) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
      const tz = typeof b.timezone === 'string' && b.timezone ? b.timezone : 'UTC';
      const hasCron = b.cronExpr !== undefined && b.cronExpr !== null;
      const hasWeekly = b.timeOfDay !== undefined || b.daysOfWeek !== undefined;
      if (hasCron === hasWeekly) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
      const { parseCron, nextCronMatch, computeNextFromTimeOfDay } = require('../scheduler/scheduler-v1');
      const fires = [];
      const PREVIEW_MAX = 5;
      const PREVIEW_WINDOW_DAYS = 366;
      if (hasCron) {
        if (typeof b.cronExpr !== 'string' || !b.cronExpr.trim() || b.cronExpr.length > 64) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
        let cron;
        try {
          cron = parseCron(b.cronExpr.trim(), tz);
        } catch {
          throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
        }
        let cursor = new Date();
        for (let i = 0; i < PREVIEW_MAX; i++) {
          const next = nextCronMatch(cron, cursor, PREVIEW_WINDOW_DAYS);
          if (!next) break;
          fires.push(next.toISOString());
          cursor = new Date(next.getTime() + 1000);
        }
      } else {
        if (typeof b.timeOfDay !== 'string' || !/^([01]\d|2[0-3]):([0-5]\d)$/.test(b.timeOfDay)) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
        if (!Array.isArray(b.daysOfWeek) || !b.daysOfWeek.length || b.daysOfWeek.length > 7
          || new Set(b.daysOfWeek).size !== b.daysOfWeek.length
          || b.daysOfWeek.some((x) => !Number.isInteger(x) || x < 0 || x > 6)) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
        let cursor = new Date();
        for (let i = 0; i < PREVIEW_MAX; i++) {
          const next = computeNextFromTimeOfDay(cursor, b.timeOfDay, b.daysOfWeek, tz);
          if (!next) break;
          fires.push(next.toISOString());
          cursor = new Date(next.getTime() + 60000);
        }
      }
      // WMM-20261011-02 §14 open question 2: single flag choice — fires is
      // empty for rare-but-valid schedules (e.g. Feb 29 outside the window);
      // truncated=true means the list was capped at PREVIEW_MAX (there are
      // at least PREVIEW_MAX fires; the window is NOT exhausted).
      return res.json({ fires, truncated: fires.length === PREVIEW_MAX });
    } catch (err) {
      return sendScheduleError(res, err);
    }
  });
  router.post('/occurrences/:occurrenceId/cancel', requireSession, requireCsrf, async (req, res) => {
    const ctx = runContext(req, res); if (!ctx) return;
    try {
      if (req.query && Object.keys(req.query).length) throw Object.assign(new Error('query'), { code: 'INVALID_SCHEDULE_INPUT' });
      const occurrenceId = String(req.params.occurrenceId || '');
      if (!SCHED_UUID_RE.test(occurrenceId)) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
      if (req.body && (typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length)) throw Object.assign(new Error('invalid'), { code: 'INVALID_SCHEDULE_INPUT' });
      const { requestSchedulerRuntime } = require('./runtime-gateway');
      const invoke = withLoopback(options.schedulerRequest || requestSchedulerRuntime).bind(null);
      const upstream = await invoke({ ...ctx.target, op: 'cancelOccurrence', occurrenceId, body: {} });
      const dto = safeOccurrenceDto(upstream.body); if (!dto) throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      return res.json(dto);
    } catch (err) {
      return sendScheduleError(res, err);
    }
  });

  // --- Trusted automation catalogue policy (WMM-20260929-01 §4.3) --------
  // Three literal control-plane operations. No runtime/provisioner contact,
  // no filesystem path/URL/command/executable in any request field.
  function catalogueConfig() {
    if (options.catalogue) {
      return {
        catalogueRoot: options.catalogue.catalogueRoot,
        policyPath: options.catalogue.policyPath,
      };
    }
    return {
      catalogueRoot: cataloguePolicy.getCatalogueRoot(process.env),
      policyPath: cataloguePolicy.getPolicyPath(process.env),
    };
  }

  function sendCatalogueError(res, err, { userId, correlation, action }) {
    if (err && (err.code === 'INVALID_CATALOGUE_INPUT' || err.code === 'INVALID_PROJECT_ID'
      || err.code === 'DUPLICATE_PROJECT_ID' || err.code === 'INVALID_PROJECT')) {
      audit(action, { userId, correlation, result: 'invalid_input' });
      return res.status(400).json({ error: { code: err.code, message: 'Invalid catalogue input' } });
    }
    if (err && err.code === 'UNKNOWN_PROJECT') {
      audit(action, { userId, correlation, result: 'not_found' });
      return res.status(404).json({ error: { code: 'UNKNOWN_PROJECT', message: 'Unknown project' } });
    }
    if (err && err.code === 'POLICY_CONFLICT') {
      audit(action, { userId, correlation, result: 'conflict' });
      return res.status(409).json({ error: { code: 'POLICY_CONFLICT', message: 'Policy changed concurrently' } });
    }
    audit(action, { userId, correlation, result: 'unavailable' });
    return res.status(503).json({ error: { code: 'CATALOGUE_UNAVAILABLE', message: 'Catalogue service is unavailable' } });
  }

  function rejectCatalogueQuery(req) {
    if (req.query && Object.keys(req.query).length > 0) throw cataloguePolicy.invalidCatalogueInput('Query parameters are not accepted');
  }

  router.get('/projects', requireSession, async (req, res) => {
    const userId = req.cpUser.user_id;
    const correlation = correlationId();
    try {
      rejectCatalogueQuery(req);
    } catch (err) {
      return sendCatalogueError(res, err, { userId, correlation, action: 'catalogue_list' });
    }
    let cfg;
    try {
      cfg = catalogueConfig();
    } catch (err) {
      return sendCatalogueError(res, err, { userId, correlation, action: 'catalogue_list' });
    }
    try {
      const records = cataloguePolicy.scanCatalogue(cfg.catalogueRoot);
      const validSet = new Set([...records.values()].filter((r) => r.valid).map((r) => r.projectId));
      const policy = cataloguePolicy.readPolicy(cfg.policyPath, validSet);
      const out = [];
      for (const id of policy.enabledIds) {
        const rec = records.get(id);
        if (rec && rec.valid && rec.manifest) {
          const dto = cataloguePolicy.serializePublic(rec.manifest);
          if (dto) out.push(dto);
        }
      }
      audit('catalogue_list', { userId, correlation, result: 'ok' });
      return res.json(out);
    } catch {
      return sendCatalogueError(res, { code: 'CATALOGUE_UNAVAILABLE' }, { userId, correlation, action: 'catalogue_list' });
    }
  });

  router.get('/operator/projects', requireSession, async (req, res) => {
    if (req.cpUser.role !== 'admin') {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Administrator access required' } });
    }
    const userId = req.cpUser.user_id;
    const correlation = correlationId();
    try {
      rejectCatalogueQuery(req);
    } catch (err) {
      return sendCatalogueError(res, err, { userId, correlation, action: 'catalogue_operator_list' });
    }
    let cfg;
    try {
      cfg = catalogueConfig();
    } catch (err) {
      return sendCatalogueError(res, err, { userId, correlation, action: 'catalogue_operator_list' });
    }
    try {
      const records = cataloguePolicy.scanCatalogue(cfg.catalogueRoot);
      const validSet = new Set([...records.values()].filter((r) => r.valid).map((r) => r.projectId));
      const policy = cataloguePolicy.readPolicy(cfg.policyPath, validSet);
      const enabledSet = new Set(policy.enabledIds);
      const projects = [...records.values()]
        .sort((a, b) => (a.projectId < b.projectId ? -1 : 1))
        .map((r) => cataloguePolicy.serializeOperatorRecord(r, enabledSet.has(r.projectId)));
      audit('catalogue_operator_list', { userId, correlation, result: 'ok' });
      return res.json({ projects, enabled: policy.enabledIds, revision: policy.revision, malformed: policy.malformed });
    } catch {
      return sendCatalogueError(res, { code: 'CATALOGUE_UNAVAILABLE' }, { userId, correlation, action: 'catalogue_operator_list' });
    }
  });

  router.put('/operator/projects/enabled', requireSession, requireCsrf, async (req, res) => {
    if (req.cpUser.role !== 'admin') {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Administrator access required' } });
    }
    const userId = req.cpUser.user_id;
    const correlation = correlationId();
    try {
      rejectCatalogueQuery(req);
      if (cataloguePolicy.bodyByteSize(req.body) > cataloguePolicy.MAX_PUT_BODY_BYTES) {
        throw cataloguePolicy.invalidCatalogueInput('Body too large');
      }
    } catch (err) {
      return sendCatalogueError(res, err, { userId, correlation, action: 'catalogue_policy_update' });
    }
    let cfg;
    try {
      cfg = catalogueConfig();
    } catch (err) {
      return sendCatalogueError(res, err, { userId, correlation, action: 'catalogue_policy_update' });
    }
    const rawMatch = req.get('if-match');
    const expectedRevision = typeof rawMatch === 'string' && rawMatch.trim() !== '' ? rawMatch.trim().replace(/^"|"$/g, '') : undefined;
    try {
      const result = await cataloguePolicy.writePolicyQueued({
        catalogueRoot: cfg.catalogueRoot,
        policyPath: cfg.policyPath,
        body: req.body,
        expectedRevision,
      });
      audit('catalogue_policy_update', { userId, correlation, result: 'ok' });
      getLogger().info({ component: 'control-plane', enabledCount: result.enabledIds.length }, 'Catalogue policy updated');
      return res.json({ enabled: result.enabledIds, revision: result.revision });
    } catch (err) {
      return sendCatalogueError(res, err, { userId, correlation, action: 'catalogue_policy_update' });
    }
  });

  // --- Narrow operator endpoint (admin only, same deployment boundary) ------
  // WMM-20261006-01: full admin user management. Passwords never leave the
  // server except inbound; list/patch carry quota + status, never secrets or
  // host paths.
  router.get('/operator/users', requireSession, (req, res) => {
    if (req.cpUser.role !== 'admin') {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Administrator access required' } });
    }
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    try {
      const users = require('./users');
      const limit = req.query.limit !== undefined ? Number(req.query.limit) : 50;
      const offset = req.query.offset !== undefined ? Number(req.query.offset) : 0;
      const result = users.listUsers(database, { limit, offset });
      audit('operator_user_list', { userId: req.cpUser.user_id, correlation: correlationId(), result: 'ok' });
      return res.json(result);
    } catch {
      return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Operator action failed' } });
    }
  });

  router.post('/operator/users', requireSession, requireCsrf, (req, res) => {    if (req.cpUser.role !== 'admin') {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Administrator access required' } });
    }
    const { action, login, password, role, maxProfiles, manualLimit, scheduledLimit, userId } = req.body || {};
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    try {
      const users = require('./users');
      if (action === 'create') {
        const created = users.createUser(database, { login, password, role: role || 'user', maxProfiles, manualLimit, scheduledLimit });
        return res.status(201).json({ user: created });
      }
      if (action === 'disable') {
        const target = userId
          ? users.getUserById(database, String(userId))
          : (login ? users.getUserByLoginNorm(database, users.normalizeLogin(login)) : null);
        if (!target) return res.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } });
        const disabled = users.disableUser(database, { login: target.login_norm });
        streamTickets.revokeUserTickets(database, disabled.userId);
        if (streamRegistry && typeof streamRegistry.closeUser === 'function') {
          streamRegistry.closeUser(disabled.userId);
        }
        return res.json({ user: disabled });
      }
      if (action === 'enable') {
        if (!userId || typeof userId !== 'string') {
          return res.status(400).json({ error: { code: 'INVALID_USER_INPUT', message: 'userId is required' } });
        }
        const enabled = users.enableUser(database, { userId });
        return res.json({ user: enabled });
      }
      return res.status(400).json({ error: { code: 'INVALID_ACTION', message: "Action must be 'create', 'disable' or 'enable'" } });
    } catch (err) {
      if (err.code === 'LOGIN_CONFLICT') return res.status(409).json({ error: { code: 'LOGIN_CONFLICT', message: 'Login already exists' } });
      if (err.code === 'USER_NOT_FOUND') return res.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } });
      if (err.code === 'INVALID_LOGIN' || err.code === 'UNSAFE_PASSWORD' || err.code === 'INVALID_ROLE' || err.code === 'INVALID_MAX_PROFILES') {
        return res.status(400).json({ error: { code: err.code, message: err.message } });
      }
      return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Operator action failed' } });
    }
  });

  router.patch('/operator/users/:userId', requireSession, requireCsrf, (req, res) => {
    if (req.cpUser.role !== 'admin') {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Administrator access required' } });
    }
    const targetId = String(req.params.userId || '');
    const { loginDisplay, password, maxProfiles, manualLimit, scheduledLimit } = req.body || {};
    if (loginDisplay === undefined && password === undefined && maxProfiles === undefined && manualLimit === undefined && scheduledLimit === undefined) {
      return res.status(400).json({ error: { code: 'INVALID_USER_INPUT', message: 'Nothing to update' } });
    }
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    try {
      const users = require('./users');
      let updated = users.getUserById(database, targetId);
      if (!updated) return res.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } });
      if (loginDisplay !== undefined) updated = users.setDisplayName(database, { userId: targetId, loginDisplay });
      if (maxProfiles !== undefined) updated = users.setMaxProfiles(database, { userId: targetId, maxProfiles });
      if (manualLimit !== undefined || scheduledLimit !== undefined) updated = users.setLimits(database, { userId: targetId, manualLimit, scheduledLimit });
      if (password !== undefined) {
        updated = users.setPassword(database, { userId: targetId, password });
        const { revokeAllUserSessions } = require('./sessions');
        revokeAllUserSessions(database, targetId);
        streamTickets.revokeUserTickets(database, targetId);
        if (streamRegistry && typeof streamRegistry.closeUser === 'function') {
          streamRegistry.closeUser(targetId);
        }
      }
      audit('operator_user_update', { userId: req.cpUser.user_id, correlation: correlationId(), result: 'ok' });
      return res.json({ user: updated });
    } catch (err) {
      if (err.code === 'USER_NOT_FOUND') return res.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } });
      if (err.code === 'INVALID_DISPLAY_NAME' || err.code === 'UNSAFE_PASSWORD' || err.code === 'INVALID_MAX_PROFILES' || err.code === 'INVALID_RUN_LIMIT' || err.code === 'INVALID_USER_INPUT') {
        return res.status(400).json({ error: { code: err.code, message: err.message } });
      }
      return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Operator action failed' } });
    }
  });

  // WMM-20261007-01: operator dispatch configuration (max concurrent runtimes).
  // Only admin. System-level, not per-user.
  // WMM-20261009-02: self dispatch status (own grants/heartbeat/slots).
  // Read-only GET, userId derived from the session only.
  router.get('/dispatch/status', requireSession, (req, res) => {
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    try {
      const arbiter = require('./scheduler-arbiter');
      const userId = req.cpUser.user_id;
      const grants = arbiter.getActiveGrantsForUser(database, userId);
      const heartbeat = arbiter.getHeartbeat(database, userId);
      const cfg = arbiter.getDispatchConfig(database);
      const limits = arbiter.getUserLimits(database, userId) || { manualLimit: 1, scheduledLimit: 1 };
      audit('dispatch_status_read', { userId, correlation: correlationId(), result: 'ok' });
      return res.json({
        grants,
        heartbeat,
        slots: { used: arbiter.countActiveGlobalGrants(database), max: cfg.maxConcurrentRuntimes },
        paused: !cfg.loadGateOpen,
        limits: { manualLimit: limits.manualLimit, scheduledLimit: limits.scheduledLimit },
      });
    } catch {
      return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Failed to read dispatch status' } });
    }
  });

  // WMM-20261216-01: system status / metrics snapshot (TS §23.3 Metrics MVP).
  // Admin-only GET, no query, no CSRF, no profileContext: the runtime part
  // goes through the typed systemStats gateway op, not the user-context
  // channel. Unlike CRUD routes this answers 200 with runtime:null +
  // runtime_error when the runtime is down — diagnostics must work precisely
  // when everything is broken (AC3). Audit carries counters only, never the
  // snapshot body.
  router.get('/system/status', requireSession, async (req, res) => {
    if (req.cpUser.role !== 'admin') {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Administrator access required' } });
    }
    if (req.query && Object.keys(req.query).length > 0) {
      return res.status(400).json({ error: { code: 'INVALID_STATUS_INPUT', message: 'Query parameters are not accepted' } });
    }
    const userId = req.cpUser.user_id;
    const correlation = correlationId();
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }

    // --- CP-local snapshot (never fails the request; blocks degrade to null/0)
    let controlPlane;
    try {
      const runtimes = { absent: 0, starting: 0, running: 0, stopping: 0, failed: 0 };
      for (const row of database.prepare('SELECT state, COUNT(*) AS c FROM cp_runtime_registry GROUP BY state').all()) {
        if (Object.prototype.hasOwnProperty.call(runtimes, row.state)) runtimes[row.state] = Number(row.c) || 0;
      }
      const arbiter = require('./scheduler-arbiter');
      const cfg = arbiter.getDispatchConfig(database);
      // D4: heartbeat age = now - the FRESHEST runner beat across all
      // runners (any live runner means the scheduler is alive); null when
      // no runner has ever beaten.
      let heartbeatAgeMs = null;
      const latestBeat = database.prepare('SELECT MAX(updated_at) AS latest FROM cp_runner_heartbeat').get();
      if (latestBeat && latestBeat.latest) {
        const parsed = Date.parse(latestBeat.latest);
        if (Number.isFinite(parsed)) heartbeatAgeMs = Math.max(0, Date.now() - parsed);
      }
      controlPlane = {
        runtimes,
        runtime_crash_count: getCpConfigInt(database, 'runtime_crash_count', 0),
        dispatch: {
          slots_used: arbiter.countActiveGlobalGrants(database),
          slots_max: Number(cfg.maxConcurrentRuntimes) || 0,
          paused: !cfg.loadGateOpen,
          heartbeat_age_ms: heartbeatAgeMs,
        },
        streams: {
          active: streamRegistry && typeof streamRegistry.activeCount === 'function'
            ? streamRegistry.activeCount()
            : 0,
        },
        process: collectProcessSnapshot(),
        disk: (() => {
          const { getControlPlaneDbPathResolved } = require('./db');
          const resolved = getControlPlaneDbPathResolved();
          if (!resolved) return { cp_total_bytes: null, cp_free_bytes: null };
          const snap = collectDiskSnapshots({ cp: require('path').dirname(resolved) }).cp;
          return { cp_total_bytes: snap ? snap.total_bytes : null, cp_free_bytes: snap ? snap.free_bytes : null };
        })(),
      };
    } catch {
      controlPlane = null;
    }

    // --- Runtime snapshot via the typed gateway op (best-effort, 200 on failure)
    const entry = getEntry(database, userId);
    const runtimeStatus = entry ? publicState(entry) : 'absent';
    let runtime = null;
    let runtimeError = 'RUNTIME_UNAVAILABLE';
    if (entry && entry.state === 'running') {
      try {
        const { deriveRuntimeApiToken } = require('../runtime-auth');
        const { runtimeAliasForUser } = require('./user-ids');
        const upstream = await systemStatsRequest({
          bearerToken: deriveRuntimeApiToken(userId, runtimeAuthKey),
          host: runtimeAliasForUser(userId),
          timeoutMs: systemStatsTimeoutMs,
        });
        runtime = systemSerializers.serializeRuntimeSystemStats(upstream && upstream.body);
        if (runtime) runtimeError = null;
      } catch {
        runtime = null;
        runtimeError = 'RUNTIME_UNAVAILABLE';
      }
    }

    const payload = systemSerializers.serializeSystemStatus({
      version: (() => {
        try {
          // Same read pattern as src/backup/index.js; cached by require.
          return require('../../package.json').version || null;
        } catch { return null; }
      })(),
      collectedAt: new Date().toISOString(),
      controlPlane,
      runtime,
      runtimeStatus,
      runtimeError,
    });
    audit('system_status_read', { userId, correlation, result: 'ok' });
    return res.json(payload);
  });

  // --- Log retention (WMM-20261216-02, TS §23.4) ---------------------------
  // Session-owner доступ (не admin): очистка оперирует log root'ом владельца
  // сессии. Read — GET без CSRF (safe-method, cookie-export precedent);
  // мутации — requireCsrf. Диапазоны валидируются и здесь (не доложим мусор
  // в runtime), и на runtime-роуте. Параллельный run → 409
  // CLEANUP_IN_PROGRESS. Audit несёт только числа/результат, никогда —
  // содержимое логов.
  const {
    LOG_RETENTION_DAYS_MIN: RETENTION_DAYS_MIN,
    LOG_RETENTION_DAYS_MAX: RETENTION_DAYS_MAX,
    LOG_RETENTION_MAX_BYTES_MIN: RETENTION_MAX_BYTES_MIN,
    LOG_RETENTION_MAX_BYTES_MAX: RETENTION_MAX_BYTES_MAX,
  } = require('../logger');

  // Runtime-сериализация: shape пере-валидируется на CP перед уходом наружу
  // (паттерн safeRunDto — upstream-тело никогда не ретранслируется вслепую).
  function safeLastCleanup(lc) {
    if (!lc || typeof lc !== 'object' || Array.isArray(lc)
      || typeof lc.at !== 'string'
      || !Number.isFinite(Number(lc.removed)) || !Number.isFinite(Number(lc.freed_bytes))) {
      return null;
    }
    return { at: lc.at, removed: Number(lc.removed), freed_bytes: Number(lc.freed_bytes) };
  }

  function safeLogRetentionPolicy(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const days = Number(body.log_retention_days);
    const maxBytes = Number(body.log_retention_max_bytes);
    if (!Number.isInteger(days) || days < RETENTION_DAYS_MIN || days > RETENTION_DAYS_MAX) return null;
    if (!Number.isInteger(maxBytes) || maxBytes < RETENTION_MAX_BYTES_MIN || maxBytes > RETENTION_MAX_BYTES_MAX) return null;
    return {
      log_retention_days: days,
      log_retention_max_bytes: maxBytes,
      last_cleanup: safeLastCleanup(body.last_cleanup),
    };
  }

  // Маппинг по контракту §6: 400 INVALID_RETENTION (диапазон/тип),
  // 409 CLEANUP_IN_PROGRESS (параллельный запуск), upstream-failure →
  // 502 RUNTIME_UNAVAILABLE. Ответы не содержат путей.
  function sendRetentionError(res, err, { userId, correlation, action }) {
    if (err && err.code === 'RUNTIME_UPSTREAM') {
      const st = err.upstreamStatus;
      const upstreamCode = err.upstreamBody && typeof err.upstreamBody === 'object'
        ? err.upstreamBody.error || null
        : null;
      if (st === 409 || upstreamCode === 'CLEANUP_IN_PROGRESS') {
        audit(action, { userId, correlation, result: 'in_progress' });
        return res.status(409).json({ error: { code: 'CLEANUP_IN_PROGRESS', message: 'Log cleanup is already running' } });
      }
      if (st === 400 || (typeof upstreamCode === 'string' && upstreamCode.startsWith('INVALID_RETENTION'))) {
        audit(action, { userId, correlation, result: 'invalid_input' });
        return res.status(400).json({ error: { code: 'INVALID_RETENTION', message: 'Invalid retention settings' } });
      }
    }
    audit(action, { userId, correlation, result: 'unavailable' });
    return res.status(502).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
  }

  router.get('/settings/retention', requireSession, async (req, res) => {
    if (req.query && Object.keys(req.query).length > 0) {
      return res.status(400).json({ error: { code: 'INVALID_RETENTION', message: 'Query parameters are not accepted' } });
    }
    const ctx = profileContext(req, res);
    if (!ctx) return;
    try {
      const upstream = await retentionRequest({ ...ctx.target, op: 'getLogRetention' });
      const policy = safeLogRetentionPolicy(upstream && upstream.body);
      if (!policy) throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('log_retention_read', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.json(policy);
    } catch (err) {
      return sendRetentionError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'log_retention_read' });
    }
  });

  router.put('/settings/retention', requireSession, requireCsrf, async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: { code: 'INVALID_RETENTION', message: 'Body must be an object' } });
    }
    const { log_retention_days, log_retention_max_bytes } = body;
    if (log_retention_days === undefined && log_retention_max_bytes === undefined) {
      return res.status(400).json({ error: { code: 'INVALID_RETENTION', message: 'Provide log_retention_days and/or log_retention_max_bytes' } });
    }
    if (log_retention_days !== undefined
      && (!Number.isInteger(log_retention_days) || log_retention_days < RETENTION_DAYS_MIN || log_retention_days > RETENTION_DAYS_MAX)) {
      return res.status(400).json({
        error: { code: 'INVALID_RETENTION', message: `log_retention_days must be an integer between ${RETENTION_DAYS_MIN} and ${RETENTION_DAYS_MAX}` },
      });
    }
    if (log_retention_max_bytes !== undefined
      && (!Number.isInteger(log_retention_max_bytes) || log_retention_max_bytes < RETENTION_MAX_BYTES_MIN || log_retention_max_bytes > RETENTION_MAX_BYTES_MAX)) {
      return res.status(400).json({
        error: { code: 'INVALID_RETENTION', message: `log_retention_max_bytes must be an integer between ${RETENTION_MAX_BYTES_MIN} and ${RETENTION_MAX_BYTES_MAX}` },
      });
    }
    const ctx = profileContext(req, res);
    if (!ctx) return;
    const payload = {};
    if (log_retention_days !== undefined) payload.log_retention_days = log_retention_days;
    if (log_retention_max_bytes !== undefined) payload.log_retention_max_bytes = log_retention_max_bytes;
    try {
      const upstream = await retentionRequest({ ...ctx.target, op: 'updateLogRetention', body: payload });
      const policy = safeLogRetentionPolicy(upstream && upstream.body);
      if (!policy) throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('log_retention_update', {
        userId: ctx.userId,
        correlation: ctx.correlation,
        result: 'ok',
        log_retention_days: policy.log_retention_days,
        log_retention_max_bytes: policy.log_retention_max_bytes,
      });
      return res.json(policy);
    } catch (err) {
      return sendRetentionError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'log_retention_update' });
    }
  });

  router.post('/settings/retention/run', requireSession, requireCsrf, async (req, res) => {
    if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
      return res.status(400).json({ error: { code: 'INVALID_RETENTION', message: 'Body must be empty' } });
    }
    const ctx = profileContext(req, res);
    if (!ctx) return;
    try {
      const upstream = await retentionRequest({
        ...ctx.target,
        op: 'runLogCleanup',
        body: {},
        timeoutMs: RUNTIME_RETENTION_RUN_TIMEOUT_MS,
      });
      const result = upstream && upstream.body;
      if (!result || typeof result !== 'object' || Array.isArray(result)
        || !Number.isInteger(Number(result.removed)) || !Number.isInteger(Number(result.freed_bytes))
        || !Number.isInteger(Number(result.skipped_active))) {
        throw Object.assign(new Error('bad upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      }
      audit('log_retention_run', {
        userId: ctx.userId,
        correlation: ctx.correlation,
        result: 'ok',
        removed: Number(result.removed),
        freed_bytes: Number(result.freed_bytes),
        skipped_active: Number(result.skipped_active),
      });
      return res.json({
        removed: Number(result.removed),
        freed_bytes: Number(result.freed_bytes),
        skipped_active: Number(result.skipped_active),
        last_cleanup: safeLastCleanup(result.last_cleanup),
      });
    } catch (err) {
      return sendRetentionError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'log_retention_run' });
    }
  });

  router.put('/operator/dispatch', requireSession, requireCsrf, (req, res) => {
    if (req.cpUser.role !== 'admin') {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Administrator access required' } });
    }
    const { maxConcurrentRuntimes } = req.body || {};
    if (typeof maxConcurrentRuntimes !== 'number' || !Number.isInteger(maxConcurrentRuntimes) || maxConcurrentRuntimes < 1 || maxConcurrentRuntimes > 1000) {
      return res.status(400).json({ error: { code: 'INVALID_MAX_CONCURRENT_RUNTIMES', message: 'maxConcurrentRuntimes must be an integer between 1 and 1000' } });
    }
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    try {
      const config = require('./scheduler-arbiter');
      config.setDispatchConfig(database, { maxConcurrentRuntimes });
      audit('dispatch_config_updated', { userId: req.cpUser.user_id, correlation: correlationId(), result: 'ok' });
      return res.json({ maxConcurrentRuntimes });
    } catch {
      return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Failed to update dispatch config' } });
    }
  });

  router.get('/operator/dispatch', requireSession, (req, res) => {
    if (req.cpUser.role !== 'admin') {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Administrator access required' } });
    }
    let database;
    try { database = db(); } catch {
      return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane is not initialized' } });
    }
    try {
      const config = require('./scheduler-arbiter');
      const dispatchConfig = config.getDispatchConfig(database);
      // WMM-20261009-02: admin runner liveness alongside N (read-only).
      dispatchConfig.runners = config.listRunners(database);
      audit('dispatch_config_read', { userId: req.cpUser.user_id, result: 'ok' });
      return res.json(dispatchConfig);
    } catch {
      return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Failed to read dispatch config' } });
    }
  });

  // --- Backup export (WMM-20261014-06) ------------------------------------
  // Two contours, one contract. User endpoints relay the session owner's
  // own runtime through the restricted gateway (filename validated
  // server-side; the runtime re-validates + realpath-contains). Admin
  // endpoints read the control-plane-local backup directory directly with
  // the same shared module and guards. GETs only — no CSRF (safe method,
  // cookie-export precedent), no query strings, no delete/restore in this
  // slice. Responses never carry paths, directory names or sidecar keys:
  // list DTO is filename/size/created_at/integrity, download is
  // attachment bytes. Audit carries userId + filename + size only.
  // -------------------------------------------------------------------------
  // WMM-20261014-07: restore. POST /backups/restore-stage relays a raw
  // staged upload through the same gateway (binary, 64 MiB); the runtime
  // validates (integrity + app tables) BEFORE storing. list DTO gains
  // restore_pending + pending_filename (server-generated staged name only).
  const RESTORE_STAGE_MAX_BYTES = 64 * 1024 * 1024;
  // Scoped oversize handler (review B): entity.too.large → 413
  // INVALID_RESTORE_INPUT (contract §5 п.4). The shared app-wide error
  // handler stays untouched.
  function restoreStageOversizeHandler(err, req, res, next) {
    if (err && err.type === 'entity.too.large') {
      audit('backup_restore_stage_oversize', { result: 'oversize' });
      return res.status(413).json({ error: { code: 'INVALID_RESTORE_INPUT', message: 'Restore backup too large' } });
    }
    return next(err);
  }
  function sendRestoreStageError(res, err, { userId, correlation, action }) {
    if (err && err.code === 'INVALID_RESTORE_INPUT') {
      audit(action, { userId, correlation, result: 'invalid_input' });
      return res.status(400).json({ error: { code: 'INVALID_RESTORE_INPUT', message: 'Invalid restore backup' } });
    }
    // WMM-20261014-07 review B: oversize body (express.raw limit) must
    // answer 413 per contract §5 п.4 — the scoped middleware below maps
    // entity.too.large before this serializer runs. Guarded here as well
    // for direct error paths.
    if (err && err.type === 'entity.too.large') {
      audit(action, { userId, correlation, result: 'oversize' });
      return res.status(413).json({ error: { code: 'INVALID_RESTORE_INPUT', message: 'Restore backup too large' } });
    }
    if (err && err.code === 'RUNTIME_UPSTREAM') {
      const st = err.upstreamStatus;
      const upstreamCode = err.upstreamBody && typeof err.upstreamBody === 'object'
        ? err.upstreamBody.code || (err.upstreamBody.error && err.upstreamBody.error.code)
        : null;
      // Runtime отклонил staged (битый/чужой файл): upstream 400 с
      // INVALID_RESTORE_INPUT — это 400, не 503.
      if (st === 400 || upstreamCode === 'INVALID_RESTORE_INPUT') {
        audit(action, { userId, correlation, result: 'invalid_input' });
        return res.status(400).json({ error: { code: 'INVALID_RESTORE_INPUT', message: 'Invalid restore backup' } });
      }
      const g = { operation: 'backup', upstreamStatus: Number.isInteger(st) ? st : null, errorClass: 'RUNTIME_UPSTREAM' };
      audit(action, { userId, correlation, result: 'unavailable', gateway: g });
      return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
    }
    audit(action, { userId, correlation, result: 'unavailable' });
    return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
  }
  function sendBackupError(res, err, { userId, correlation, action, gateway }) {
    if (err && err.code === 'INVALID_BACKUP_INPUT') {
      audit(action, { userId, correlation, result: 'invalid_input' });
      return res.status(400).json({ error: { code: 'INVALID_BACKUP_INPUT', message: 'Invalid backup input' } });
    }
    if (err && err.code === 'RUNTIME_UPSTREAM') {
      const st = err.upstreamStatus;
      const g = { operation: 'backup', upstreamStatus: Number.isInteger(st) ? st : null, errorClass: 'RUNTIME_UPSTREAM' };
      if (st === 404) {
        // Indistinguishable 404 across every failure mode (missing,
        // malformed name, symlink escape): never say why.
        audit(action, { userId, correlation, result: 'not_found', gateway: g });
        return res.status(404).json({ error: { code: 'BACKUP_NOT_FOUND', message: 'Backup not found' } });
      }
      audit(action, { userId, correlation, result: 'unavailable', gateway: g });
      return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
    }
    audit(action, { userId, correlation, result: 'unavailable', ...(gateway ? { gateway } : {}) });
    return res.status(503).json({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
  }

  // The control-plane backup directory lives next to the control-plane DB
  // (same derivation as the CP backup loop in webmm-control-plane.js).
  function controlPlaneBackupDir() {
    const path = require('path');
    const cpDbPath = process.env.WEBMM_CP_DB_PATH;
    const base = cpDbPath
      ? path.dirname(cpDbPath)
      : require('../backup').getBackupDir().replace(/[\\/]backups$/, '');
    return path.join(base, 'backups');
  }

  router.get('/backups', requireSession, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    try {
      backupValidation.rejectQuery(req);
    } catch (err) {
      return sendBackupError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'backup_list' });
    }
    try {
      const upstream = await backupRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'listBackups' });
      const list = backupValidation.serializeBackupList(upstream.body);
      if (!list) throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      audit('backup_list', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok' });
      return res.json(list);
    } catch (err) {
      return sendBackupError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'backup_list' });
    }
  });

  // WMM-20261014-07: stage restore upload — raw sqlite3 ≤64 MiB through
  // the same restricted gateway (binary op). Runtime validates BEFORE
  // storing; the client filename is never used. Applied on next boot.
  router.post('/backups/restore-stage', requireSession, requireCsrf, express.raw({ type: 'application/x-sqlite3', limit: RESTORE_STAGE_MAX_BYTES }), async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    try {
      if (req.get('content-type') !== 'application/x-sqlite3' || !Buffer.isBuffer(req.body)) {
        throw Object.assign(new Error(), { code: 'INVALID_RESTORE_INPUT' });
      }
      const upstream = await backupRequest({
        bearerToken: ctx.target.bearerToken,
        host: ctx.target.host,
        op: 'restoreStageBackup',
        body: req.body,
        timeoutMs: 30000,
      });
      if (upstream.status === 400) {
        throw Object.assign(new Error(), { code: 'INVALID_RESTORE_INPUT' });
      }
      const body = upstream.body;
      if (!body || typeof body !== 'object' || typeof body.staged !== 'string' || body.restore_pending !== true) {
        throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      }
      audit('backup_restore_stage', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok', gateway: { operation: 'backup', staged: body.staged, size: req.body.length } });
      return res.status(201).json({ staged: body.staged, restore_pending: true, size: typeof body.size === 'number' ? body.size : req.body.length });
    } catch (err) {
      return sendRestoreStageError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'backup_restore_stage' });
    }
  }, restoreStageOversizeHandler);

  router.get('/backups/:filename', requireSession, async (req, res) => {
    const ctx = profileContext(req, res);
    if (!ctx) return;
    const filename = String(req.params.filename || '');
    if (!backupValidation.isValidBackupFilename(filename)) {
      return sendBackupError(res, backupValidation.invalidBackupInput(), { userId: ctx.userId, correlation: ctx.correlation, action: 'backup_download' });
    }
    try {
      backupValidation.rejectQuery(req);
    } catch (err) {
      return sendBackupError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'backup_download' });
    }
    try {
      const upstream = await backupRequest({ bearerToken: ctx.target.bearerToken, host: ctx.target.host, op: 'downloadBackup', filename });
      const body = upstream.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        throw Object.assign(new Error('malformed upstream'), { code: 'RUNTIME_UNAVAILABLE' });
      }
      audit('backup_download', { userId: ctx.userId, correlation: ctx.correlation, result: 'ok', gateway: { operation: 'backup', filename, size: body.length } });
      res.setHeader('Content-Type', 'application/x-sqlite3');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Length', String(body.length));
      return res.send(body);
    } catch (err) {
      return sendBackupError(res, err, { userId: ctx.userId, correlation: ctx.correlation, action: 'backup_download' });
    }
  });

  // Admin-local contour: same shared module and guards over the
  // control-plane backup directory. Admin session only; 403 for others.
  router.get('/operator/backups', requireSession, (req, res) => {
    if (req.cpUser.role !== 'admin') {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Administrator access required' } });
    }
    const userId = req.cpUser.user_id;
    const correlation = correlationId();
    try {
      backupValidation.rejectQuery(req);
    } catch (err) {
      return sendBackupError(res, err, { userId, correlation, action: 'backup_admin_list' });
    }
    try {
      const list = require('../backup/export').listBackups(controlPlaneBackupDir());
      audit('backup_admin_list', { userId, correlation, result: 'ok' });
      return res.json(list);
    } catch {
      return sendBackupError(res, Object.assign(new Error('cp backups unavailable'), { code: 'RUNTIME_UNAVAILABLE' }), { userId, correlation, action: 'backup_admin_list' });
    }
  });

  router.get('/operator/backups/:filename', requireSession, (req, res) => {
    if (req.cpUser.role !== 'admin') {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Administrator access required' } });
    }
    const userId = req.cpUser.user_id;
    const correlation = correlationId();
    const filename = String(req.params.filename || '');
    if (!backupValidation.isValidBackupFilename(filename)) {
      return sendBackupError(res, backupValidation.invalidBackupInput(), { userId, correlation, action: 'backup_admin_download' });
    }
    try {
      backupValidation.rejectQuery(req);
    } catch (err) {
      return sendBackupError(res, err, { userId, correlation, action: 'backup_admin_download' });
    }
    let filePath;
    try {
      filePath = require('../backup/export').resolveBackupPath(controlPlaneBackupDir(), filename);
    } catch {
      filePath = null;
    }
    if (!filePath) {
      audit('backup_admin_download', { userId, correlation, result: 'not_found' });
      return res.status(404).json({ error: { code: 'BACKUP_NOT_FOUND', message: 'Backup not found' } });
    }
    let stat;
    try {
      stat = require('fs').statSync(filePath);
    } catch {
      audit('backup_admin_download', { userId, correlation, result: 'not_found' });
      return res.status(404).json({ error: { code: 'BACKUP_NOT_FOUND', message: 'Backup not found' } });
    }
    if (!stat.isFile()) {
      audit('backup_admin_download', { userId, correlation, result: 'not_found' });
      return res.status(404).json({ error: { code: 'BACKUP_NOT_FOUND', message: 'Backup not found' } });
    }
    // Stream from disk like the runtime adapter: the file is never buffered
    // into memory (the 64 MiB bound is the gateway relay, not this path).
    audit('backup_admin_download', { userId, correlation, result: 'ok', gateway: { operation: 'backup', filename, size: stat.size } });
    res.setHeader('Content-Type', 'application/x-sqlite3');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', String(stat.size));
    const stream = require('fs').createReadStream(filePath);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  });

  // WMM-20261014-07: admin-local restore-stage — тот же staged-модуль,
  // но для control-plane БД: валидация integrity + таблицы cp_users,
  // серверное имя, маркер restore.json. Применится на следующем старте
  // control plane (boot-хук до initControlPlaneDb).
  router.post('/operator/backups/restore-stage', requireSession, requireCsrf, express.raw({ type: 'application/x-sqlite3', limit: RESTORE_STAGE_MAX_BYTES }), (req, res) => {
    if (req.cpUser.role !== 'admin') {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Administrator access required' } });
    }
    const userId = req.cpUser.user_id;
    const correlation = correlationId();
    try {
      if (req.get('content-type') !== 'application/x-sqlite3' || !Buffer.isBuffer(req.body)) {
        throw Object.assign(new Error(), { code: 'INVALID_RESTORE_INPUT' });
      }
      const restore = require('../backup/restore');
      const result = restore.stageUploadedBackup({
        backupDir: controlPlaneBackupDir(),
        buffer: req.body,
        appTables: restore.CP_APP_TABLES,
      });
      audit('backup_admin_restore_stage', { userId, correlation, result: 'ok', staged: result.staged, size: result.size });
      return res.status(201).json({ staged: result.staged, restore_pending: true, size: result.size });
    } catch (err) {
      return sendRestoreStageError(res, err, { userId, correlation, action: 'backup_admin_restore_stage' });
    }
  }, restoreStageOversizeHandler);

  return router;
}

module.exports = { createControlPlaneRouter, MAX_TASKS_PER_RUN, DEFAULT_MAX_PARALLEL, MAX_PARALLEL_LIMIT };
