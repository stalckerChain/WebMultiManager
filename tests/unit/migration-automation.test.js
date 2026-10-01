import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { migrateTables } from '../../src/db/schema';

describe('migrateTables — automation tables', () => {
  let db;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(`
      CREATE TABLE IF NOT EXISTS profiles (id TEXT PRIMARY KEY, number INTEGER, name TEXT);
      CREATE TABLE IF NOT EXISTS proxies (id INTEGER PRIMARY KEY AUTOINCREMENT, host TEXT, port INTEGER);
      CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, name TEXT, script_name TEXT,
        schedule_type TEXT CHECK(schedule_type IN ('once','daily','weekly','manual','archive')), params TEXT DEFAULT '{}');
      CREATE TABLE IF NOT EXISTS task_executions (id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT, profile_id TEXT, status TEXT, exit_code INTEGER, log_file_path TEXT);
    `);
  });

  it('добавляет таблицы projects, project_profile_config, runs, run_tasks если их нет', () => {
    expect(db.pragma('table_info(projects)').length).toBe(0);
    migrateTables(db);
    expect(db.pragma('table_info(projects)').length).toBeGreaterThan(0);
    expect(db.pragma('table_info(project_profile_config)').length).toBeGreaterThan(0);
    expect(db.pragma('table_info(runs)').length).toBeGreaterThan(0);
    expect(db.pragma('table_info(run_tasks)').length).toBeGreaterThan(0);
  });

  it('не трогает существующие таблицы', () => {
    migrateTables(db);
    const profilesCols = db.pragma('table_info(profiles)').length;
    migrateTables(db);
    expect(db.pragma('table_info(profiles)').length).toBe(profilesCols);
  });
});

// WMM-20260930-04: widening migration for multi-profile run shape.
describe('migrateTables — automation v1 widening (WMM-20260930-04)', () => {
  let db;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    // Seed prerequisite tables + a profile.
    db.exec(`
      CREATE TABLE profiles (id TEXT PRIMARY KEY, number INTEGER, name TEXT);
      CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY, value TEXT);
    `);
    db.prepare("INSERT INTO profiles (id, number, name) VALUES (?, 1, 'p')").run('11111111-1111-4111-8111-111111111111');
  });

  it('creates fresh tables with max_parallel and widened status CHECK', () => {
    migrateTables(db);
    const runCols = db.pragma('table_info(automation_runs_v1)').map((r) => r.name);
    expect(runCols).toContain('max_parallel');
    // Fresh tables should accept the new status tokens directly.
    db.prepare("INSERT INTO automation_runs_v1 (id, project_id, profile_id, max_parallel, manifest_snapshot, status, created_at, updated_at) VALUES ('r1','p','11111111-1111-4111-8111-111111111111',2,'{}','partial','t','t')").run();
    db.prepare("INSERT INTO automation_run_tasks_v1 (id, run_id, profile_id, status, updated_at) VALUES ('t1','r1','11111111-1111-4111-8111-111111111111','waiting_lease','t')").run();
  });

  it('widening migration preserves existing 1x1 rows and adds max_parallel', () => {
    // Old-schema table (pre-migration shape: no max_parallel, narrow status CHECK).
    db.exec(`
      CREATE TABLE automation_runs_v1 (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, profile_id TEXT NOT NULL,
        manifest_snapshot TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','cancelled','timed_out')),
        cancel_requested INTEGER NOT NULL DEFAULT 0, error_code TEXT,
        created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE automation_run_tasks_v1 (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, profile_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','cancelled','timed_out')),
        exit_code INTEGER, browser_instance_id TEXT, child_pgid INTEGER, error_code TEXT,
        started_at TEXT, completed_at TEXT, updated_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES automation_runs_v1(id) ON DELETE CASCADE,
        UNIQUE(run_id, profile_id)
      );
    `);
    // Seed a pre-migration run + task.
    db.prepare("INSERT INTO automation_runs_v1 (id, project_id, profile_id, manifest_snapshot, status, created_at, updated_at) VALUES ('old-run','p','11111111-1111-4111-8111-111111111111','{\"x\":1}','queued','t1','t1')").run();
    db.prepare("INSERT INTO automation_run_tasks_v1 (id, run_id, profile_id, status, updated_at) VALUES ('old-task','old-run','11111111-1111-4111-8111-111111111111','queued','t1')").run();
    // Migration should widen the schema.
    migrateTables(db);
    const runCols = db.pragma('table_info(automation_runs_v1)').map((r) => r.name);
    expect(runCols).toContain('max_parallel');
    // Existing row preserved with default max_parallel = 2.
    const run = db.prepare('SELECT * FROM automation_runs_v1 WHERE id = ?', ).get('old-run');
    expect(run).toBeTruthy();
    expect(run.max_parallel).toBe(2);
    const task = db.prepare('SELECT * FROM automation_run_tasks_v1 WHERE id = ?').get('old-task');
    expect(task).toBeTruthy();
    expect(task.status).toBe('queued');
    // Widened CHECK now accepts new tokens.
    db.prepare("UPDATE automation_runs_v1 SET status = 'partial' WHERE id = 'old-run'").run();
    db.prepare("UPDATE automation_run_tasks_v1 SET status = 'waiting_lease' WHERE id = 'old-task'").run();
    expect(db.prepare('PRAGMA integrity_check').pluck().get()).toBe('ok');
    expect(db.prepare('PRAGMA foreign_key_check').all().length).toBe(0);
  });

  it('widening is idempotent: second migrateTables is a no-op', () => {
    db.exec(`
      CREATE TABLE automation_runs_v1 (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, profile_id TEXT NOT NULL,
        manifest_snapshot TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','cancelled','timed_out')),
        cancel_requested INTEGER NOT NULL DEFAULT 0, error_code TEXT,
        created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE automation_run_tasks_v1 (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, profile_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','cancelled','timed_out')),
        exit_code INTEGER, browser_instance_id TEXT, child_pgid INTEGER, error_code TEXT,
        started_at TEXT, completed_at TEXT, updated_at TEXT NOT NULL
      );
    `);
    migrateTables(db);
    // Second pass must not throw or alter data.
    migrateTables(db);
    const runCols = db.pragma('table_info(automation_runs_v1)').map((r) => r.name);
    expect(runCols).toContain('max_parallel');
  });
});
