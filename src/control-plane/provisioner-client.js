'use strict';

/**
 * Control-plane provisioner client (WMM-20260921-01 §4.3 item 3).
 *
 * Reaches the provisioner ONLY through its private Unix socket. Bounded
 * timeout, request correlation ID, explicit error codes:
 * INVALID_USER_ID, RUNTIME_NOT_FOUND, RUNTIME_CONFLICT,
 * PROVISIONER_UNAVAILABLE, PROVISIONING_FAILED.
 */

const crypto = require('crypto');
const net = require('net');
const { buildRequest } = require('../provisioner/protocol');

// Client-side bound. Must exceed the provisioner's own Docker timeout plus
// the graceful container stop budget, otherwise a slow drain surfaces as a
// spurious PROVISIONER_UNAVAILABLE while the server still completes the op.
const DEFAULT_TIMEOUT_MS = 60000;
const MAX_TIMEOUT_MS = 60000;

function correlationId() {
  return crypto.randomBytes(8).toString('hex');
}

function callProvisioner({ socketPath, authToken, method, params = {}, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const id = correlationId();
    const req = buildRequest(method, params, id);
    if (authToken) req.authToken = authToken;
    const socket = net.createConnection({ path: socketPath });
    let buffer = '';
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try { socket.destroy(); } catch { /* ignore */ }
        const err = new Error('Provisioner unavailable (timeout)');
        err.code = 'PROVISIONER_UNAVAILABLE';
        reject(err);
      }
    }, timeoutMs);
    if (timer.unref) timer.unref();
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(req)}\n`);
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      const idx = buffer.indexOf('\n');
      if (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        if (!done) {
          done = true;
          clearTimeout(timer);
          try { socket.end(); } catch { /* ignore */ }
          let resp;
          try { resp = JSON.parse(line); } catch {
            const err = new Error('Bad provisioner response');
            err.code = 'PROVISIONING_FAILED';
            reject(err);
            return;
          }
          if (resp && resp.ok) {
            resolve(resp.result);
          } else {
            const code = resp && resp.error && resp.error.code;
            const err = new Error(code || 'PROVISIONING_FAILED');
            err.code = ['INVALID_USER_ID', 'RUNTIME_NOT_FOUND', 'RUNTIME_CONFLICT', 'PROVISIONING_FAILED', 'UNAUTHORIZED', 'UNKNOWN_METHOD', 'INVALID_REQUEST', 'INVALID_PARAMS'].includes(code)
              ? code
              : 'PROVISIONING_FAILED';
            reject(err);
          }
        }
      }
    });
    socket.on('error', (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        const wrapped = new Error('Provisioner unavailable');
        wrapped.code = 'PROVISIONER_UNAVAILABLE';
        wrapped.cause = err;
        reject(wrapped);
      }
    });
  });
}

function provisionerConfigFromEnv(env = process.env) {
  const requested = Number(env.WEBMM_PROVISIONER_TIMEOUT_MS);
  return {
    socketPath: env.WEBMM_PROVISIONER_SOCKET || '/run/webmm/provisioner.sock',
    authToken: env.WEBMM_PROVISIONER_TOKEN || null,
    // Runtime creation is asynchronous. A gateway request must never hold a
    // session/HTTP connection beyond this contract while Docker is unhealthy.
    timeoutMs: Number.isFinite(requested) && requested > 0
      ? Math.min(requested, MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS,
  };
}

module.exports = { callProvisioner, provisionerConfigFromEnv, correlationId, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS };
