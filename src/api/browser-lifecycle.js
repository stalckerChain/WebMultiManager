'use strict';

/**
 * Narrow runtime-internal browser lifecycle adapter (WMM-20260922-03 §6.3).
 *
 * Bearer-authenticated (global authMiddleware in core/app.js) literal routes:
 *   POST /api/browser-lifecycle/:profileId/start
 *   POST /api/browser-lifecycle/:profileId/stop
 *   GET  /api/browser-lifecycle/:profileId/status
 *
 * Delegates to BrowserLifecycleService + LocalXvfbRuntime only. Never
 * exposes legacy type/clean/cookie/autologin, CDP, VNC/websockify, stream,
 * bulk or automation endpoints. Responses are the safe DTO only:
 * { profile_id, browser_instance_id, state, updated_at, failure? }.
 * No PID/display/port/CDP/VNC/argv/path/credential/Docker/raw error leaves.
 */

const express = require('express');
const crypto = require('crypto');
const { notFound, conflict, badRequest, badGateway, serviceUnavailable, serverError, asyncHandler } = require('./errors');
const { createBrowserLifecycleService } = require('../browser-composition');
const { toIsoUtc } = require('../core/iso-time');

const PROFILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 4 * 1024;

function toSafeDto(statusResult) {
  if (!statusResult || typeof statusResult !== 'object') return null;
  const profileId = statusResult.profile_id;
  const state = statusResult.state;
  if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) return null;
  if (!['starting', 'running', 'stopping', 'stopped', 'failed'].includes(state)) return null;
  const dto = {
    profile_id: profileId,
    browser_instance_id: statusResult.browser_instance_id === null || statusResult.browser_instance_id === undefined
      ? null
      : String(statusResult.browser_instance_id),
    state,
    updated_at: toIsoUtc(statusResult.updated_at),
  };
  if (dto.browser_instance_id !== null && !PROFILE_ID_RE.test(dto.browser_instance_id)) return null;
  if (state === 'failed') {
    const code = statusResult.failure && typeof statusResult.failure.code === 'string'
      ? statusResult.failure.code
      : 'BROWSER_START_FAILED';
    const safeCode = code === 'BROWSER_START_REJECTED' ? code : 'BROWSER_START_FAILED';
    dto.failure = {
      code: safeCode,
      message: safeCode === 'BROWSER_START_REJECTED'
        ? 'Browser launch configuration is invalid'
        : 'Browser failed to start',
    };
  }
  return dto;
}

function rejectQuery(req) {
  if (req.query && Object.keys(req.query).length > 0) {
    throw badRequest('Query parameters are not accepted');
  }
}

function checkEmptyBody(req) {
  const body = req.body === undefined ? {} : req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('Request body must be an empty JSON object');
  }
  if (Object.keys(body).length > 0) {
    throw badRequest('Request body must be an empty JSON object');
  }
  try {
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_BODY_BYTES) {
      throw badRequest('Request body is too large');
    }
  } catch (err) {
    if (err && err.status === 400) throw err;
    throw badRequest('Request body must be an empty JSON object');
  }
  return {};
}

function checkProfileId(req) {
  const profileId = String(req.params.profileId || '');
  if (!PROFILE_ID_RE.test(profileId)) {
    throw badRequest('Invalid profile id');
  }
  return profileId.toLowerCase();
}

function mapStartError(err) {
  if (!err) return null;
  if (err.code === 'PROFILE_NOT_FOUND' || err.name === 'ProfileNotFoundError') {
    return notFound('Профиль');
  }
  if (err.code === 'PROFILE_BUSY' || err.name === 'ProfileBusyError') {
    const e = conflict('Профиль уже запущен');
    e.code = 'PROFILE_BUSY';
    return e;
  }
  if (err.code === 'PROFILE_DIR_NOT_FOUND' || err.name === 'ProfileDirNotFoundError'
    || err.code === 'BROWSER_NOT_INSTALLED' || err.name === 'BrowserNotInstalledError') {
    const e = conflict('Browser launch configuration is invalid');
    e.code = 'BROWSER_START_REJECTED';
    return e;
  }
  if (err.code === 'BROWSER_START_REJECTED') {
    const e = conflict('Browser launch configuration is invalid');
    e.code = 'BROWSER_START_REJECTED';
    return e;
  }
  if (err.code === 'RUNTIME_UNSUPPORTED_PLATFORM' || err.name === 'RuntimeUnsupportedPlatformError'
    || err.code === 'RUNTIME_RESOURCE_EXHAUSTED' || err.name === 'RuntimeResourceExhaustedError') {
    const e = serviceUnavailable('Browser failed to start');
    e.code = 'BROWSER_START_FAILED';
    return e;
  }
  if (err.code === 'RUNTIME_SHUTTING_DOWN' || err.name === 'RuntimeShuttingDownError') {
    const e = serverError('Browser failed to start');
    e.code = 'BROWSER_START_FAILED';
    return e;
  }
  const e = badGateway('Browser failed to start');
  e.code = 'BROWSER_START_FAILED';
  return e;
}

// Production post-start wiring, identical to the legacy router
// (src/api/browser.js): cookies application, CDP extension loading, manual
// autologin tab reset and the profile-info tab all run inside the service.
// Without these modules a v1-started browser would silently miss behavior
// the legacy path provides. Direct requires mirror the legacy module's own
// lazy resolution and avoid import cycles; the legacy router keeps the only
// test seams.
function productionServiceDeps() {
  const deps = {};
  try {
    deps.cdpClient = require('../cdp/client');
    deps.extensionCatalogue = new (require('../services/extension-catalogue').ExtensionCatalogue)();
    deps.cookieInject = require('../cookie/inject');
    deps.profileTabs = require('../cdp/profile-tabs');
  } catch { /* post-start steps degrade to warn-only skips */ }
  return deps;
}

function serviceForReq() {
  return createBrowserLifecycleService();
}

const router = express.Router();

router.post('/:profileId/start', asyncHandler(async (req, res) => {
  const profileId = checkProfileId(req);
  rejectQuery(req);
  checkEmptyBody(req);
  const service = createBrowserLifecycleService(productionServiceDeps());
  const ownerId = `manual:${crypto.randomUUID()}`;
  try {
    // The public contract carries no run/wallet options: empty body and no
    // query by validation above, so this is always a plain manual start.
    // mmPort mirrors the legacy router (profile-info tab target).
    await service.start({ profileId, ownerType: 'manual', ownerId, body: {}, query: {}, mmPort: req.socket ? req.socket.localPort : null });
  } catch (err) {
    const mapped = mapStartError(err);
    if (mapped) throw mapped;
    throw err;
  }
  const statusResult = await service.getStatus({ profileId });
  const dto = toSafeDto(statusResult);
  if (!dto) throw serviceUnavailable('Browser status is unavailable');
  // Synchronous readiness: the service awaited the full chain, so a fresh
  // start reports running; a stale starting projection reports starting.
  return res.status(dto.state === 'running' ? 200 : 202).json(dto);
}));

router.post('/:profileId/stop', asyncHandler(async (req, res) => {
  const profileId = checkProfileId(req);
  rejectQuery(req);
  checkEmptyBody(req);
  const service = serviceForReq();
  try {
    await service.stop({ profileId });
  } catch (err) {
    if (err && (err.code === 'PROFILE_NOT_FOUND' || err.name === 'ProfileNotFoundError')) {
      throw notFound('Профиль');
    }
    if (err && (err.code === 'PROFILE_BUSY' || err.name === 'ProfileBusyError')) {
      // A manual operation must never settle an automation-owned lease. Only
      // an already-stopped profile retains idempotent stop semantics.
      const statusResult = await service.getStatus({ profileId }).catch(() => null);
      if (statusResult && ['starting', 'running', 'stopping'].includes(statusResult.state)) {
        const busy = conflict('Profile browser is busy');
        busy.code = 'PROFILE_BUSY';
        throw busy;
      }
      const dto = toSafeDto(statusResult) || {
        profile_id: profileId,
        browser_instance_id: null,
        state: 'stopped',
        updated_at: new Date().toISOString(),
      };
      return res.status(200).json(dto);
    }
    const mapped = mapStartError(err);
    if (mapped) throw mapped;
    throw err;
  }
  const statusResult = await service.getStatus({ profileId });
  const dto = toSafeDto(statusResult) || {
    profile_id: profileId,
    browser_instance_id: null,
    state: 'stopped',
    updated_at: new Date().toISOString(),
  };
  return res.status(200).json(dto);
}));

router.get('/:profileId/status', asyncHandler(async (req, res) => {
  const profileId = checkProfileId(req);
  rejectQuery(req);
  const service = serviceForReq();
  try {
    const statusResult = await service.getStatus({ profileId });
    const dto = toSafeDto(statusResult);
    if (!dto) throw serviceUnavailable('Browser status is unavailable');
    return res.status(200).json(dto);
  } catch (err) {
    if (err && (err.code === 'PROFILE_NOT_FOUND' || err.name === 'ProfileNotFoundError')) {
      throw notFound('Профиль');
    }
    throw err;
  }
}));

module.exports = router;
module.exports.toSafeDto = toSafeDto;
