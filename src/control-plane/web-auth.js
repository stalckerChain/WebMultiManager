'use strict';

/**
 * Control-plane web identity: session middleware, CSRF/Origin protection,
 * login rate limiting (WMM-20260921-01 §4.1 items 4-6).
 *
 * - Session identity comes only from the `webmm_session` HttpOnly cookie.
 * - State-changing endpoints (all POST here) require:
 *   (a) `x-csrf-token` matching the session's stored CSRF hash, and
 *   (b) Origin validation when an Origin/Referer header is present
 *       (must match the request Host).
 * - Login is rate-limited (memory store, existing express-rate-limit dep).
 * - No request field/query/header may select userId, image or Docker options:
 *   userId derives exclusively from the verified session (enforced in
 *   routes.js — there is simply no such input plumbed through).
 */

const rateLimit = require('express-rate-limit');
const { verifySession, verifyCsrf, parseSessionCookie } = require('./sessions');

function getControlPlaneDb() {
  return require('./db').getControlPlaneDb();
}

function getRequestHost(req) {
  const host = req.get('host') || '';
  return host.split(',')[0].trim().toLowerCase();
}

function originHost(value) {
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Origin validation: when Origin or Referer is present it must match Host.
 * Missing headers (curl/internal clients) are allowed — CSRF token still
 * required for mutations.
 */
function checkOrigin(req) {
  const origin = req.get('origin');
  const referer = req.get('referer');
  const host = getRequestHost(req);
  const candidate = origin || referer;
  if (!candidate) return true;
  const oHost = originHost(candidate);
  if (!oHost) return false;
  return oHost === host;
}

function requireSession(req, res, next) {
  let database;
  try {
    database = getControlPlaneDb();
  } catch {
    return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane database is not initialized' } });
  }
  const rawId = parseSessionCookie(req.get('cookie') || '');
  if (!rawId) {
    return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
  }
  const verified = verifySession(database, rawId);
  if (!verified) {
    return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or expired session' } });
  }
  req.cpUser = verified.user;
  req.cpSessionId = rawId;
  req.cpSession = verified.session;
  next();
}

/**
 * CSRF + Origin guard for state-changing endpoints. Must run AFTER
 * requireSession.
 */
function requireCsrf(req, res, next) {
  if (!checkOrigin(req)) {
    return res.status(403).json({ error: { code: 'CSRF_FAILED', message: 'Origin check failed' } });
  }
  let database;
  try {
    database = getControlPlaneDb();
  } catch {
    return res.status(503).json({ error: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control plane database is not initialized' } });
  }
  const token = req.get('x-csrf-token') || req.get('x-xsrf-token');
  if (!verifyCsrf(database, req.cpSessionId, token)) {
    return res.status(403).json({ error: { code: 'CSRF_FAILED', message: 'CSRF validation failed' } });
  }
  next();
}

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many login attempts' } },
});

module.exports = {
  requireSession,
  requireCsrf,
  checkOrigin,
  loginLimiter,
};
