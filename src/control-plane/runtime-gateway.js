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

function gatewayUnavailable(reason) {
  const err = new Error(reason || 'Runtime service is unavailable');
  err.code = 'RUNTIME_UNAVAILABLE';
  return err;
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

module.exports = {
  RUNTIME_GATEWAY_PORT,
  RUNTIME_GATEWAY_PATH,
  RUNTIME_GATEWAY_TIMEOUT_MS,
  RUNTIME_GATEWAY_MAX_BYTES,
  fetchRuntimeHealth,
};
