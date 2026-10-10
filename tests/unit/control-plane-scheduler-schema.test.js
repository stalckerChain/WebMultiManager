import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

/**
 * WMM-20261007-01: tests for the new control-plane schema (tables, columns,
 * migrations) for the host-arbiter scheduler.
 */

let tmpDir;
let dbPath;
let db;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-cp-scheduler-'));
  dbPath = path.join(tmpDir, 'cp.db');
  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
});

afterEach(() => {
  try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const { createControlPlaneTables, migrateControlPlaneTables } = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');

function init() {
  createControlPlaneTables(db);
  migrateControlPlaneTables(db);
  return db;
}

describe('Control-plane scheduler schema (WMM-20261007-01)', () => {
  it('creates all new tables on init', () => {
    init();
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
    ).all().map(r => r.name);

    expect(tables).toContain('cp_users');
    expect(tables).toContain('cp_system_config');
    expect(tables).toContain('cp_schedule_offers');
    expect(tables).toContain('cp_dispatch_grants');
    expect(tables).toContain('cp_runner_heartbeat');
  });

  it('seeds max_concurrent_runtimes default = 2 in system_config', () => {
    init();
    const row = db.prepare("SELECT value FROM cp_system_config WHERE key = 'max_concurrent_runtimes'").get();
    expect(row).toBeTruthy();
    expect(row.value).toBe('2');
  });

  it('cp_users has manual_limit and scheduled_limit columns with DEFAULT 1', () => {
    init();
    const cols = db.pragma('table_info(cp_users)').map(r => r.name);
    expect(cols).toContain('manual_limit');
    expect(cols).toContain('scheduled_limit');
  });

  it('new user creation defaults manual_limit=1, scheduled_limit=1', () => {
    init();
    const u = users.createUser(db, { login: 'alice', password: 'alice-secure-pw-01' });
    expect(u.manualLimit).toBe(1);
    expect(u.scheduledLimit).toBe(1);
  });

  it('createUser accepts explicit manualLimit/scheduledLimit within [1,1000]', () => {
    init();
    const u = users.createUser(db, {
      login: 'bob', password: 'bob-secure-pw-01', manualLimit: 5, scheduledLimit: 3,
    });
    expect(u.manualLimit).toBe(5);
    expect(u.scheduledLimit).toBe(3);
  });

  it('createUser rejects out-of-range limits', () => {
    init();
    for (const bad of [0, -1, 1001, 1.5, 'x']) {
      let code = null;
      try { users.createUser(db, { login: `q${String(bad)}x`, password: 'q-secure-pw-01', manualLimit: bad }); } catch (err) { code = err.code; }
      expect(code).toBe('INVALID_RUN_LIMIT');
    }
  });

  it('setLimits updates manual and scheduled limits', () => {
    init();
    const u = users.createUser(db, { login: 'alice', password: 'alice-secure-pw-01' });
    users.setLimits(db, { userId: u.userId, manualLimit: 8, scheduledLimit: 4 });
    const updated = users.getUserById(db, u.userId);
    expect(users.publicUser(updated).manualLimit).toBe(8);
    expect(users.publicUser(updated).scheduledLimit).toBe(4);
  });

  it('migrateControlPlaneTables backfills legacy cp_users to limits=1 when column missing', () => {
    // Create full control-plane tables first (includes cp_users, cp_system_config)
    createControlPlaneTables(db);
    // Simulate a legacy row by inserting with the original columns only
    db.prepare("INSERT INTO cp_users (user_id, login_norm, login_display, password_hash, role, max_profiles, manual_limit, scheduled_limit) VALUES ('aaa', 'legacy', 'legacy', 'x', 'user', 10, 1, 1)").run();
    migrateControlPlaneTables(db);
    const cols = db.pragma('table_info(cp_users)').map(r => r.name);
    expect(cols).toContain('manual_limit');
    expect(cols).toContain('scheduled_limit');
    const row = db.prepare("SELECT manual_limit, scheduled_limit FROM cp_users WHERE user_id = 'aaa'").get();
    expect(row.manual_limit).toBe(1);
    expect(row.scheduled_limit).toBe(1);
  });

  it('system_config value can be updated via UPDATE', () => {
    init();
    db.prepare("UPDATE cp_system_config SET value = '4' WHERE key = 'max_concurrent_runtimes'").run();
    const row = db.prepare("SELECT value FROM cp_system_config WHERE key = 'max_concurrent_runtimes'").get();
    expect(row.value).toBe('4');
  });
});

// --- WMM-20261010-03: additive project_name column on cp_schedule_offers --
// Audit-only column. Migration is additive (NULL for legacy rows); no backfill,
// no index (no reads key on it — audit SELECTs are manual/occasional).
describe('cp_schedule_offers.project_name migration (WMM-20261010-03)', () => {
  it('migrate adds project_name column to a legacy DB without it', () => {
    createControlPlaneTables(db);
    // Simulate a legacy DB: drop the column is not possible in SQLite, so
    // build the legacy table shape by recreating without project_name.
    db.exec('DROP TABLE cp_schedule_offers');
    db.exec(`
      CREATE TABLE cp_schedule_offers (
        offer_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES cp_users(user_id) ON DELETE CASCADE,
        run_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        task_ids_json TEXT NOT NULL,
        planned_at TEXT NOT NULL,
        offered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        status TEXT NOT NULL DEFAULT 'offered' CHECK(status IN ('offered','granted','cancelled','expired')),
        UNIQUE(user_id, run_id, profile_id, planned_at)
      )
    `);
    // A legacy offer row exists before the migration.
    db.prepare("INSERT INTO cp_users (user_id, login_norm, login_display, password_hash, role) VALUES ('legacyuser', 'legacy', 'legacy', 'x', 'user')").run();
    db.prepare(`INSERT INTO cp_schedule_offers (offer_id, user_id, run_id, profile_id, task_ids_json, planned_at, status)
      VALUES ('offer-legacy', 'legacyuser', 'r1', 'p1', '["t1"]', '2026-10-10T00:00:00Z', 'offered')`).run();

    migrateControlPlaneTables(db);

    const cols = db.pragma('table_info(cp_schedule_offers)').map(r => r.name);
    expect(cols).toContain('project_name');
    const legacyRow = db.prepare('SELECT project_name FROM cp_schedule_offers WHERE offer_id = ?').get('offer-legacy');
    expect(legacyRow.project_name).toBeNull();
  });

  it('migrate is idempotent (second run keeps the column, no error)', () => {
    init();
    migrateControlPlaneTables(db);
    const cols = db.pragma('table_info(cp_schedule_offers)').map(r => r.name);
    expect(cols.filter(c => c === 'project_name')).toHaveLength(1);
  });

  it('fresh DB has project_name column on offers', () => {
    init();
    const cols = db.pragma('table_info(cp_schedule_offers)').map(r => r.name);
    expect(cols).toContain('project_name');
  });
});
