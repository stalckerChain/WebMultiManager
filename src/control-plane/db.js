'use strict';

/**
 * Control-plane persistent SQLite database (WMM-20260921-01 §4.1/§4.3).
 *
 * SEPARATE database from the user-runtime WebMM database (`app.db`). It is
 * never mounted into a user runtime container. Stores web users, server-side
 * sessions (hash only) and the `userId -> runtime` registry.
 *
 * Location: `WEBMM_CP_DB_PATH` (absolute file) wins; else
 * `<getDataDir()>/control-plane.db`. Under Vitest/test isolation the data
 * dir is already a unique temp dir, so tests stay isolated automatically.
 *
 * Additive migration note (WMM-20260925-02): `cp_stream_tickets` is created
 * idempotently by `createControlPlaneTables`, so existing databases gain the
 * table on next init without a versioned migration step.
 */

const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

let db = null;
let dbPath = null;

function getControlPlaneDbPath() {
  const explicit = process.env.WEBMM_CP_DB_PATH;
  if (explicit !== undefined && explicit !== '') {
    if (!path.isAbsolute(explicit)) {
      throw new Error('WEBMM_CP_DB_PATH must be an absolute path');
    }
    return path.resolve(explicit);
  }
  const { getDataDir } = require('../core/data-dir');
  return path.join(getDataDir(), 'control-plane.db');
}

function createControlPlaneTables(database) {  database.exec(`
    CREATE TABLE IF NOT EXISTS cp_users (
      user_id TEXT PRIMARY KEY,
      login_norm TEXT NOT NULL UNIQUE,
      login_display TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin','user')),
      max_profiles INTEGER NULL CHECK(max_profiles IS NULL OR (max_profiles >= 1 AND max_profiles <= 1000)),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      disabled_at TEXT
    );
    CREATE TABLE IF NOT EXISTS cp_sessions (
      session_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES cp_users(user_id) ON DELETE CASCADE,
      csrf_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS cp_runtime_registry (
      user_id TEXT PRIMARY KEY REFERENCES cp_users(user_id) ON DELETE CASCADE,
      runtime_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('absent','starting','running','stopping','failed')),
      expected_labels TEXT NOT NULL DEFAULT '{}',
      generation INTEGER NOT NULL DEFAULT 1,
      last_error_code TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_cp_sessions_user_id ON cp_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_cp_sessions_expires_at ON cp_sessions(expires_at);
    CREATE TABLE IF NOT EXISTS cp_stream_tickets (
      ticket_id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL REFERENCES cp_users(user_id) ON DELETE CASCADE,
      session_hash TEXT NOT NULL REFERENCES cp_sessions(session_hash) ON DELETE CASCADE,
      profile_id TEXT NOT NULL,
      browser_instance_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      expires_at TEXT NOT NULL,
      used_at TEXT,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_cp_stream_tickets_expires_at ON cp_stream_tickets(expires_at);
    CREATE INDEX IF NOT EXISTS idx_cp_stream_tickets_session ON cp_stream_tickets(session_hash);
    CREATE INDEX IF NOT EXISTS idx_cp_stream_tickets_instance ON cp_stream_tickets(user_id, browser_instance_id);
  `);
}

function migrateControlPlaneTables(database) {
  // WMM-20261006-01: additive quota column. Existing DBs gain max_profiles
  // without a versioned migration step; existing rows backfill to 10.
  const cols = database.prepare('PRAGMA table_info(cp_users)').all();
  const has = cols.some((c) => c.name === 'max_profiles');
  if (!has) {
    database.exec('ALTER TABLE cp_users ADD COLUMN max_profiles INTEGER NULL CHECK(max_profiles IS NULL OR (max_profiles >= 1 AND max_profiles <= 1000))');
  }
  database.prepare("UPDATE cp_users SET max_profiles = 10 WHERE max_profiles IS NULL AND role = 'user'").run();
}

function initControlPlaneDb(options = {}) {
  if (db) return db;
  const resolved = options.dbPath || getControlPlaneDbPath();
  const dir = path.dirname(resolved);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  dbPath = resolved;
  const instance = new Database(resolved);
  instance.pragma('journal_mode = WAL');
  instance.pragma('foreign_keys = ON');
  createControlPlaneTables(instance);
  migrateControlPlaneTables(instance);
  db = instance;
  return db;
}

function getControlPlaneDb() {
  if (!db) throw new Error('Control-plane database is not initialized. Call initControlPlaneDb()');
  return db;
}

function getControlPlaneDbPathResolved() {
  return dbPath;
}

function closeControlPlaneDb() {
  if (db) {
    try { db.close(); } catch { /* ignore */ }
    db = null;
    dbPath = null;
  }
}

module.exports = {
  getControlPlaneDbPath,
  initControlPlaneDb,
  getControlPlaneDb,
  closeControlPlaneDb,
  getControlPlaneDbPathResolved,
  createControlPlaneTables,
  migrateControlPlaneTables,
};
