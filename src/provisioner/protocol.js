'use strict';

/**
 * Provisioner wire protocol (WMM-20260921-01 §4.2).
 *
 * Versioned explicit JSON method contract over a private Unix socket.
 * Allowlist service: supported methods only, params are `{ userId }` (or
 * empty for reconcile). No caller-supplied image, command, env, mount, port,
 * network, capability, security option or Docker API path. Unknown
 * fields/methods fail closed.
 */

const PROTOCOL_VERSION = 1;

const ALLOWED_METHODS = new Set([
  'ensureRuntime',
  'getRuntimeStatus',
  'stopRuntime',
  'removeRuntime',
  'reconcileRuntimes',
]);

const METHODS_WITH_USER_ID = new Set([
  'ensureRuntime',
  'getRuntimeStatus',
  'stopRuntime',
  'removeRuntime',
]);

function buildRequest(method, params = {}, correlationId) {
  return { v: PROTOCOL_VERSION, method, params, id: correlationId || null };
}

function validateRequest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'Request must be a JSON object' };
  }
  const keys = Object.keys(raw);
  const allowedTop = new Set(['v', 'method', 'params', 'id', 'authToken']);
  for (const k of keys) {
    if (!allowedTop.has(k)) {
      return { ok: false, code: 'INVALID_REQUEST', message: `Unknown field: ${k}` };
    }
  }
  if (raw.v !== PROTOCOL_VERSION) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'Unsupported protocol version' };
  }
  if (!ALLOWED_METHODS.has(raw.method)) {
    return { ok: false, code: 'UNKNOWN_METHOD', message: `Unknown method: ${String(raw.method)}` };
  }
  const params = raw.params === undefined ? {} : raw.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return { ok: false, code: 'INVALID_PARAMS', message: 'Params must be an object' };
  }
  if (METHODS_WITH_USER_ID.has(raw.method)) {
    const pkeys = Object.keys(params);
    if (pkeys.length !== 1 || pkeys[0] !== 'userId') {
      return { ok: false, code: 'INVALID_PARAMS', message: 'Only { userId } is accepted' };
    }
    if (typeof params.userId !== 'string') {
      return { ok: false, code: 'INVALID_USER_ID', message: 'userId must be a string' };
    }
  } else {
    // reconcileRuntimes: no params.
    if (Object.keys(params).length !== 0) {
      return { ok: false, code: 'INVALID_PARAMS', message: 'reconcileRuntimes takes no params' };
    }
  }
  return { ok: true, method: raw.method, params, id: raw.id ?? null };
}

function buildResponse(id, ok, payload) {
  if (ok) return { v: PROTOCOL_VERSION, id, ok: true, result: payload };
  return { v: PROTOCOL_VERSION, id, ok: false, error: payload };
}

module.exports = {
  PROTOCOL_VERSION,
  ALLOWED_METHODS,
  buildRequest,
  validateRequest,
  buildResponse,
};
