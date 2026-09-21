'use strict';

/**
 * Minimal Docker Engine HTTP client over a Unix socket (WMM-20260921-01).
 *
 * Uses Node built-ins only (`http`). No Docker client packages, no lock
 * changes. Every call has a bounded timeout and structured error mapping.
 * No shell is ever executed.
 */

const http = require('http');

const DEFAULT_TIMEOUT_MS = 15000;
const API_VERSION = 'v1.44';

function dockerRequest({ socketPath, method, path, body, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = { Accept: 'application/json' };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        socketPath,
        path: `/${API_VERSION}${path}`,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          if (text) {
            try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 2000) }; }
          }
          resolve({ status: res.statusCode, body: json });
        });
      }
    );
    const timer = setTimeout(() => {
      req.destroy(new Error(`Docker request timeout: ${method} ${path}`));
    }, timeoutMs);
    if (timer.unref) timer.unref();
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.on('close', () => clearTimeout(timer));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function mapDockerError(where, result, fallbackCode = 'PROVISIONING_FAILED') {
  const err = new Error(`Docker ${where} failed with status ${result ? result.status : 'unknown'}`);
  err.code = fallbackCode;
  err.dockerStatus = result ? result.status : null;
  return err;
}

async function inspectContainer(socketPath, nameOrId) {
  const res = await dockerRequest({ socketPath, method: 'GET', path: `/containers/${encodeURIComponent(nameOrId)}/json` });
  if (res.status === 404) {
    const err = new Error('Container not found');
    err.code = 'RUNTIME_NOT_FOUND';
    throw err;
  }
  if (res.status !== 200) throw mapDockerError('inspect', res);
  return res.body;
}

async function listContainersByLabel(socketPath, labelKey, labelValue) {
  const filters = { label: [`${labelKey}=${labelValue}`] };
  const res = await dockerRequest({
    socketPath,
    method: 'GET',
    path: `/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify(filters))}`,
  });
  if (res.status !== 200) throw mapDockerError('list', res);
  return Array.isArray(res.body) ? res.body : [];
}

module.exports = {
  dockerRequest,
  inspectContainer,
  listContainersByLabel,
  mapDockerError,
  API_VERSION,
  DEFAULT_TIMEOUT_MS,
};
