'use strict';

/**
 * Control-plane users: normalized login, roles, bootstrap admin, operator
 * create/disable (WMM-20260921-01 §4.1 items 1-3,7).
 *
 * - userId: server-generated opaque hex (see user-ids.js), never from client.
 * - login: normalized (trim + lowercase) unique; display preserves input.
 * - roles: exactly 'admin' | 'user'. No arbitrary role editor in this task.
 * - bootstrap admin: created exactly once on EMPTY users table from
 *   WEBMM_BOOTSTRAP_ADMIN_LOGIN / WEBMM_BOOTSTRAP_ADMIN_PASSWORD. Missing or
 *   unsafe config on empty DB fails closed (throws). Reuse never resets an
 *   existing password. Secrets never logged.
 * - disable: sets disabled_at + revokes all sessions; never auto-deletes the
 *   user's runtime (provisioner removal is a separate trusted cleanup call).
 */

const { generateUserId } = require('./user-ids');
const { hashPassword } = require('./password');

const LOGIN_RE = /^[a-z0-9][a-z0-9._-]{2,47}$/;
const MIN_PASSWORD_LEN = 12;
const MAX_PASSWORD_LEN = 256;
const DEFAULT_MAX_PROFILES = 10;
const MIN_MAX_PROFILES = 1;
const MAX_MAX_PROFILES = 1000;

// WMM-20261007-01: host-arbiter dispatch limits. Per-user bounds on
// concurrent manual and scheduled automation runs. Both default to 1.
const DEFAULT_RUN_LIMIT = 1;
const MIN_RUN_LIMIT = 1;
const MAX_RUN_LIMIT = 1000;

function normalizeLogin(login) {
  if (typeof login !== 'string') return '';
  return login.trim().toLowerCase();
}

function validateLogin(login) {
  const norm = normalizeLogin(login);
  if (!LOGIN_RE.test(norm)) {
    const err = new Error('Invalid login');
    err.code = 'INVALID_LOGIN';
    throw err;
  }
  return norm;
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LEN || password.length > MAX_PASSWORD_LEN) {
    const err = new Error('Unsafe password');
    err.code = 'UNSAFE_PASSWORD';
    throw err;
  }
  return password;
}

function validateDisplayName(display) {
  if (typeof display !== 'string') {
    const err = new Error('Invalid display name');
    err.code = 'INVALID_DISPLAY_NAME';
    throw err;
  }
  const trimmed = display.trim();
  if (trimmed.length < 1 || trimmed.length > 64) {
    const err = new Error('Invalid display name');
    err.code = 'INVALID_DISPLAY_NAME';
    throw err;
  }
  return trimmed;
}

function validateMaxProfiles(value, role) {
  if (value === undefined || value === null) {
    if (role === 'admin') return null;
    return DEFAULT_MAX_PROFILES;
  }
  if (!Number.isInteger(value) || value < MIN_MAX_PROFILES || value > MAX_MAX_PROFILES) {
    const err = new Error('Invalid profile quota');
    err.code = 'INVALID_MAX_PROFILES';
    throw err;
  }
  return value;
}

// WMM-20261007-01: validate manual_limit / scheduled_limit (1..1000, default 1).
function validateRunLimit(value) {
  if (value === undefined || value === null) return DEFAULT_RUN_LIMIT;
  if (!Number.isInteger(value) || value < MIN_RUN_LIMIT || value > MAX_RUN_LIMIT) {
    const err = new Error('Invalid run limit');
    err.code = 'INVALID_RUN_LIMIT';
    throw err;
  }
  return value;
}

function getLogger() {
  try { return require('../logger').logger; } catch { return console; }
}

function audit(event, fields = {}) {
  // userId/correlationId only; never passwords, sessions, secrets.
  try {
    getLogger().info({ component: 'control-plane', audit: event, userId: fields.userId || null, correlationId: fields.correlationId || null, result: fields.result || null });
  } catch { /* ignore */ }
}

function countUsers(database) {
  return database.prepare('SELECT COUNT(*) AS c FROM cp_users').get().c;
}

function getUserByLoginNorm(database, loginNorm) {
  return database.prepare('SELECT * FROM cp_users WHERE login_norm = ?').get(loginNorm) || null;
}

function getUserById(database, userId) {
  return database.prepare('SELECT * FROM cp_users WHERE user_id = ?').get(userId) || null;
}

function publicUser(row) {
  if (!row) return null;
  return {
    userId: row.user_id,
    login: row.login_display,
    role: row.role,
    maxProfiles: row.max_profiles === undefined || row.max_profiles === null ? null : row.max_profiles,
    manualLimit: row.manual_limit !== undefined ? row.manual_limit : DEFAULT_RUN_LIMIT,
    scheduledLimit: row.scheduled_limit !== undefined ? row.scheduled_limit : DEFAULT_RUN_LIMIT,
    createdAt: row.created_at,
    disabledAt: row.disabled_at || null,
  };
}

/**
 * Create exactly one bootstrap administrator on an EMPTY users table.
 * Returns { created: boolean, user }.
 * Throws (fails closed) when the table is empty and env config is
 * missing/unsafe. When users already exist, env values are ignored and no
 * password is ever reset.
 */
function ensureBootstrapAdmin(database, env = process.env) {
  const existing = countUsers(database);
  if (existing > 0) return { created: false, user: null };
  const login = env.WEBMM_BOOTSTRAP_ADMIN_LOGIN;
  const password = env.WEBMM_BOOTSTRAP_ADMIN_PASSWORD;
  if (!login || !password) {
    const err = new Error('Missing bootstrap admin configuration on empty control-plane DB (fails closed)');
    err.code = 'BOOTSTRAP_CONFIG_MISSING';
    throw err;
  }
  const loginNorm = validateLogin(login);
  validatePassword(password);
  const userId = generateUserId();
  const passwordHash = hashPassword(password);
  database.prepare(
    'INSERT INTO cp_users (user_id, login_norm, login_display, password_hash, role) VALUES (?, ?, ?, ?, ?)'
  ).run(userId, loginNorm, String(login).trim(), passwordHash, 'admin');
  const row = getUserById(database, userId);
  audit('bootstrap_admin_created', { userId, result: 'ok' });
  return { created: true, user: publicUser(row) };
}

/**
 * Narrow operator path: admin creates a user. Role is 'admin'|'user'.
 * WMM-20261006-01: accepts optional maxProfiles (int 1..1000); admin+absent
 * means unlimited (NULL), user default is 10.
 * WMM-20261007-01: accepts optional manualLimit/scheduledLimit (int 1..1000,
 * default 1 each).
 */
function createUser(database, { login, password, role = 'user', maxProfiles, manualLimit, scheduledLimit }) {
  const loginNorm = validateLogin(login);
  validatePassword(password);
  if (role !== 'admin' && role !== 'user') {
    const err = new Error('Invalid role');
    err.code = 'INVALID_ROLE';
    throw err;
  }
  const quota = validateMaxProfiles(maxProfiles, role);
  if (quota === null && role !== 'admin') {
    const err = new Error('Invalid profile quota');
    err.code = 'INVALID_MAX_PROFILES';
    throw err;
  }
  const ml = validateRunLimit(manualLimit);
  const sl = validateRunLimit(scheduledLimit);
  if (getUserByLoginNorm(database, loginNorm)) {
    const err = new Error('Login already exists');
    err.code = 'LOGIN_CONFLICT';
    throw err;
  }
  const userId = generateUserId();
  const passwordHash = hashPassword(password);
  database.prepare(
    'INSERT INTO cp_users (user_id, login_norm, login_display, password_hash, role, max_profiles, manual_limit, scheduled_limit) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(userId, loginNorm, String(login).trim(), passwordHash, role, quota, ml, sl);
  const row = getUserById(database, userId);
  audit('user_created', { userId, result: 'ok' });
  return publicUser(row);
}

/**
 * Narrow operator path: admin disables a user. Revokes all sessions.
 * Never deletes the user's runtime automatically.
 */
function disableUser(database, { login }) {
  const loginNorm = normalizeLogin(login);
  const row = getUserByLoginNorm(database, loginNorm);
  if (!row) {
    const err = new Error('User not found');
    err.code = 'USER_NOT_FOUND';
    throw err;
  }
  const now = new Date().toISOString();
  database.prepare('UPDATE cp_users SET disabled_at = ? WHERE user_id = ?').run(now, row.user_id);
  database.prepare('UPDATE cp_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, row.user_id);
  audit('user_disabled', { userId: row.user_id, result: 'ok' });
  return publicUser(getUserById(database, row.user_id));
}

function isDisabled(row) {
  return !!row.disabled_at;
}

/**
 * WMM-20261006-01 admin user management.
 */

function listUsers(database, { limit = 50, offset = 0 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const off = Math.max(Number(offset) || 0, 0);
  const rows = database.prepare(
    'SELECT * FROM cp_users ORDER BY created_at ASC, login_norm ASC LIMIT ? OFFSET ?'
  ).all(lim, off);
  const total = database.prepare('SELECT COUNT(*) AS c FROM cp_users').get().c;
  return { users: rows.map(publicUser), total };
}

function setDisplayName(database, { userId, loginDisplay }) {
  const row = getUserById(database, userId);
  if (!row) {
    const err = new Error('User not found');
    err.code = 'USER_NOT_FOUND';
    throw err;
  }
  const trimmed = validateDisplayName(loginDisplay);
  database.prepare('UPDATE cp_users SET login_display = ? WHERE user_id = ?').run(trimmed, userId);
  audit('user_renamed', { userId, result: 'ok' });
  return publicUser(getUserById(database, userId));
}

function setPassword(database, { userId, password }) {
  const row = getUserById(database, userId);
  if (!row) {
    const err = new Error('User not found');
    err.code = 'USER_NOT_FOUND';
    throw err;
  }
  validatePassword(password);
  const passwordHash = hashPassword(password);
  database.prepare('UPDATE cp_users SET password_hash = ? WHERE user_id = ?').run(passwordHash, userId);
  audit('user_password_changed', { userId, result: 'ok' });
  return publicUser(getUserById(database, userId));
}

function setMaxProfiles(database, { userId, maxProfiles }) {
  const row = getUserById(database, userId);
  if (!row) {
    const err = new Error('User not found');
    err.code = 'USER_NOT_FOUND';
    throw err;
  }
  if (maxProfiles === null && row.role !== 'admin') {
    const err = new Error('Invalid profile quota');
    err.code = 'INVALID_MAX_PROFILES';
    throw err;
  }
  const quota = validateMaxProfiles(maxProfiles, row.role);
  if (quota === null && row.role !== 'admin') {
    const err = new Error('Invalid profile quota');
    err.code = 'INVALID_MAX_PROFILES';
    throw err;
  }
  database.prepare('UPDATE cp_users SET max_profiles = ? WHERE user_id = ?').run(quota, userId);
  audit('user_quota_changed', { userId, result: 'ok' });
  return publicUser(getUserById(database, userId));
}

// WMM-20261007-01: admin-only setter for manual_limit / scheduled_limit.
function setLimits(database, { userId, manualLimit, scheduledLimit }) {
  const row = getUserById(database, userId);
  if (!row) {
    const err = new Error('User not found');
    err.code = 'USER_NOT_FOUND';
    throw err;
  }
  if (manualLimit === undefined && scheduledLimit === undefined) {
    const err = new Error('Nothing to update');
    err.code = 'INVALID_USER_INPUT';
    throw err;
  }
  const ml = manualLimit !== undefined ? validateRunLimit(manualLimit) : row.manual_limit;
  const sl = scheduledLimit !== undefined ? validateRunLimit(scheduledLimit) : row.scheduled_limit;
  database.prepare('UPDATE cp_users SET manual_limit = ?, scheduled_limit = ? WHERE user_id = ?').run(ml, sl, userId);
  audit('user_limits_changed', { userId, result: 'ok' });
  return publicUser(getUserById(database, userId));
}

function enableUser(database, { userId }) {
  const row = getUserById(database, userId);
  if (!row) {
    const err = new Error('User not found');
    err.code = 'USER_NOT_FOUND';
    throw err;
  }
  database.prepare('UPDATE cp_users SET disabled_at = NULL WHERE user_id = ?').run(userId);
  audit('user_enabled', { userId, result: 'ok' });
  return publicUser(getUserById(database, userId));
}

module.exports = {
  normalizeLogin,
  validateLogin,
  validatePassword,
  validateDisplayName,
  validateMaxProfiles,
  validateRunLimit,
  ensureBootstrapAdmin,
  createUser,
  disableUser,
  enableUser,
  listUsers,
  setDisplayName,
  setPassword,
  setMaxProfiles,
  setLimits,
  getUserByLoginNorm,
  getUserById,
  publicUser,
  isDisabled,
  LOGIN_RE,
  MIN_PASSWORD_LEN,
  DEFAULT_MAX_PROFILES,
  MIN_MAX_PROFILES,
  MAX_MAX_PROFILES,
  DEFAULT_RUN_LIMIT,
  MIN_RUN_LIMIT,
  MAX_RUN_LIMIT,
};
