/**
 * Host development stand for MultiManager Server (no Docker required).
 *
 * The production deployment runs the user runtime as a Docker container that
 * answers on `http://runtime-<suffix>:3000`. On a machine without a usable
 * Docker daemon this module lets the real control-plane gateway talk to a
 * host-run WebMM process instead:
 *
 *   requestRuntime({...}) -> fetch('http://127.0.0.1:<RUNTIME_PORT><path>')
 *
 * Everything else stays byte-identical to production: the same HMAC bearer,
 * the same fixed per-user operation allowlist, the same body/response caps,
 * the same error mapping in src/control-plane/routes.js.
 *
 * DEV ONLY. It never weakens auth: the injected transport still carries the
 * derived per-user token and the upstream must present the very same token
 * (`API_TOKEN`). Non-loopback targets are rejected.
 */
'use strict';

const http = require('http');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3000;

function resolveLoopbackTarget(env = process.env) {
  const raw = env.WEBMM_DEV_RUNTIME_URL;
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  // Loopback only, plain HTTP only, no credentials/query/path beyond '/'.
  const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
  if (url.protocol !== 'http:' || !loopbackHosts.has(url.hostname)) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== '' && url.pathname !== '/') return null;
  return { host: url.hostname === 'localhost' ? DEFAULT_HOST : url.hostname, port: Number(url.port || DEFAULT_PORT) };
}

/**
 * Drop-in `requestFn` for requestRuntime/requestBrowserRuntime/
 * requestCookieRuntime. The gateway resolves method+path+bearerToken; this
 * performs exactly one plain HTTP request and returns `{status, body}` where
 * body is parsed JSON when possible and raw text otherwise.
 */
function createLoopbackRequestFn(target) {
  const host = target.host;
  const port = target.port;
  return function loopbackRequest({ method, path, body, bearerToken }) {
    const isBinary = Buffer.isBuffer(body);
    const payload = body === undefined || body === null
      ? null
      : (isBinary ? body : Buffer.from(JSON.stringify(body), 'utf8'));
    const headers = {
      Authorization: `Bearer ${bearerToken}`,
      Accept: 'application/json',
      Connection: 'close',
    };
    if (payload !== null) {
      headers['Content-Type'] = isBinary ? 'application/zip' : 'application/json';
      headers['Content-Length'] = payload.length;
    }
    return new Promise((resolve, reject) => {
      const req = http.request({ host, port, path, method, headers }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text.length === 0 ? null : JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, body: json === null ? text : json });
        });
      });
      req.on('error', (err) => reject(err));
      if (payload !== null) req.write(payload);
      req.end();
    });
  };
}

module.exports = { resolveLoopbackTarget, createLoopbackRequestFn };
