'use strict';

/**
 * Runtime-private cookie adapter (WMM-20260928-02 §5).
 *
 * Bearer-authenticated via the global runtime authMiddleware (core/app.js);
 * this router owns exactly five literal operations and nothing else:
 *   GET    /api/cookies-runtime/:profileId
 *   POST   /api/cookies-runtime/:profileId/import
 *   GET    /api/cookies-runtime/:profileId/export/json
 *   GET    /api/cookies-runtime/:profileId/export/netscape
 *   DELETE /api/cookies-runtime/:profileId
 *
 * The legacy desktop router (src/api/cookies.js) is retained on disk for
 * history/tests but is NOT part of the v1 map: it writes untrusted content
 * to a shared tmp file and relays raw parser/CDP details. This adapter
 * parses strictly in memory, replaces the pending one-shot queue
 * transactionally, never starts/stops/reconciles the browser, and never
 * returns raw `details`, stacks, CDP bodies, filesystem data, Bearer tokens
 * or upstream URLs.
 *
 * Import stays a one-shot queue for the existing CDP apply at browser start
 * (src/cookie/inject.js, unchanged). Export of a running profile reads CDP;
 * export of a stopped profile reads the pending queue. Errors are stable:
 * INVALID_COOKIE_INPUT (400), PROFILE_NOT_FOUND (404), RUNTIME_UNAVAILABLE
 * (503: timeout/disconnect/malformed/oversized/CDP failure without raw
 * cause). The lifecycle log keeps the count-only record.
 */

const express = require('express');
const { getDatabase, createCookieQueries, createProfileQueries } = require('../db');
const { badRequest, notFound, serviceUnavailable, asyncHandler } = require('./errors');
const {
  parseCookieImportString,
  serializeCookiesToNetscape,
  MAX_COOKIE_IMPORT_BYTES,
} = require('../cookie/parse-cookies');

const PROFILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Test seams: replaced without network, browser or the singleton DB.
// Passing null/undefined restores the production modules.
const originalInject = require('../cookie/inject');

let deps = {
  databaseProvider: getDatabase,
  profileQueriesFactory: createProfileQueries,
  cookieQueriesFactory: createCookieQueries,
  cookieInject: originalInject,
  cdpPortReader: null,
};

function setCookiesRuntimeDepsForTesting(overrides) {
  if (overrides == null) {
    deps = {
      databaseProvider: getDatabase,
      profileQueriesFactory: createProfileQueries,
      cookieQueriesFactory: createCookieQueries,
      cookieInject: originalInject,
      cdpPortReader: null,
    };
    return;
  }
  deps = { ...deps, ...overrides };
}

function cookieInputError() {
  const err = badRequest('Invalid cookie input');
  err.code = 'INVALID_COOKIE_INPUT';
  return err;
}

function profileNotFound() {
  const err = notFound('Профиль');
  err.code = 'PROFILE_NOT_FOUND';
  return err;
}

function runtimeUnavailable() {
  const err = serviceUnavailable('Runtime service is unavailable');
  err.code = 'RUNTIME_UNAVAILABLE';
  return err;
}

function rejectQuery(req) {
  if (req.query && Object.keys(req.query).length > 0) throw cookieInputError();
}

function checkProfileId(req) {
  const profileId = String(req.params.profileId || '');
  if (!PROFILE_ID_RE.test(profileId)) throw cookieInputError();
  return profileId.toLowerCase();
}

function checkImportBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw cookieInputError();
  const keys = Object.keys(body);
  if (keys.length !== 2 || !keys.includes('format') || !keys.includes('content')) {
    throw cookieInputError();
  }
  const { format, content } = body;
  if (format !== 'json' && format !== 'netscape') throw cookieInputError();
  if (typeof content !== 'string' || content.length === 0) throw cookieInputError();
  try {
    if (Buffer.byteLength(content, 'utf8') > MAX_COOKIE_IMPORT_BYTES) throw cookieInputError();
  } catch (err) {
    if (err && (err.status === 400 || err.code === 'INVALID_COOKIE_INPUT')) throw err;
    throw cookieInputError();
  }
  return { format, content };
}

/** Safe owner DTO: pending-queue/CDP fields only, no profile paths or runtime internals. */
function toSafeCookieDto(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (typeof row.name !== 'string' || typeof row.value !== 'string' || typeof row.domain !== 'string') {
    return null;
  }
  const sameSite = row.same_site !== undefined ? row.same_site : row.sameSite;
  return {
    name: row.name,
    value: row.value,
    domain: row.domain,
    path: row.path || '/',
    expires: Number.isInteger(row.expires) ? row.expires : -1,
    http_only: row.http_only !== undefined ? !!row.http_only : !!row.httpOnly,
    secure: !!row.secure,
    same_site: typeof sameSite === 'string' ? sameSite : 'Lax',
  };
}

function serializeCookieList(rows) {
  if (!Array.isArray(rows)) return null;
  const out = [];
  for (const row of rows) {
    const item = toSafeCookieDto(row);
    if (!item) return null;
    out.push(item);
  }
  return out;
}

function getProfileOrThrow(profileQueries, profileId) {
  let profile = null;
  try {
    profile = profileQueries.getById(profileId);
  } catch {
    throw runtimeUnavailable();
  }
  if (!profile) throw profileNotFound();
  return profile;
}

function resolveCdpPort(profileId) {
  if (deps.cdpPortReader) return deps.cdpPortReader(profileId);
  try {
    return require('../runtime-provider').getCdpPort(profileId);
  } catch {
    return null;
  }
}

const router = express.Router();

router.get('/:profileId', (req, res) => {
  rejectQuery(req);
  const profileId = checkProfileId(req);
  const db = deps.databaseProvider();
  const profileQueries = deps.profileQueriesFactory(db);
  getProfileOrThrow(profileQueries, profileId);
  const cookieQueries = deps.cookieQueriesFactory(db);
  let rows;
  try {
    rows = cookieQueries.getByProfileId(profileId);
  } catch {
    throw runtimeUnavailable();
  }
  const list = serializeCookieList(rows);
  if (!list) throw runtimeUnavailable();
  res.json(list);
});

router.post('/:profileId/import', (req, res) => {
  rejectQuery(req);
  const profileId = checkProfileId(req);
  const { format, content } = checkImportBody(req.body);
  const db = deps.databaseProvider();
  const profileQueries = deps.profileQueriesFactory(db);
  getProfileOrThrow(profileQueries, profileId);
  let records;
  try {
    records = parseCookieImportString(format, content);
  } catch (err) {
    if (err && err.code === 'INVALID_COOKIE_INPUT') throw cookieInputError();
    throw runtimeUnavailable();
  }
  const cookieQueries = deps.cookieQueriesFactory(db);
  try {
    cookieQueries.replaceQueue(profileId, records);
  } catch {
    throw runtimeUnavailable();
  }
  res.json({ count: records.length });
});

async function readExportCookies(profile, profileId) {
  if (profile.status === 'running') {
    const port = resolveCdpPort(profileId);
    if (!port) throw runtimeUnavailable();
    let cdpCookies;
    try {
      cdpCookies = await deps.cookieInject.getCookiesFromCdp(port);
    } catch {
      throw runtimeUnavailable();
    }
    if (!Array.isArray(cdpCookies)) throw runtimeUnavailable();
    // getCookiesFromCdp already returns DB/API-shaped records.
    const list = serializeCookieList(cdpCookies);
    if (!list) throw runtimeUnavailable();
    return list;
  }
  const db = deps.databaseProvider();
  const cookieQueries = deps.cookieQueriesFactory(db);
  let rows;
  try {
    rows = cookieQueries.getByProfileId(profileId);
  } catch {
    throw runtimeUnavailable();
  }
  const list = serializeCookieList(rows);
  if (!list) throw runtimeUnavailable();
  return list;
}

router.get('/:profileId/export/json', asyncHandler(async (req, res) => {
  rejectQuery(req);
  const profileId = checkProfileId(req);
  const db = deps.databaseProvider();
  const profileQueries = deps.profileQueriesFactory(db);
  const profile = getProfileOrThrow(profileQueries, profileId);
  const list = await readExportCookies(profile, profileId);
  res.json(list);
}));

router.get('/:profileId/export/netscape', asyncHandler(async (req, res) => {
  rejectQuery(req);
  const profileId = checkProfileId(req);
  const db = deps.databaseProvider();
  const profileQueries = deps.profileQueriesFactory(db);
  const profile = getProfileOrThrow(profileQueries, profileId);
  const list = await readExportCookies(profile, profileId);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(serializeCookiesToNetscape(list));
}));

router.delete('/:profileId', (req, res) => {
  rejectQuery(req);
  const profileId = checkProfileId(req);
  const db = deps.databaseProvider();
  const profileQueries = deps.profileQueriesFactory(db);
  getProfileOrThrow(profileQueries, profileId);
  const cookieQueries = deps.cookieQueriesFactory(db);
  try {
    cookieQueries.deleteByProfileId(profileId);
  } catch {
    throw runtimeUnavailable();
  }
  res.status(204).send();
});

module.exports = router;
module.exports.setCookiesRuntimeDepsForTesting = setCookiesRuntimeDepsForTesting;
module.exports.toSafeCookieDto = toSafeCookieDto;
module.exports.serializeCookieList = serializeCookieList;
