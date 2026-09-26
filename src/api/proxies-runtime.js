'use strict';

/**
 * Runtime-private proxy CRUD adapter (WMM-20260926-02 §5).
 *
 * Bearer-authenticated via the global runtime authMiddleware (core/app.js);
 * this router owns exactly five literal operations and nothing else:
 *   GET    /api/proxies
 *   GET    /api/proxies/:proxyId
 *   POST   /api/proxies
 *   PUT    /api/proxies/:proxyId
 *   DELETE /api/proxies/:proxyId
 *
 * Check/import/distribution/rotation/timezone stay unavailable: the legacy
 * router (src/api/proxies.js) is desktop material and is NOT mounted here.
 * Responses are owner records (id/type/host/port/username/password/has_auth/
 * is_active/created_at/updated_at) for the authenticated owner runtime only.
 * Rotation URLs, last IPs, paths and argv never leave this boundary; the
 * complete credentialed proxy URL is assembled only for the private
 * CloakBrowser child argument, never for logs, errors or events.
 */

const express = require('express');
const { getDatabase, createProxyQueries } = require('../db');
const { normalizeHost, isValidHostOrIp } = require('../proxy/index');
const { badRequest, notFound, conflict, asyncHandler } = require('./errors');

const MAX_BODY_BYTES = 64 * 1024;
const PROXY_TYPES = new Set(['http', 'https', 'socks5']);
const KNOWN_WRITE_KEYS = new Set(['type', 'host', 'port', 'username', 'password', 'is_active']);

function proxyInputError() {
  const err = badRequest('Invalid proxy input');
  err.code = 'INVALID_PROXY_INPUT';
  return err;
}

function duplicateError() {
  const err = conflict('Proxy already exists');
  err.code = 'PROXY_DUPLICATE';
  return err;
}

function proxyNotFound() {
  const err = notFound('Proxy');
  err.code = 'PROXY_NOT_FOUND';
  return err;
}

function inUseError() {
  const err = conflict('Proxy is assigned to profiles');
  err.code = 'PROXY_IN_USE';
  return err;
}

function isCanonicalProxyId(value) {
  const s = String(value);
  if (!/^[1-9][0-9]*$/.test(s)) return false;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n > 2147483647) return false;
  return String(n) === s;
}

function rejectQuery(req) {
  if (req.query && Object.keys(req.query).length > 0) throw proxyInputError();
}

function checkBodyBound(body) {
  try {
    if (Buffer.byteLength(JSON.stringify(body === undefined ? null : body), 'utf8') > MAX_BODY_BYTES) {
      throw proxyInputError();
    }
  } catch (err) {
    if (err && (err.status === 400 || err.code === 'INVALID_PROXY_INPUT')) throw err;
    throw proxyInputError();
  }
}

function rejectUnknownKeys(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw proxyInputError();
  for (const key of Object.keys(body)) {
    if (!KNOWN_WRITE_KEYS.has(key)) throw proxyInputError();
  }
}

function validateType(value) {
  if (typeof value !== 'string' || !PROXY_TYPES.has(value)) throw proxyInputError();
  return value;
}

function validateHost(value) {
  if (typeof value !== 'string') throw proxyInputError();
  // Raw input must already be clean: no surrounding whitespace games,
  // scheme, path, query, fragment, userinfo, whitespace or control chars.
  // eslint-disable-next-line no-control-regex
  if (value.length === 0 || value.length > 253 || /[\s\x00-\x1F\x7F]/.test(value)) throw proxyInputError();
  if (value !== value.trim()) throw proxyInputError();
  if (value.includes('://') || value.includes('/') || value.includes('?')
    || value.includes('#') || value.includes('@')) {
    throw proxyInputError();
  }
  const normalized = normalizeHost(value);
  if (!normalized || !isValidHostOrIp(normalized)) throw proxyInputError();
  return normalized;
}

function validatePort(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw proxyInputError();
  }
  return value;
}

function validateIsActive(value) {
  if (typeof value !== 'boolean') throw proxyInputError();
  return value;
}

// Credential pair, three-state aware. Returns { username, password } where
// each is undefined (unchanged, PUT only), null (explicit clear) or a
// non-empty string. One-sided or empty-string input is rejected.
function validateCredentials(body, { allowOmitted }) {
  const hasU = Object.prototype.hasOwnProperty.call(body, 'username');
  const hasP = Object.prototype.hasOwnProperty.call(body, 'password');
  if (!hasU && !hasP) {
    return allowOmitted ? { username: undefined, password: undefined } : { username: undefined, password: undefined };
  }
  if (!hasU || !hasP) throw proxyInputError();
  const u = body.username;
  const p = body.password;
  if (u === null && p === null) return { username: null, password: null };
  if (typeof u === 'string' && typeof p === 'string' && u.length > 0 && u.length <= 200 && p.length > 0 && p.length <= 500) {
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1F\x7F]/.test(u) || /[\x00-\x1F\x7F]/.test(p)) throw proxyInputError();
    return { username: u, password: p };
  }
  throw proxyInputError();
}

function parseCreate(body) {
  rejectUnknownKeys(body);
  const out = {
    type: validateType(body.type),
    host: validateHost(body.host),
    port: validatePort(body.port),
    is_active: body.is_active === undefined ? true : validateIsActive(body.is_active),
  };
  const creds = validateCredentials(body, { allowOmitted: true });
  if (creds.username !== undefined) {
    if (creds.username === null) throw proxyInputError(); // null on create is meaningless
    out.username = creds.username;
    out.password = creds.password;
  }
  return out;
}

function parseUpdate(body) {
  rejectUnknownKeys(body);
  const out = {};
  if (body.type !== undefined) out.type = validateType(body.type);
  if (body.host !== undefined) out.host = validateHost(body.host);
  if (body.port !== undefined) out.port = validatePort(body.port);
  if (body.is_active !== undefined) out.is_active = validateIsActive(body.is_active);
  const creds = validateCredentials(body, { allowOmitted: true });
  if (creds.username !== undefined) {
    out.username = creds.username;
    out.password = creds.password;
  }
  return out;
}

function ownerOrNotFound(row, queries) {
  const safe = queries.toOwnerRecord(row);
  if (!safe) {
    const err = new Error('Runtime returned a malformed proxy record');
    err.status = 502;
    err.code = 'RUNTIME_UPSTREAM';
    throw err;
  }
  return safe;
}

const router = express.Router();

router.get('/', (req, res) => {
  rejectQuery(req);
  const db = getDatabase();
  const queries = createProxyQueries(db);
  const list = queries.getAll()
    .map((row) => ownerOrNotFound(row, queries));
  res.json(list);
});

router.get('/:proxyId', (req, res) => {
  rejectQuery(req);
  if (!isCanonicalProxyId(req.params.proxyId)) throw proxyInputError();
  const db = getDatabase();
  const queries = createProxyQueries(db);
  const row = queries.getById(Number(req.params.proxyId));
  if (!row) throw proxyNotFound();
  res.json(ownerOrNotFound(row, queries));
});

router.post('/', (req, res) => {
  rejectQuery(req);
  checkBodyBound(req.body);
  const data = parseCreate(req.body || {});
  const db = getDatabase();
  const queries = createProxyQueries(db);
  if (queries.findByHostPort(data.host, data.port)) throw duplicateError();
  const created = queries.create(data);
  res.status(201).json(ownerOrNotFound(created, queries));
});

router.put('/:proxyId', (req, res) => {
  rejectQuery(req);
  checkBodyBound(req.body);
  if (!isCanonicalProxyId(req.params.proxyId)) throw proxyInputError();
  const data = parseUpdate(req.body || {});
  const db = getDatabase();
  const queries = createProxyQueries(db);
  const id = Number(req.params.proxyId);
  const current = queries.getById(id);
  if (!current) throw proxyNotFound();
  const effectiveHost = data.host !== undefined ? data.host : current.host;
  const effectivePort = data.port !== undefined ? data.port : current.port;
  const clash = queries.findByHostPort(effectiveHost, effectivePort);
  if (clash && clash.id !== id) throw duplicateError();
  const updated = queries.updateV1(id, data);
  res.json(ownerOrNotFound(updated, queries));
});

router.delete('/:proxyId', asyncHandler(async (req, res) => {
  rejectQuery(req);
  if (!isCanonicalProxyId(req.params.proxyId)) throw proxyInputError();
  const db = getDatabase();
  const queries = createProxyQueries(db);
  const id = Number(req.params.proxyId);
  const current = queries.getById(id);
  if (!current) throw proxyNotFound();
  // PROXY_IN_USE delete protection inside the same owner runtime: never
  // clear profile assignments implicitly (the FK would SET NULL).
  if (queries.countReferences(id) > 0) throw inUseError();
  queries.delete(id);
  res.status(204).send();
}));

module.exports = router;
module.exports.isCanonicalProxyId = isCanonicalProxyId;
