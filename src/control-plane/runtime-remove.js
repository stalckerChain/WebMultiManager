'use strict';

/**
 * Trusted runtime removal with registry confirmation (WMM-20260921-01).
 *
 * The provisioner alone cannot see the control-plane registry, so the
 * registry match lives HERE — at the layer that owns the registry. This
 * module is the only production path (besides the narrow operator CLI
 * below it) that may ask the provisioner to delete Docker resources:
 *
 * 1. resolve login → userId (or accept a validated userId);
 * 2. REQUIRE an existing `cp_runtime_registry` row for that userId —
 *    without it, no provisioner call happens at all (RUNTIME_NOT_FOUND);
 * 3. call provisioner `removeRuntime` (which additionally enforces exact
 *    `webmm.*` label ownership on every volume/network before deleting);
 * 4. record the truthful `absent` state in the registry.
 *
 * Removal is therefore gated by BOTH the registry record AND Docker label
 * ownership. Test-only/operator seams are not public HTTP endpoints.
 */

function getDb() {
  return require('./db').getControlPlaneDb();
}

function getLogger() {
  try { return require('../logger').logger; } catch { return console; }
}

function normalizeLogin(login) {
  return String(login || '').trim().toLowerCase();
}

async function removeUserRuntime({ database, provisionerCall, login, userId, correlationId = null }) {
  const db = database || getDb();
  let resolvedUserId = userId || null;
  if (!resolvedUserId) {
    const row = db.prepare('SELECT user_id FROM cp_users WHERE login_norm = ?').get(normalizeLogin(login));
    if (!row) {
      const err = new Error('User not found');
      err.code = 'USER_NOT_FOUND';
      throw err;
    }
    resolvedUserId = row.user_id;
  }
  // Registry confirmation: no row → no provisioner call, fail closed.
  const entry = db.prepare('SELECT * FROM cp_runtime_registry WHERE user_id = ?').get(resolvedUserId);
  if (!entry) {
    const err = new Error('No runtime registered for user');
    err.code = 'RUNTIME_NOT_FOUND';
    throw err;
  }
  const call = provisionerCall || ((method, params) => {
    const { callProvisioner, provisionerConfigFromEnv } = require('./provisioner-client');
    const cfg = provisionerConfigFromEnv(process.env);
    return callProvisioner({ socketPath: cfg.socketPath, authToken: cfg.authToken, method, params, timeoutMs: cfg.timeoutMs });
  });
  const result = await call('removeRuntime', { userId: resolvedUserId });
  try {
    require('./registry').setState(db, resolvedUserId, 'absent');
  } catch { /* registry write is best-effort after successful removal */ }
  try {
    getLogger().info({ component: 'control-plane', audit: 'runtime_remove', userId: resolvedUserId, correlationId, result: 'ok' });
  } catch { /* ignore */ }
  return { userId: resolvedUserId, state: (result && result.state) || 'absent' };
}

module.exports = { removeUserRuntime };
