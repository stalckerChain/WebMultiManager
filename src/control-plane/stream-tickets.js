'use strict';

/**
 * One-use authenticated stream tickets (WMM-20260925-02 §4.1/§4.2).
 *
 * - Token: 32 cryptographically random bytes, base64url without padding.
 *   Only SHA-256(token) is stored (`token_hash`); the plaintext never
 *   touches SQLite, logs, audit, errors or reports.
 * - TTL exactly 60 s. Consumption is a conditional UPDATE bound to
 *   token hash + user/session/profile/instance + unexpired + unused +
 *   unrevoked, so exactly one concurrent upgrade wins. A transparent
 *   same-session handshake retry within a short grace window reuses the
 *   already-consumed ticket instead of failing: browsers may resend the
 *   identical upgrade (same token) when the first TCP/TLS attempt dies
 *   before a response arrives, and failing that retry strands the viewer.
 * - No raw SQL outside this module: routes and WebSocket handlers use only
 *   these functions.
 */

const crypto = require('crypto');

const STREAM_TICKET_TTL_MS = 60 * 1000;
// Idempotent same-session retry window after first consumption. Covers a
// transparent browser handshake retry of the identical upgrade; any other
// caller still sees single-use semantics (different session/user/instance
// or an older ticket gets null).
const STREAM_TICKET_RETRY_GRACE_MS = 15 * 1000;
const STREAM_TICKET_RETENTION_MS = 24 * 60 * 60 * 1000;
const STREAM_TICKET_BYTES = 32;
const STREAM_PROTOCOL_PREFIX = 'webmm.stream.';
const STREAM_CLEANUP_LIMIT = 1000;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function randomTicketId() {
  return crypto.randomUUID();
}

/**
 * Generate a ticket token: 32 random bytes, base64url, no padding.
 * @returns {string} 43-char token
 */
function generateTicketToken() {
  return crypto.randomBytes(STREAM_TICKET_BYTES).toString('base64url');
}

/**
 * Format the single `Sec-WebSocket-Protocol` value for a token.
 */
function protocolForToken(token) {
  return `${STREAM_PROTOCOL_PREFIX}${token}`;
}

/**
 * Parse a `Sec-WebSocket-Protocol` header value back to the raw token.
 * Returns null unless it is exactly one `webmm.stream.<token>` value.
 */
function tokenFromProtocolHeader(value) {
  if (typeof value !== 'string') return null;
  const parts = value.split(',').map((p) => p.trim()).filter((p) => p.length > 0);
  if (parts.length !== 1) return null;
  const single = parts[0];
  if (!single.startsWith(STREAM_PROTOCOL_PREFIX)) return null;
  const token = single.slice(STREAM_PROTOCOL_PREFIX.length);
  // 32 bytes base64url unpadded = 43 chars from the url-safe alphabet.
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return token;
}

function toIsoUtcMs(ms) {
  return new Date(ms).toISOString();
}

/**
 * Bounded cleanup of stale ticket rows. Runs on creation, consumption and
 * startup. Removes rows expired longer than the 24 h retention bound.
 * @returns {number} removed row count
 */
function cleanupStreamTickets(database, nowMs = Date.now()) {
  const cutoff = toIsoUtcMs(nowMs - STREAM_TICKET_RETENTION_MS);
  const info = database.prepare(
    `DELETE FROM cp_stream_tickets WHERE rowid IN (
       SELECT rowid FROM cp_stream_tickets WHERE expires_at <= ? LIMIT ?
     )`
  ).run(cutoff, STREAM_CLEANUP_LIMIT);
  return info && typeof info.changes === 'number' ? info.changes : 0;
}

/**
 * Create a one-use ticket bound to user/session/profile/instance.
 * Runs bounded cleanup first. Returns the public token once; callers must
 * not persist it — only the hash is stored.
 */
function createStreamTicket(database, {
  userId,
  sessionHash,
  profileId,
  browserInstanceId,
  nowMs = Date.now(),
} = {}) {
  if (typeof userId !== 'string' || userId.length === 0) {
    throw Object.assign(new Error('Invalid ticket owner'), { code: 'INVALID_STREAM_TICKET' });
  }
  if (typeof sessionHash !== 'string' || sessionHash.length === 0) {
    throw Object.assign(new Error('Invalid ticket session'), { code: 'INVALID_STREAM_TICKET' });
  }
  if (typeof profileId !== 'string' || profileId.length === 0) {
    throw Object.assign(new Error('Invalid ticket profile'), { code: 'INVALID_STREAM_TICKET' });
  }
  if (typeof browserInstanceId !== 'string' || browserInstanceId.length === 0) {
    throw Object.assign(new Error('Invalid ticket instance'), { code: 'INVALID_STREAM_TICKET' });
  }
  cleanupStreamTickets(database, nowMs);
  const token = generateTicketToken();
  const ticketId = randomTicketId();
  const createdAt = toIsoUtcMs(nowMs);
  const expiresAt = toIsoUtcMs(nowMs + STREAM_TICKET_TTL_MS);
  database.prepare(
    `INSERT INTO cp_stream_tickets
       (ticket_id, token_hash, user_id, session_hash, profile_id, browser_instance_id, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(ticketId, sha256Hex(token), userId, sessionHash, profileId, browserInstanceId, createdAt, expiresAt);
  return { ticketId, token, expiresAt };
}

/**
 * Atomically consume a ticket. Exactly one concurrent caller wins; every
 * other outcome (unknown/expired/used/revoked/binding mismatch) returns
 * null so the gateway maps them to a single STREAM_UNAUTHORIZED.
 * @returns {Object|null} ticket row snapshot { ticketId, userId, sessionHash, profileId, browserInstanceId, expiresAt }
 */
function consumeStreamTicket(database, {
  token,
  userId,
  sessionHash,
  profileId,
  browserInstanceId,
  nowMs = Date.now(),
} = {}) {
  if (typeof token !== 'string' || token.length === 0) return null;
  const now = toIsoUtcMs(nowMs);
  const usedAt = toIsoUtcMs(nowMs);
  const info = database.prepare(
    `UPDATE cp_stream_tickets
       SET used_at = ?
     WHERE token_hash = ?
       AND user_id = ?
       AND session_hash = ?
       AND profile_id = ?
       AND browser_instance_id = ?
       AND expires_at > ?
       AND used_at IS NULL
       AND revoked_at IS NULL`
  ).run(usedAt, sha256Hex(token), userId, sessionHash, profileId, browserInstanceId, now);
  if (!info || info.changes !== 1) {
    cleanupStreamTickets(database, nowMs);
    return null;
  }
  const row = database.prepare(
    'SELECT ticket_id, user_id, session_hash, profile_id, browser_instance_id, expires_at, used_at FROM cp_stream_tickets WHERE token_hash = ?'
  ).get(sha256Hex(token));
  cleanupStreamTickets(database, nowMs);
  if (!row) return null;
  return {
    ticketId: row.ticket_id,
    userId: row.user_id,
    sessionHash: row.session_hash,
    profileId: row.profile_id,
    browserInstanceId: row.browser_instance_id,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
  };
}

/**
 * Gateway consumption: the public WebSocket path carries no profile/instance
 * (no query by contract), so the fixed profile/instance come from the ticket
 * row itself. Binding is enforced on user + session; the returned fixed
 * profile/instance route the private bridge, which re-proves ownership and
 * running state through lifecycle-owned state. Select + conditional UPDATE
 * run in one transaction, so exactly one concurrent upgrade wins and every
 * other outcome returns null (single STREAM_UNAUTHORIZED mapping).
 */
function consumeStreamTicketForSession(database, {
  token,
  userId,
  sessionHash,
  nowMs = Date.now(),
} = {}) {
  if (typeof token !== 'string' || token.length === 0) return null;
  if (typeof userId !== 'string' || userId.length === 0) return null;
  if (typeof sessionHash !== 'string' || sessionHash.length === 0) return null;
  const hash = sha256Hex(token);
  const consumeTx = database.transaction((tokenHash) => {
    const row = database.prepare(
      `SELECT ticket_id, user_id, session_hash, profile_id, browser_instance_id, expires_at, used_at, revoked_at
       FROM cp_stream_tickets WHERE token_hash = ?`
    ).get(tokenHash);
    if (!row) return null;
    if (row.user_id !== userId || row.session_hash !== sessionHash) return null;
    if (row.revoked_at) return null;
    if (Number.isNaN(Date.parse(row.expires_at)) || Date.parse(row.expires_at) <= nowMs) return null;
    if (!row.used_at) {
      const usedAt = toIsoUtcMs(nowMs);
      const info = database.prepare(
        `UPDATE cp_stream_tickets SET used_at = ?
         WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL`
      ).run(usedAt, tokenHash);
      if (!info || info.changes !== 1) return null;
      return {
        ticketId: row.ticket_id,
        userId: row.user_id,
        sessionHash: row.session_hash,
        profileId: row.profile_id,
        browserInstanceId: row.browser_instance_id,
        expiresAt: row.expires_at,
        usedAt,
      };
    }
    // Already consumed: tolerate a transparent same-session handshake retry
    // within the grace window (same user/session/instance, unexpired). The
    // retrying viewer proceeds to its own bridge; both viewers are tracked
    // and scoped close still applies to the shared ticket/instance.
    if (Date.parse(row.used_at) + STREAM_TICKET_RETRY_GRACE_MS < nowMs) return null;
    return {
      ticketId: row.ticket_id,
      userId: row.user_id,
      sessionHash: row.session_hash,
      profileId: row.profile_id,
      browserInstanceId: row.browser_instance_id,
      expiresAt: row.expires_at,
      usedAt: row.used_at,
    };
  });
  const result = consumeTx(hash);
  cleanupStreamTickets(database, nowMs);
  return result;
}

/**
 * Revoke all unused tickets of one session (logout / session invalidation).
 * @returns {number} revoked row count
 */
function revokeSessionTickets(database, sessionHash, nowMs = Date.now()) {
  if (typeof sessionHash !== 'string' || sessionHash.length === 0) return 0;
  const info = database.prepare(
    `UPDATE cp_stream_tickets SET revoked_at = ?
     WHERE session_hash = ? AND used_at IS NULL AND revoked_at IS NULL`
  ).run(toIsoUtcMs(nowMs), sessionHash);
  return info && typeof info.changes === 'number' ? info.changes : 0;
}

/** Revoke unused tickets for a disabled user (all their sessions). */
function revokeUserTickets(database, userId, nowMs = Date.now()) {
  if (typeof userId !== 'string' || userId.length === 0) return 0;
  const info = database.prepare(
    `UPDATE cp_stream_tickets SET revoked_at = ?
     WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL`
  ).run(toIsoUtcMs(nowMs), userId);
  return info && typeof info.changes === 'number' ? info.changes : 0;
}

/**
 * Revoke all unused tickets of one browser instance (Stop path: only the
 * stopped instance is affected).
 * @returns {number} revoked row count
 */
function revokeInstanceTickets(database, { userId, browserInstanceId } = {}, nowMs = Date.now()) {
  if (typeof userId !== 'string' || userId.length === 0) return 0;
  if (typeof browserInstanceId !== 'string' || browserInstanceId.length === 0) return 0;
  const info = database.prepare(
    `UPDATE cp_stream_tickets SET revoked_at = ?
     WHERE user_id = ? AND browser_instance_id = ? AND used_at IS NULL AND revoked_at IS NULL`
  ).run(toIsoUtcMs(nowMs), userId, browserInstanceId);
  return info && typeof info.changes === 'number' ? info.changes : 0;
}

module.exports = {
  STREAM_TICKET_TTL_MS,
  STREAM_TICKET_RETRY_GRACE_MS,
  STREAM_TICKET_RETENTION_MS,
  STREAM_TICKET_BYTES,
  STREAM_PROTOCOL_PREFIX,
  sha256Hex,
  generateTicketToken,
  protocolForToken,
  tokenFromProtocolHeader,
  cleanupStreamTickets,
  createStreamTicket,
  consumeStreamTicket,
  consumeStreamTicketForSession,
  revokeSessionTickets,
  revokeUserTickets,
  revokeInstanceTickets,
};
