'use strict';

/**
 * Runtime-private proxy operations adapter (WMM-20261207-03).
 *
 * Bearer-authenticated via the global runtime authMiddleware (core/app.js);
 * this router owns exactly two literal operations and nothing else:
 *   POST /api/internal/proxy-ops/:proxyId/check
 *   POST /api/internal/proxy-ops/import
 *
 * Single check = rotate (only when proxy_rotation_url is already set) →
 * 3s sleep → check → persist (last_ip/is_active/type) → timezone → location.
 * Import = bounded text parse (no network) → dedup by host:port → counters.
 *
 * The response of check is an allowlist {ok, ip, timezone, error}; the
 * response of import is {count, duplicate_count}. Credentials, rotation URLs
 * and proxy strings never leave this boundary. The legacy router
 * (src/api/proxies.js) stays unmounted — /api/proxies keeps answering 404
 * for check/import/timezone (tests/unit/proxies-runtime.test.js).
 */

const express = require('express');
const { getDatabase, createProxyQueries } = require('../db');
const { parseProxyList, normalizeHost } = require('../proxy/index');
const { badRequest, notFound, badGateway, asyncHandler } = require('./errors');
const { performProxyCheck, persistProxyCheckResult } = require('../services/proxy-check');
const { isCanonicalProxyId } = require('./proxies-runtime');

// Import text bound: proxyImportSchema allows up to 100000 characters; the
// JSON envelope adds a few bytes, so the byte bound is 128 KiB (separate
// from the 64 KiB CRUD body bound in proxies-runtime.js).
const IMPORT_MAX_TEXT_CHARS = 100000;
const IMPORT_MAX_BODY_BYTES = 128 * 1024;
const KNOWN_IMPORT_KEYS = new Set(['text']);

function proxyInputError() {
  const err = badRequest('Invalid proxy input');
  err.code = 'INVALID_PROXY_INPUT';
  return err;
}

function proxyNotFound() {
  const err = notFound('Proxy');
  err.code = 'PROXY_NOT_FOUND';
  return err;
}

function rejectQuery(req) {
  if (req.query && Object.keys(req.query).length > 0) throw proxyInputError();
}

function checkImportBodyBound(body) {
  try {
    if (Buffer.byteLength(JSON.stringify(body === undefined ? null : body), 'utf8') > IMPORT_MAX_BODY_BYTES) {
      throw proxyInputError();
    }
  } catch (err) {
    if (err && (err.status === 400 || err.code === 'INVALID_PROXY_INPUT')) throw err;
    throw proxyInputError();
  }
}

function parseImportText(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw proxyInputError();
  for (const key of Object.keys(body)) {
    if (!KNOWN_IMPORT_KEYS.has(key)) throw proxyInputError();
  }
  const text = body.text;
  if (typeof text !== 'string' || text.length === 0 || text.length > IMPORT_MAX_TEXT_CHARS) {
    throw proxyInputError();
  }
  return text;
}

const router = express.Router();

// POST /api/internal/proxy-ops/:proxyId/check — no body. 200 ok:false is a
// successful probe of a dead proxy; only rotation/transport failures are
// 502 (PROXY_ROTATION_FAILED for the guarded rotation path).
router.post('/:proxyId/check', asyncHandler(async (req, res) => {
  rejectQuery(req);
  if (!isCanonicalProxyId(req.params.proxyId)) throw proxyInputError();
  const db = getDatabase();
  const queries = createProxyQueries(db);
  const id = Number(req.params.proxyId);
  const proxy = queries.getById(id);
  if (!proxy) throw proxyNotFound();

  let result;
  try {
    result = await performProxyCheck(proxy);
  } catch (err) {
    const gatewayErr = badGateway(err.isRotationError ? 'Proxy rotation failed' : 'Proxy check failed');
    gatewayErr.code = err.isRotationError ? 'PROXY_ROTATION_FAILED' : 'PROXY_CHECK_FAILED';
    throw gatewayErr;
  }

  const tzResult = await persistProxyCheckResult(proxy, result, queries, db, { withTimezone: true });

  res.json({
    ok: Boolean(result && result.ok),
    ip: result && result.ok ? (result.ip || null) : null,
    timezone: tzResult && tzResult.ok ? (tzResult.timezone || null) : null,
    error: result && result.ok ? null : (result && result.error ? String(result.error) : 'Proxy check failed'),
  });
}));

// POST /api/internal/proxy-ops/import — {text}. No network: bounded parse
// + dedup by host:port against the catalogue. Answer carries counters only,
// never the parsed rows (no credential echo).
router.post('/import', asyncHandler(async (req, res) => {
  rejectQuery(req);
  checkImportBodyBound(req.body);
  const text = parseImportText(req.body);

  let proxies;
  try {
    proxies = parseProxyList(text);
  } catch {
    throw proxyInputError();
  }

  const db = getDatabase();
  const queries = createProxyQueries(db);
  let count = 0;
  let duplicateCount = 0;
  for (const proxy of proxies) {
    const normalized = { ...proxy, host: normalizeHost(proxy.host) };
    if (queries.findByHostPort(normalized.host, normalized.port)) {
      duplicateCount += 1;
      continue;
    }
    queries.create(normalized);
    count += 1;
  }

  res.status(201).json({ count, duplicate_count: duplicateCount });
}));

module.exports = router;
module.exports.IMPORT_MAX_TEXT_CHARS = IMPORT_MAX_TEXT_CHARS;
module.exports.IMPORT_MAX_BODY_BYTES = IMPORT_MAX_BODY_BYTES;
