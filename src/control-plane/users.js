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
 */
function createUser(database, { login, password, role = 'user' }) {
  const loginNorm = validateLogin(login);
  validatePassword(password);
  if (role !== 'admin' && role !== 'user') {
    const err = new Error('Invalid role');
    err.code = 'INVALID_ROLE';
    throw err;
  }
  if (getUserByLoginNorm(database, loginNorm)) {
    const err = new Error('Login already exists');
    err.code = 'LOGIN_CONFLICT';
    throw err;
  }
  const userId = generateUserId();
  const passwordHash = hashPassword(password);
  database.prepare(
    'INSERT INTO cp_users (user_id, login_norm, login_display, password_hash, role) VALUES (?, ?, ?, ?, ?)'
  ).run(userId, loginNorm, String(login).trim(), passwordHash, role);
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

module.exports = {
  normalizeLogin,
  validateLogin,
  validatePassword,
  ensureBootstrapAdmin,
  createUser,
  disableUser,
  getUserByLoginNorm,
  getUserById,
  publicUser,
  isDisabled,
  LOGIN_RE,
  MIN_PASSWORD_LEN,
};
