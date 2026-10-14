import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { migrateTables } from '../../src/db/schema';

// WMM-20261014-03: missed-policy migration.
// 1. ADD COLUMN automation_schedules_v1.missed_policy (additive, no backup gate).
// 2. CHECK widening of automation_schedule_occurrences_v1 — new terminal
//    status `skipped`, detected statically via sqlite_master.sql and rebuilt
//    copy -> drop -> rename under the backup gate (memory DB skips backup).
// Both are idempotent: a second pass is a no-op on an already-migrated DB.

const SCHEDULES_DDL = `
  CREATE TABLE automation_schedules_v1 (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    project_name TEXT NOT NULL,
    profile_id TEXT,
    template_run_id TEXT NOT NULL,
    cron_expr TEXT,
    time_of_day TEXT NOT NULL,
    days_of_week TEXT NOT NULL,
    timezone TEXT,
    is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
    next_fire_at TEXT,
    last_fire_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

const OCCURRENCES_NARROW_DDL = `
  CREATE TABLE automation_schedule_occurrences_v1 (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    project_name TEXT NOT NULL,
    profile_id TEXT,
    template_run_id TEXT NOT NULL,
    run_id TEXT,
    run_manifest TEXT,
    task_ids_json TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','offered','granted','executing','completed','failed','cancelled')),
    planned_start_at TEXT NOT NULL,
    scheduled_for TEXT NOT NULL,
    granted_at TEXT,
    grant_id TEXT,
    completed_at TEXT,
    error_code TEXT,
    error_message TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    next_retry_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (schedule_id) REFERENCES automation_schedules_v1(id) ON DELETE CASCADE
  );
  CREATE INDEX idx_occurrences_v1_user_status ON automation_schedule_occurrences_v1(user_id, status);
  CREATE UNIQUE INDEX uq_occurrences_v1_schedule_planned ON automation_schedule_occurrences_v1(schedule_id, planned_start_at);
`;

describe('migrateTables — missed policy (WMM-20261014-03)', () => {
  let db;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(`CREATE TABLE profiles (id TEXT PRIMARY KEY, number INTEGER, name TEXT);`);
  });

  const occCheckSql = () => db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='automation_schedule_occurrences_v1'"
  ).pluck().get();

  it('fresh DB: schedules carry missed_policy, occurrences CHECK accepts skipped', () => {
    migrateTables(db);
    const cols = db.pragma('table_info(automation_schedules_v1)').map((r) => r.name);
    expect(cols).toContain('missed_policy');
    // Default value for a new row is 'skip'.
    db.prepare(`INSERT INTO automation_schedules_v1
      (id, user_id, project_name, profile_id, template_run_id, cron_expr, time_of_day, days_of_week, timezone, is_active, next_fire_at, last_fire_at, created_at, updated_at)
      VALUES ('s1','u1','projA','11111111-1111-4111-8111-111111111111','tr1',NULL,'09:00','[1]','UTC',1,NULL,NULL,'t','t')`).run();
    const row = db.prepare("SELECT missed_policy FROM automation_schedules_v1 WHERE id='s1'").get();
    expect(row.missed_policy).toBe('skip');
    // sqlite_master CHECK contains 'skipped' after ensure (TASK §9 extra check).
    expect(occCheckSql()).toContain("'skipped'");
    // The widened CHECK accepts the new terminal status directly.
    db.prepare(`INSERT INTO automation_schedule_occurrences_v1
      (id, schedule_id, user_id, project_name, profile_id, template_run_id, run_id, run_manifest, task_ids_json, status, planned_start_at, scheduled_for, created_at, updated_at)
      VALUES ('o1','s1','u1','projA',NULL,'tr1',NULL,NULL,NULL,'skipped','2025-01-01T09:00:00Z','2025-01-01T09:00:00Z','t','t')`).run();
    expect(db.prepare("SELECT status FROM automation_schedule_occurrences_v1 WHERE id='o1'").get().status).toBe('skipped');
    expect(db.prepare('PRAGMA integrity_check').pluck().get()).toBe('ok');
    expect(db.prepare('PRAGMA foreign_key_check').all().length).toBe(0);
  });

  it('pre-slice DB (narrow CHECK, no missed_policy): migrate adds column, widens CHECK, rows intact, no-op on second pass', () => {
    db.exec(SCHEDULES_DDL);
    db.exec(OCCURRENCES_NARROW_DDL);
    // Seed a pre-slice schedule + two occurrences as they existed before.
    db.prepare(`INSERT INTO automation_schedules_v1
      (id, user_id, project_name, profile_id, template_run_id, cron_expr, time_of_day, days_of_week, timezone, is_active, next_fire_at, last_fire_at, created_at, updated_at)
      VALUES ('s1','u1','projA','11111111-1111-4111-8111-111111111111','tr1',NULL,'09:00','[1]','UTC',1,NULL,NULL,'2025-01-01T00:00:00Z','2025-01-01T00:00:00Z')`).run();
    db.prepare(`INSERT INTO automation_schedule_occurrences_v1
      (id, schedule_id, user_id, project_name, profile_id, template_run_id, run_id, run_manifest, task_ids_json, status, planned_start_at, scheduled_for, created_at, updated_at)
      VALUES ('o1','s1','u1','projA',NULL,'tr1',NULL,NULL,NULL,'pending','2025-01-01T09:00:00Z','2025-01-01T09:00:00Z','2025-01-01T00:00:00Z','2025-01-01T00:00:00Z')`).run();
    db.prepare(`INSERT INTO automation_schedule_occurrences_v1
      (id, schedule_id, user_id, project_name, profile_id, template_run_id, run_id, run_manifest, task_ids_json, status, planned_start_at, scheduled_for, created_at, updated_at)
      VALUES ('o2','s1','u1','projA',NULL,'tr1',NULL,NULL,NULL,'completed','2025-01-02T09:00:00Z','2025-01-02T09:00:00Z','2025-01-02T00:00:00Z','2025-01-02T00:00:00Z')`).run();
    expect(occCheckSql()).not.toContain("'skipped'");

    migrateTables(db);

    // 1. missed_policy column exists, pre-slice rows read back as 'skip'.
    const cols = db.pragma('table_info(automation_schedules_v1)').map((r) => r.name);
    expect(cols).toContain('missed_policy');
    expect(db.prepare("SELECT missed_policy FROM automation_schedules_v1 WHERE id='s1'").get().missed_policy).toBe('skip');
    // 2. CHECK widened; sqlite_master now contains 'skipped'.
    expect(occCheckSql()).toContain("'skipped'");
    // 3. All pre-existing rows preserved 1:1.
    const rows = db.prepare('SELECT id, status FROM automation_schedule_occurrences_v1 ORDER BY id').all();
    expect(rows).toEqual([
      { id: 'o1', status: 'pending' },
      { id: 'o2', status: 'completed' },
    ]);
    // UNIQUE index restored by the rebuild.
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='uq_occurrences_v1_schedule_planned'").all();
    expect(idx.length).toBe(1);
    // New status usable.
    db.prepare("UPDATE automation_schedule_occurrences_v1 SET status='skipped' WHERE id='o1'").run();
    expect(db.prepare("SELECT status FROM automation_schedule_occurrences_v1 WHERE id='o1'").get().status).toBe('skipped');
    expect(db.prepare('PRAGMA integrity_check').pluck().get()).toBe('ok');
    expect(db.prepare('PRAGMA foreign_key_check').all().length).toBe(0);

    // 4. Second pass is a no-op: schema and rows unchanged.
    const before = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'automation_schedule%' ORDER BY type, name").all();
    migrateTables(db);
    const after = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'automation_schedule%' ORDER BY type, name").all();
    expect(after).toEqual(before);
    const rows2 = db.prepare('SELECT id, status FROM automation_schedule_occurrences_v1 ORDER BY id').all();
    expect(rows2).toEqual([
      { id: 'o1', status: 'skipped' },
      { id: 'o2', status: 'completed' },
    ]);
  });

  it('pre-slice DB: schedule row behaviour matches skip (default policy) end-to-end', () => {
    db.exec(SCHEDULES_DDL);
    db.exec(OCCURRENCES_NARROW_DDL);
    db.prepare(`INSERT INTO automation_schedules_v1
      (id, user_id, project_name, profile_id, template_run_id, cron_expr, time_of_day, days_of_week, timezone, is_active, next_fire_at, last_fire_at, created_at, updated_at)
      VALUES ('s1','u1','projA','11111111-1111-4111-8111-111111111111','tr1',NULL,'09:00','[1]','UTC',1,NULL,NULL,'2025-01-01T00:00:00Z','2025-01-01T00:00:00Z')`).run();
    migrateTables(db);
    // A pre-slice schedule has no explicit policy — reading the column
    // yields the DEFAULT 'skip', which the tick maps to the skip branch.
    expect(db.prepare("SELECT missed_policy FROM automation_schedules_v1 WHERE id='s1'").get().missed_policy).toBe('skip');
  });
});
