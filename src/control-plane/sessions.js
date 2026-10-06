'use strict';

/**
 * Server-side sessions (WMM-20260921-01 §4.1 item 5).
 *
 * - Login creates a random 32-byte session identifier; only sha256(rawId) is
 *   stored (`session_hash`) with userId, creation/expiry/revocation metadata.
 * - Raw identifier is sent only in an HttpOnly, SameSite=Lax,
 *   path-scoped cookie (`webmm_session`). Production requires HTTPS (see
 *   docs/DEPLOY.md) and sets the Secure attribute; the dev loop
 *   (WEBMM_CP_DEV_MODE=true, plain HTTP) omits it so the browser keeps it.
 * - Each session carries a CSRF token (32 bytes hex); only its sha256 is
 *   stored (`csrf_hash`). Mutations must present it via `x-csrf-token`.
 * - Default TTL 24h, absolute. Logout revokes immediately. Disabling a user
 *   revokes all sessions (see users.js).
 */

const crypto = require('crypto');

const SESSION_COOKIE = 'webmm_session';
const SESSION_BYTES = 32;
const CSRF_BYTES = 32;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

function createSession(database, { userId, ttlMs = DEFAULT_TTL_MS }) {
  const rawId = randomHex(SESSION_BYTES);
  const csrfToken = randomHex(CSRF_BYTES);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  database.prepare(
    'INSERT INTO cp_sessions (session_hash, user_id, csrf_hash, expires_at) VALUES (?, ?, ?, ?)'
  ).run(sha256Hex(rawId), userId, sha256Hex(csrfToken), expiresAt);
  return { rawId, csrfToken, expiresAt };
}

function verifySession(database, rawId) {
  if (typeof rawId !== 'string' || rawId.length === 0) return null;
  const row = database.prepare('SELECT * FROM cp_sessions WHERE session_hash = ?').get(sha256Hex(rawId));
  if (!row) return null;
  if (row.revoked_at) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) return null;
  const user = database.prepare('SELECT * FROM cp_users WHERE user_id = ?').get(row.user_id);
  if (!user || user.disabled_at) return null;
  return { session: row, user };
}

/**
 * Rotate the session CSRF token (WMM-20260922-02 P1: CSRF survives reload).
 * Only the hash is stored, so the plaintext cannot be re-read after login;
 * a successful session restore (GET /api/v1/auth/me) issues a fresh token
 * and returns it in the response body. The previous token stops working
 * (last-writer-wins across tabs; restore runs once per page load).
 * Returns the new plaintext token, or null when the session is gone.
 */
function rotateCsrf(database, rawId) {
  if (typeof rawId !== 'string' || rawId.length === 0) return null;
  const csrfToken = randomHex(CSRF_BYTES);
  const info = database.prepare(
    'UPDATE cp_sessions SET csrf_hash = ? WHERE session_hash = ? AND revoked_at IS NULL'
  ).run(sha256Hex(csrfToken), sha256Hex(rawId));
  if (!info || info.changes === 0) return null;
  return csrfToken;
}

function verifyCsrf(database, rawId, token) {
  if (typeof token !== 'string' || token.length === 0) return false;
  const row = database.prepare('SELECT csrf_hash FROM cp_sessions WHERE session_hash = ?').get(sha256Hex(rawId));
  if (!row) return false;
  const a = Buffer.from(row.csrf_hash, 'utf8');
  const b = Buffer.from(sha256Hex(token), 'utf8');
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); } catch { return false; }
}

function revokeSession(database, rawId) {
  const now = new Date().toISOString();
  database.prepare('UPDATE cp_sessions SET revoked_at = ? WHERE session_hash = ? AND revoked_at IS NULL')
    .run(now, sha256Hex(String(rawId || '')));
}

function revokeAllUserSessions(database, userId) {
  const now = new Date().toISOString();
  database.prepare('UPDATE cp_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, userId);
}

function revokeOtherUserSessions(database, userId, keepRawId) {
  const now = new Date().toISOString();
  database.prepare('UPDATE cp_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND session_hash != ?')
    .run(now, userId, sha256Hex(String(keepRawId || '')));
}

function sessionCookieHeader(rawId, { secure = true } = {}) {
  // HttpOnly, Secure, SameSite=Lax, Path=/, Max-Age 24h.
  const parts = [`${SESSION_COOKIE}=${rawId}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${Math.floor(DEFAULT_TTL_MS / 1000)}`];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function clearSessionCookieHeader({ secure = true } = {}) {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function parseSessionCookie(header) {
  if (!header || typeof header !== 'string') return null;
  const pairs = header.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx < 0) continue;
    const name = pair.slice(0, idx).trim();
    if (name === SESSION_COOKIE) return decodeURIComponent(pair.slice(idx + 1).trim());
  }
  return null;
}

module.exports = {
  SESSION_COOKIE,
  DEFAULT_TTL_MS,
  sha256Hex,
  createSession,
  verifySession,
  rotateCsrf,
  verifyCsrf,
  revokeSession,
  revokeAllUserSessions,
  revokeOtherUserSessions,
  sessionCookieHeader,
  clearSessionCookieHeader,
  parseSessionCookie,
};
