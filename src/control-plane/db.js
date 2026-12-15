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
      manual_limit INTEGER NOT NULL DEFAULT 1 CHECK(manual_limit >= 1 AND manual_limit <= 1000),
      scheduled_limit INTEGER NOT NULL DEFAULT 1 CHECK(scheduled_limit >= 1 AND scheduled_limit <= 1000),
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
    CREATE TABLE IF NOT EXISTS cp_system_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS cp_schedule_offers (
      offer_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES cp_users(user_id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      task_ids_json TEXT NOT NULL,
      planned_at TEXT NOT NULL,
      offered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      status TEXT NOT NULL DEFAULT 'offered' CHECK(status IN ('offered','granted','cancelled','expired')),
      UNIQUE(user_id, run_id, profile_id, planned_at)
    );
    CREATE INDEX IF NOT EXISTS idx_cp_schedule_offers_status ON cp_schedule_offers(status);
    CREATE INDEX IF NOT EXISTS idx_cp_schedule_offers_offered_at ON cp_schedule_offers(offered_at);
    CREATE TABLE IF NOT EXISTS cp_dispatch_grants (
      grant_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES cp_users(user_id) ON DELETE CASCADE,
      offer_id TEXT NOT NULL REFERENCES cp_schedule_offers(offer_id) ON DELETE CASCADE,
      issued_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      hold_until TEXT NOT NULL,
      released_at TEXT,
      state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','released','expired','cancelled'))
    );
    CREATE INDEX IF NOT EXISTS idx_cp_dispatch_grants_state ON cp_dispatch_grants(state);
    CREATE INDEX IF NOT EXISTS idx_cp_dispatch_grants_hold_until ON cp_dispatch_grants(hold_until);
    CREATE INDEX IF NOT EXISTS idx_cp_dispatch_grants_user ON cp_dispatch_grants(user_id);
    CREATE TABLE IF NOT EXISTS cp_runner_heartbeat (
      user_id TEXT PRIMARY KEY REFERENCES cp_users(user_id) ON DELETE CASCADE,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      state TEXT NOT NULL DEFAULT 'idle' CHECK(state IN ('idle','waiting','running'))
    );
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
  // WMM-20261007-01: additive manual_limit / scheduled_limit columns.
  // Existing rows backfill to 1. New DBs get the DEFAULT 1 from CREATE TABLE.
  const manualExists = cols.some((c) => c.name === 'manual_limit');
  if (!manualExists) {
    database.exec('ALTER TABLE cp_users ADD COLUMN manual_limit INTEGER NOT NULL DEFAULT 1 CHECK(manual_limit >= 1 AND manual_limit <= 1000)');
  }
  const scheduledExists = cols.some((c) => c.name === 'scheduled_limit');
  if (!scheduledExists) {
    database.exec('ALTER TABLE cp_users ADD COLUMN scheduled_limit INTEGER NOT NULL DEFAULT 1 CHECK(scheduled_limit >= 1 AND scheduled_limit <= 1000)');
  }
  // WMM-20261010-03: additive project_name column on offers (audit only —
  // dispatcher decisions never read it). NULL = "offer from the pre-projectName
  // era"; old rows need no backfill. The CREATE TABLE above stays authoritative
  // for fresh DBs; this ALTER upgrades existing ones.
  const offerCols = database.prepare('PRAGMA table_info(cp_schedule_offers)').all();
  if (!offerCols.some((c) => c.name === 'project_name')) {
    database.exec('ALTER TABLE cp_schedule_offers ADD COLUMN project_name TEXT NULL');
  }
  // WMM-20261007-01: seed default max_concurrent_runtimes into system_config.
  const scExists = database.prepare("SELECT 1 FROM cp_system_config WHERE key = 'max_concurrent_runtimes'").get();
  if (!scExists) {
    database.prepare("INSERT INTO cp_system_config (key, value) VALUES ('max_concurrent_runtimes', '2')").run();
  }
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

// WMM-20261216-01: cp_system_config KV helpers (metrics MVP). The crash
// counter is a monotonic integer stored as TEXT (SQLite has no unsigned
// counters); reads coerce and fall back to 0 on garbage.
function getCpConfig(database, key) {
  const row = database.prepare('SELECT value FROM cp_system_config WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setCpConfig(database, key, value) {
  database.prepare(
    "INSERT INTO cp_system_config (key, value, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now')) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(key, String(value));
}

function incrementCpConfig(database, key, by = 1) {
  const current = Number.parseInt(getCpConfig(database, key), 10);
  const next = (Number.isFinite(current) ? current : 0) + by;
  setCpConfig(database, key, String(next));
  return next;
}

function getCpConfigInt(database, key, fallback = 0) {
  const value = Number.parseInt(getCpConfig(database, key), 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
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
  getCpConfig,
  setCpConfig,
  incrementCpConfig,
  getCpConfigInt,
};
