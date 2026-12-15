'use strict';

/**
 * Control-plane runtime registry (WMM-20260921-01 §4.3).
 *
 * Persists `userId -> runtime` mapping: runtimeId, expected Docker labels,
 * lifecycle state, timestamps, last error code, generation (idempotency).
 * - UNIQUE userId constraint (PRIMARY KEY).
 * - Per-user serialized lifecycle operations (in-memory promise chain per
 *   userId). Restart/reconcile cannot resurrect a deleted user or duplicate
 *   a running runtime: reconcile only records truthful state, never creates.
 * - No Docker socket credentials or browser secrets stored here.
 */

const { deriveResourceNames, expectedLabels } = require('./user-ids');

const PUBLIC_STATES = new Set(['absent', 'starting', 'running', 'stopping', 'failed']);

const locks = new Map();

function serializeUser(userId, fn) {
  const prev = locks.get(userId) || Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(userId, next.catch(() => {}));
  return next;
}

function getEntry(database, userId) {
  return database.prepare('SELECT * FROM cp_runtime_registry WHERE user_id = ?').get(userId) || null;
}

function publicState(entry) {
  if (!entry) return 'absent';
  return PUBLIC_STATES.has(entry.state) ? entry.state : 'failed';
}

function ensureRow(database, userId) {
  const names = deriveResourceNames(userId);
  const labels = expectedLabels(userId, names.runtimeId);
  const existing = getEntry(database, userId);
  if (existing) return existing;
  const now = new Date().toISOString();
  try {
    database.prepare(
      "INSERT INTO cp_runtime_registry (user_id, runtime_id, state, expected_labels, generation, created_at, updated_at) VALUES (?, ?, 'absent', ?, 1, ?, ?)"
    ).run(userId, names.runtimeId, JSON.stringify(labels), now, now);
  } catch (err) {
    // Concurrent insert race → read back (UNIQUE userId constraint holds).
    if (!String(err.message).includes('UNIQUE')) throw err;
  }
  return getEntry(database, userId);
}

function setState(database, userId, state, { errorCode = null, bumpGeneration = false } = {}) {
  if (!PUBLIC_STATES.has(state)) throw new Error(`Invalid runtime state: ${state}`);
  ensureRow(database, userId);
  const now = new Date().toISOString();
  // WMM-20261216-01: persistent crash counter (TS §23.3). Counted on the
  // TRANSITION into 'failed' from any other state — a repeated setState
  // ('failed' -> 'failed', e.g. reconcile re-recording) does not double-count.
  // The KV survives CP restarts (unlike generation, which is idempotency).
  const before = getEntry(database, userId);
  if (state === 'failed' && before && before.state !== 'failed') {
    try {
      const { incrementCpConfig } = require('./db');
      incrementCpConfig(database, 'runtime_crash_count', 1);
    } catch { /* counter is best-effort, never fails the transition */ }
  }
  if (bumpGeneration) {
    database.prepare(
      'UPDATE cp_runtime_registry SET state = ?, last_error_code = ?, generation = generation + 1, updated_at = ? WHERE user_id = ?'
    ).run(state, errorCode, now, userId);
  } else {
    database.prepare(
      'UPDATE cp_runtime_registry SET state = ?, last_error_code = ?, updated_at = ? WHERE user_id = ?'
    ).run(state, errorCode, now, userId);
  }
  return getEntry(database, userId);
}

function removeEntry(database, userId) {
  database.prepare('DELETE FROM cp_runtime_registry WHERE user_id = ?').run(userId);
}

function listEntries(database) {
  return database.prepare('SELECT * FROM cp_runtime_registry ORDER BY user_id').all();
}

module.exports = {
  PUBLIC_STATES,
  serializeUser,
  getEntry,
  publicState,
  ensureRow,
  setState,
  removeEntry,
  listEntries,
};
