'use strict';

/**
 * Per-runtime service credential derivation (WMM-20260922-01 §4.2).
 *
 * Trusted shared module: Node `crypto` only, no Express/Docker/browser
 * dependency. Provisioner and control plane independently derive the same
 * runtime API token:
 *
 *   HMAC-SHA256(WEBMM_RUNTIME_AUTH_KEY, "webmm-runtime-api-v1\\0" + canonical userId)
 *
 * encoded as lowercase hex (32 bytes). No fallback, no shared token, no
 * database record, no label, no log.
 *
 * - Key is operator-generated with at least 32 bytes entropy. It exists only
 *   in `/etc/webmm/provisioner.env` and the ignored Compose environment for
 *   control plane. It is never committed or sent to a browser.
 * - Missing/invalid/too-short key fails startup/ensure closed.
 */

const crypto = require('crypto');

const RUNTIME_AUTH_CONTEXT = 'webmm-runtime-api-v1\0';
const RUNTIME_AUTH_KEY_MIN_BYTES = 32;

function byteLength(value) {
  return Buffer.byteLength(String(value || ''), 'utf8');
}

function isValidRuntimeAuthKey(value) {
  return typeof value === 'string' && value.length > 0 && byteLength(value) >= RUNTIME_AUTH_KEY_MIN_BYTES;
}

function assertValidRuntimeAuthKey(value) {
  if (!isValidRuntimeAuthKey(value)) {
    const err = new Error('Invalid WEBMM_RUNTIME_AUTH_KEY (required, min 32 bytes entropy)');
    err.code = 'INVALID_RUNTIME_AUTH_KEY';
    throw err;
  }
  return value;
}

function getRuntimeAuthKeyFromEnv(env = process.env) {
  const key = env.WEBMM_RUNTIME_AUTH_KEY;
  if (key === undefined || key === null || key === '') return null;
  return String(key);
}

function requireRuntimeAuthKey(env = process.env) {
  const key = getRuntimeAuthKeyFromEnv(env);
  return assertValidRuntimeAuthKey(key);
}

/**
 * Derive the per-runtime API token for a canonical userId.
 * Throws INVALID_USER_ID / INVALID_RUNTIME_AUTH_KEY on bad input.
 */
function deriveRuntimeApiToken(userId, runtimeAuthKey) {
  const { assertValidUserId } = require('./control-plane/user-ids');
  assertValidUserId(userId);
  assertValidRuntimeAuthKey(runtimeAuthKey);
  return crypto
    .createHmac('sha256', String(runtimeAuthKey))
    .update(`${RUNTIME_AUTH_CONTEXT}${userId}`, 'utf8')
    .digest('hex');
}

module.exports = {
  RUNTIME_AUTH_CONTEXT,
  RUNTIME_AUTH_KEY_MIN_BYTES,
  isValidRuntimeAuthKey,
  assertValidRuntimeAuthKey,
  getRuntimeAuthKeyFromEnv,
  requireRuntimeAuthKey,
  deriveRuntimeApiToken,
};
