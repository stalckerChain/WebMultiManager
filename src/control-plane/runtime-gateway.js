'use strict';

/**
 * Restricted runtime gateway client (WMM-20260922-01 §4.3).
 *
 * Fixed target only: HTTP GET http://runtime:3000/health through the current
 * user's private Docker network. No path parameter, wildcard, generic proxy,
 * redirect, arbitrary method/body/header forwarding, upgrade or WebSocket.
 * Uses Node built-ins (`http`) only. Response body is bounded to 16 KiB and
 * only a successful JSON object with `status === "ok"` is accepted.
 */

const http = require('http');

const RUNTIME_GATEWAY_HOST = 'runtime';
const RUNTIME_GATEWAY_PORT = 3000;
const RUNTIME_GATEWAY_PATH = '/health';
const RUNTIME_GATEWAY_TIMEOUT_MS = 5000;
const RUNTIME_GATEWAY_MAX_BYTES = 16 * 1024;

function gatewayUnavailable(reason) {
  const err = new Error(reason || 'Runtime service is unavailable');
  err.code = 'RUNTIME_UNAVAILABLE';
  return err;
}

function fetchRuntimeHealth({ bearerToken, timeoutMs = RUNTIME_GATEWAY_TIMEOUT_MS, requestFn } = {}) {
  if (!bearerToken || typeof bearerToken !== 'string') {
    return Promise.reject(gatewayUnavailable('missing credential'));
  }
  if (typeof requestFn === 'function') {
    return requestFn({ bearerToken, timeoutMs }).then(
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
        host: RUNTIME_GATEWAY_HOST,
        port: RUNTIME_GATEWAY_PORT,
        path: RUNTIME_GATEWAY_PATH,
        method: 'GET',
        headers: { Authorization: `Bearer ${bearerToken}`, Accept: 'application/json', Connection: 'close' },
        timeout: timeoutMs,
        // No socket reuse: each gateway call re-resolves `runtime` via Docker
        // embedded DNS. The singleton is attached to many user networks that
        // all contain a `runtime` alias; a reused keep-alive socket would pin
        // a previous user's IP and cause cross-user 401s (mapped to 503).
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
  RUNTIME_GATEWAY_HOST,
  RUNTIME_GATEWAY_PORT,
  RUNTIME_GATEWAY_PATH,
  RUNTIME_GATEWAY_TIMEOUT_MS,
  RUNTIME_GATEWAY_MAX_BYTES,
  fetchRuntimeHealth,
};
