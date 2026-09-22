'use strict';

/**
 * Restricted runtime gateway client (WMM-20260922-01 §4.3 + P1 alias fix).
 *
 * Per-user deterministic target: HTTP GET
 * http://runtime-<suffix>:3000/health through the current user's private
 * Docker network, where <suffix> is derived server-side only from the
 * validated session userId (see user-ids.runtimeAliasForUser). The user
 * still cannot supply hostname, port, path, userId, method or upstream
 * headers. No wildcard, generic proxy, redirect, arbitrary method/body
 * forwarding, upgrade or WebSocket support. Uses Node built-ins (`http`)
 * only. Response body is bounded to 16 KiB and only a successful JSON
 * object with `status === "ok"` is accepted.
 *
 * Why not the shared alias `runtime`: the singleton is attached to all
 * active user networks simultaneously (production requirement), and every
 * network would then contain the same alias. Docker DNS for such a shared
 * alias inside a multi-homed container returns a single ambiguous IP, so
 * user A could hit runtime B (per-user token mismatch → 503). Unique
 * per-user aliases keep simultaneous multi-user routing deterministic.
 */

const http = require('http');
const { assertValidRuntimeAlias } = require('./user-ids');

const RUNTIME_GATEWAY_PORT = 3000;
const RUNTIME_GATEWAY_PATH = '/health';
const RUNTIME_GATEWAY_TIMEOUT_MS = 5000;
const RUNTIME_GATEWAY_MAX_BYTES = 16 * 1024;

// Profile slice (WMM-20260922-02 §5.1): typed finite operation allowlist over
// the same private per-user channel. No wildcard, no caller-supplied URL,
// method beyond the literal map, header forwarding, redirect, upgrade or
// WebSocket support.
const RUNTIME_PROFILE_TIMEOUT_MS = 5000;
const RUNTIME_PROFILE_MAX_BODY_BYTES = 64 * 1024;
const RUNTIME_PROFILE_BATCH_MAX_BODY_BYTES = 1024 * 1024;
const RUNTIME_PROFILE_MAX_RESPONSE_BYTES = 256 * 1024;

// Literal runtime method+path map. profileId (UUID) is the only variable
// segment and is substituted only after validation in the router; the
// gateway re-validates the final path shape before connecting.
const RUNTIME_PROFILE_OPS = Object.freeze({
  listProfiles: Object.freeze({ method: 'GET', path: '/api/profiles' }),
  getProfile: Object.freeze({ method: 'GET', path: '/api/profiles/:profileId' }),
  createProfile: Object.freeze({ method: 'POST', path: '/api/profiles' }),
  batchCreate: Object.freeze({ method: 'POST', path: '/api/profiles/batch' }),
  updateProfile: Object.freeze({ method: 'PUT', path: '/api/profiles/:profileId' }),
  regenerate: Object.freeze({ method: 'POST', path: '/api/profiles/:profileId/regenerate' }),
  assignEmail: Object.freeze({ method: 'POST', path: '/api/profiles/:profileId/assign-email' }),
  deleteProfile: Object.freeze({ method: 'DELETE', path: '/api/profiles/:profileId' }),
  listProxies: Object.freeze({ method: 'GET', path: '/api/proxies' }),
  listExtensions: Object.freeze({ method: 'GET', path: '/api/extensions' }),
});

const PROFILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function gatewayUnavailable(reason) {
  const err = new Error(reason || 'Runtime service is unavailable');
  err.code = 'RUNTIME_UNAVAILABLE';
  return err;
}

function gatewayUpstreamError(status, body) {
  const err = new Error(`Runtime upstream status ${status}`);
  err.code = 'RUNTIME_UPSTREAM';
  err.upstreamStatus = status;
  err.upstreamBody = body;
  return err;
}

function isAllowedRuntimePath(path) {
  if (path === '/api/profiles' || path === '/api/profiles/batch'
    || path === '/api/proxies' || path === '/api/extensions') {
    return true;
  }
  const m = path.match(/^\/api\/profiles\/([^/]+)(\/(regenerate|assign-email))?$/);
  if (!m) return false;
  if (!PROFILE_ID_RE.test(m[1])) return false;
  if (m[2] && m[3] !== 'regenerate' && m[3] !== 'assign-email') return false;
  return true;
}

function isAllowedRuntimeMethod(method, path) {
  const m = String(method || '').toUpperCase();
  if (path === '/api/profiles') return m === 'GET' || m === 'POST';
  if (path === '/api/profiles/batch') return m === 'POST';
  if (path === '/api/proxies' || path === '/api/extensions') return m === 'GET';
  const pm = path.match(/^\/api\/profiles\/[^/]+(\/([^/]+))?$/);
  if (!pm) return false;
  const suffix = pm[2] || '';
  if (!suffix) return m === 'GET' || m === 'PUT' || m === 'DELETE';
  if (suffix === 'regenerate' || suffix === 'assign-email') return m === 'POST';
  return false;
}

function fetchRuntimeHealth({ bearerToken, host, timeoutMs = RUNTIME_GATEWAY_TIMEOUT_MS, requestFn } = {}) {
  if (!bearerToken || typeof bearerToken !== 'string') {
    return Promise.reject(gatewayUnavailable('missing credential'));
  }
  try {
    assertValidRuntimeAlias(host);
  } catch {
    return Promise.reject(gatewayUnavailable('invalid target'));
  }
  if (typeof requestFn === 'function') {
    return requestFn({ bearerToken, host, timeoutMs }).then(
      (body) => {
        if (body && typeof body === 'object' && !Array.isArray(body) && body.status === 'ok') {
          return { status: 'ok' };
        }
        throw gatewayUnavailable('malformed upstream');
      },
      () => { throw gatewayUnavailable('upstream failed'); },
    );
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port: RUNTIME_GATEWAY_PORT,
        path: RUNTIME_GATEWAY_PATH,
        method: 'GET',
        headers: { Authorization: `Bearer ${bearerToken}`, Accept: 'application/json', Connection: 'close' },
        timeout: timeoutMs,
        // No socket reuse: each gateway call re-resolves the per-user alias
        // via Docker embedded DNS instead of pinning a previous socket.
        agent: false,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let oversized = false;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > RUNTIME_GATEWAY_MAX_BYTES) {
            oversized = true;
            try { req.destroy(); } catch { /* ignore */ }
            try { res.destroy(); } catch { /* ignore */ }
          } else {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          if (oversized) {
            reject(gatewayUnavailable('oversized upstream'));
            return;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(gatewayUnavailable(`upstream status ${res.statusCode}`));
            return;
          }
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            reject(gatewayUnavailable('malformed upstream'));
            return;
          }
          if (json && typeof json === 'object' && !Array.isArray(json) && json.status === 'ok') {
            resolve({ status: 'ok' });
          } else {
            reject(gatewayUnavailable('malformed upstream'));
          }
        });
      },
    );
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
      reject(gatewayUnavailable('upstream timeout'));
    });
    req.on('error', () => reject(gatewayUnavailable('upstream connection failed')));
    req.setTimeout(timeoutMs);
    req.end();
  });
}

/**
 * Typed runtime request for the profile slice. The router selects `op` from
 * RUNTIME_PROFILE_OPS and substitutes a validated UUID profileId; nothing
 * else influences method/path/host. Fixed headers only
 * (Authorization/Accept/Content-Type/Connection); browser cookies, CSRF,
 * Host, X-Forwarded-* and arbitrary headers are never forwarded.
 *
 * Resolves to { status, body } for 2xx JSON responses (body bounded to
 * responseLimit, default 256 KiB). Rejects with RUNTIME_UNAVAILABLE on
 * DNS/connect/timeout/malformed/oversized, or with RUNTIME_UPSTREAM (status
 * + parsed body attached, never relayed verbatim) on non-2xx.
 */
function requestRuntime({
  bearerToken,
  host,
  op,
  profileId,
  body,
  timeoutMs = RUNTIME_PROFILE_TIMEOUT_MS,
  responseLimit = RUNTIME_PROFILE_MAX_RESPONSE_BYTES,
  requestFn,
} = {}) {
  if (!bearerToken || typeof bearerToken !== 'string') {
    return Promise.reject(gatewayUnavailable('missing credential'));
  }
  try {
    assertValidRuntimeAlias(host);
  } catch {
    return Promise.reject(gatewayUnavailable('invalid target'));
  }
  const def = RUNTIME_PROFILE_OPS[op];
  if (!def) return Promise.reject(gatewayUnavailable('unknown operation'));
  let path = def.path;
  if (path.includes(':profileId')) {
    if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) {
      return Promise.reject(gatewayUnavailable('invalid profile id'));
    }
    path = path.replace(':profileId', encodeURIComponent(profileId.toLowerCase()));
  } else if (profileId !== undefined) {
    return Promise.reject(gatewayUnavailable('unexpected profile id'));
  }
  if (!isAllowedRuntimePath(path) || !isAllowedRuntimeMethod(def.method, path)) {
    return Promise.reject(gatewayUnavailable('forbidden target'));
  }
  let payload = null;
  if (body !== undefined && body !== null) {
    try {
      payload = JSON.stringify(body);
    } catch {
      return Promise.reject(gatewayUnavailable('unserializable body'));
    }
    const maxBody = op === 'batchCreate'
      ? RUNTIME_PROFILE_BATCH_MAX_BODY_BYTES
      : RUNTIME_PROFILE_MAX_BODY_BYTES;
    if (Buffer.byteLength(payload, 'utf8') > maxBody) {
      return Promise.reject(gatewayUnavailable('body too large'));
    }
  }
  if (typeof requestFn === 'function') {
    return requestFn({ bearerToken, host, op, method: def.method, path, body }).then(
      (res) => normalizeUpstreamResult(res, responseLimit),
      () => { throw gatewayUnavailable('upstream failed'); },
    );
  }
  return new Promise((resolve, reject) => {
    const headers = {
      Authorization: `Bearer ${bearerToken}`,
      Accept: 'application/json',
      Connection: 'close',
    };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }
    const req = http.request(
      {
        host,
        port: RUNTIME_GATEWAY_PORT,
        path,
        method: def.method,
        headers,
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let oversized = false;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > responseLimit) {
            oversized = true;
            try { req.destroy(); } catch { /* ignore */ }
            try { res.destroy(); } catch { /* ignore */ }
          } else {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          if (oversized) {
            reject(gatewayUnavailable('oversized upstream'));
            return;
          }
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode === 204 && def.method === 'DELETE') {
            if (text.length === 0) {
              resolve({ status: 204, body: null });
              return;
            }
          }
          let json = null;
          let parsed = true;
          try {
            json = text.length === 0 ? null : JSON.parse(text);
          } catch {
            parsed = false;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            if (!parsed) {
              reject(gatewayUnavailable('malformed upstream'));
              return;
            }
            reject(gatewayUpstreamError(res.statusCode, json));
            return;
          }
          if (!parsed) {
            reject(gatewayUnavailable('malformed upstream'));
            return;
          }
          resolve({ status: res.statusCode, body: json });
        });
      },
    );
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
      reject(gatewayUnavailable('upstream timeout'));
    });
    req.on('error', () => reject(gatewayUnavailable('upstream connection failed')));
    req.setTimeout(timeoutMs);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function normalizeUpstreamResult(res, responseLimit) {
  // Test seam: requestFn stubs return either a raw body or { status, body }.
  let status = 200;
  let body = res;
  if (res && typeof res === 'object' && !Array.isArray(res)
    && 'status' in res && 'body' in res
    && Number.isInteger(res.status)) {
    status = res.status;
    body = res.body;
  }
  if (status < 200 || status >= 300) {
    if (body !== null && body !== undefined && typeof body !== 'object') {
      throw gatewayUnavailable('malformed upstream');
    }
    throw gatewayUpstreamError(status, body);
  }
  if (body !== null && body !== undefined) {
    let size = 0;
    try {
      size = Buffer.byteLength(JSON.stringify(body), 'utf8');
    } catch {
      throw gatewayUnavailable('malformed upstream');
    }
    if (size > responseLimit) throw gatewayUnavailable('oversized upstream');
    if (typeof body !== 'object') {
      throw gatewayUnavailable('malformed upstream');
    }
  }
  return { status, body };
}

module.exports = {
  RUNTIME_GATEWAY_PORT,
  RUNTIME_GATEWAY_PATH,
  RUNTIME_GATEWAY_TIMEOUT_MS,
  RUNTIME_GATEWAY_MAX_BYTES,
  fetchRuntimeHealth,
  RUNTIME_PROFILE_TIMEOUT_MS,
  RUNTIME_PROFILE_MAX_BODY_BYTES,
  RUNTIME_PROFILE_BATCH_MAX_BODY_BYTES,
  RUNTIME_PROFILE_MAX_RESPONSE_BYTES,
  RUNTIME_PROFILE_OPS,
  requestRuntime,
};
