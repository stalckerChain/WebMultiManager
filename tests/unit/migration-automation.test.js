import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { migrateTables } from '../../src/db/schema';

// WMM-20261010-04 slice 2: the legacy automation tables (projects,
// project_profile_config, runs, run_tasks, schedules, scheduled_runs) are
// dropped — migrateTables no longer creates them. Only the automation v1
// tables (automation_runs_v1/automation_run_tasks_v1) and their widening
// migration remain.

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

// WMM-20261011-05: probe isolation. The task probe used to insert a task
// row with run_id='__migrate_probe__' whose parent run did not exist — with
// foreign_keys=ON the insert failed on FK (not CHECK), so needsTaskWidening
// was true on every pass of an already-wide DB and each migrateTables pass
// rebuilt the tasks table for nothing. Probes now run inside a SAVEPOINT and
// are rolled back: the task probe answers exactly one question ("is the
// CHECK wide?"), a parent row inside the same savepoint keeps FK satisfied,
// and ROLLBACK leaves zero rows behind on any outcome.
describe('migrateTables — automation v1 probe isolation (WMM-20261011-05)', () => {
  // Already-wide fixtures carry a sentinel comment: a rebuild (CREATE new +
  // DROP + RENAME) strips it from sqlite_master.sql, so byte-comparing the
  // stored SQL detects any rebuild without relying on formatting luck.
  const WIDE_RUNS_SQL = `
    CREATE TABLE automation_runs_v1 (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, profile_id TEXT NOT NULL,
      manifest_snapshot TEXT NOT NULL, max_parallel INTEGER NOT NULL DEFAULT 2,
      status TEXT NOT NULL CHECK(status IN ('queued','running','completed','partial','cancelling','failed','cancelled','timed_out')),
      cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0,1)), error_code TEXT,
      created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT, updated_at TEXT NOT NULL,
      retried_from_run_id TEXT
      -- WMM-20261011-05 sentinel
    );
  `;
  const WIDE_TASKS_SQL = `
    CREATE TABLE automation_run_tasks_v1 (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL, profile_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('queued','waiting_lease','starting_browser','running','completed','cancelling','cancelled','failed','timed_out')),
      exit_code INTEGER, browser_instance_id TEXT, child_pgid INTEGER, error_code TEXT,
      started_at TEXT, completed_at TEXT, updated_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES automation_runs_v1(id) ON DELETE CASCADE,
      UNIQUE(run_id, profile_id)
      -- WMM-20261011-05 sentinel
    );
  `;
  let db;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(`
      CREATE TABLE profiles (id TEXT PRIMARY KEY, number INTEGER, name TEXT);
      CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY, value TEXT);
    `);
    db.prepare("INSERT INTO profiles (id, number, name) VALUES (?, 1, 'p')").run('11111111-1111-4111-8111-111111111111');
  });

  const v1TableSql = () => db.prepare(
    "SELECT name, sql FROM sqlite_master WHERE type='table' AND name IN ('automation_runs_v1','automation_run_tasks_v1') ORDER BY name"
  ).all();

  const probeRows = () => ({
    runs: db.prepare("SELECT COUNT(*) AS c FROM automation_runs_v1 WHERE id LIKE '%migrate_probe%'").get().c,
    tasks: db.prepare("SELECT COUNT(*) AS c FROM automation_run_tasks_v1 WHERE id LIKE '%migrate_probe%'").get().c,
  });

  it('already-wide DB, FK ON: one pass is a no-op — no rebuild of either v1 table', () => {
    db.exec(WIDE_RUNS_SQL);
    db.exec(WIDE_TASKS_SQL);
    const before = v1TableSql();
    migrateTables(db);
    expect(v1TableSql()).toEqual(before);
    expect(probeRows()).toEqual({ runs: 0, tasks: 0 });
  });

  it('already-wide DB, FK ON: two consecutive passes leave schema identical', () => {
    db.exec(WIDE_RUNS_SQL);
    db.exec(WIDE_TASKS_SQL);
    migrateTables(db);
    const before = v1TableSql();
    migrateTables(db);
    expect(v1TableSql()).toEqual(before);
    expect(probeRows()).toEqual({ runs: 0, tasks: 0 });
  });

  it('already-wide DB, FK OFF: same no-rebuild behavior (probe independent of pragma)', () => {
    db.pragma('foreign_keys = OFF');
    db.exec(WIDE_RUNS_SQL);
    db.exec(WIDE_TASKS_SQL);
    const before = v1TableSql();
    migrateTables(db);
    expect(v1TableSql()).toEqual(before);
    expect(probeRows()).toEqual({ runs: 0, tasks: 0 });
  });

  it('narrow DB: widening still runs and no probe rows survive', () => {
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
    db.prepare("INSERT INTO automation_runs_v1 (id, project_id, profile_id, manifest_snapshot, status, created_at, updated_at) VALUES ('old-run','p','11111111-1111-4111-8111-111111111111','{\\\"x\\\":1}','queued','t1','t1')").run();
    db.prepare("INSERT INTO automation_run_tasks_v1 (id, run_id, profile_id, status, updated_at) VALUES ('old-task','old-run','11111111-1111-4111-8111-111111111111','queued','t1')").run();
    migrateTables(db);
    // Widening happened and data is preserved.
    const run = db.prepare("SELECT * FROM automation_runs_v1 WHERE id='old-run'").get();
    expect(run).toBeTruthy();
    expect(run.max_parallel).toBe(2);
    const task = db.prepare("SELECT * FROM automation_run_tasks_v1 WHERE id='old-task'").get();
    expect(task).toBeTruthy();
    expect(task.status).toBe('queued');
    // No probe garbage.
    expect(probeRows()).toEqual({ runs: 0, tasks: 0 });
    expect(db.prepare('PRAGMA integrity_check').pluck().get()).toBe('ok');
    expect(db.prepare('PRAGMA foreign_key_check').all().length).toBe(0);
  });
});

// WMM-20261011-01: scheduler-v1 tables must be ensured unconditionally —
// a pre-v1 DB (profiles only, no v1 tables) gets the full scheduler set
// in ONE migrateTables pass, without depending on the widening branch
// (previously created only inside migrateAutomationV1Statuses, reachable
// solely via the widening path).
describe('migrateTables — scheduler-v1 unconditional ensure (WMM-20261011-01)', () => {
  const schedulerTables = ['automation_schedules_v1', 'automation_schedule_occurrences_v1'];
  let db;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    // Pre-v1 DB: profiles exist, NO automation v1 / scheduler v1 tables,
    // and createTables was never called — the exact quirk input.
    db.exec(`CREATE TABLE profiles (id TEXT PRIMARY KEY, number INTEGER, name TEXT);`);
    db.prepare("INSERT INTO profiles (id, number, name) VALUES (?, 1, 'p')").run('11111111-1111-4111-8111-111111111111');
  });

  it('one pass creates both scheduler tables + unique index on a pre-v1 DB', () => {
    migrateTables(db);
    for (const t of schedulerTables) {
      expect(db.pragma(`table_info(${t})`).length).toBeGreaterThan(0);
    }
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='uq_occurrences_v1_schedule_planned'").all();
    expect(idx.length).toBe(1);
  });

  it('second pass is a no-op (schema diff empty)', () => {
    migrateTables(db);
    const before = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'automation_%' ORDER BY type, name").all();
    migrateTables(db);
    const after = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'automation_%' ORDER BY type, name").all();
    // Object set (names/types) identical; scheduler objects byte-identical.
    // The runs/tasks table SQL may differ cosmetically — pre-existing
    // task-probe FK side effect rebuilds them each pass (TASK §2 out of scope);
    // that is unrelated to the scheduler ensure.
    expect(after.map((r) => `${r.type}:${r.name}`)).toEqual(before.map((r) => `${r.type}:${r.name}`));
    const schedulerSql = (rows) => rows.filter((r) => r.name.includes('schedules_v1') || r.name.includes('occurrences_v1')).map((r) => r.sql);
    expect(schedulerSql(after)).toEqual(schedulerSql(before));
  });

  it('createSchedulerV1Queries constructs without throwing after one pass', () => {
    const { createSchedulerV1Queries } = require('../../src/scheduler/scheduler-v1');
    migrateTables(db);
    // Constructor prepares INSERTs immediately — 'no such table' throws here.
    expect(() => createSchedulerV1Queries(db)).not.toThrow();
  });

  it('already-wide DB: scheduler ensure does not alter rows or tables', () => {
    // Pre-existing wide v1 tables + a seeded run.
    db.exec(`
      CREATE TABLE automation_runs_v1 (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, profile_id TEXT NOT NULL,
        manifest_snapshot TEXT NOT NULL, max_parallel INTEGER NOT NULL DEFAULT 2,
        status TEXT NOT NULL CHECK(status IN ('queued','running','completed','partial','cancelling','failed','cancelled','timed_out')),
        cancel_requested INTEGER NOT NULL DEFAULT 0, error_code TEXT,
        created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE automation_run_tasks_v1 (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, profile_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','waiting_lease','starting_browser','running','completed','cancelling','cancelled','failed','timed_out')),
        exit_code INTEGER, browser_instance_id TEXT, child_pgid INTEGER, error_code TEXT,
        started_at TEXT, completed_at TEXT, updated_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES automation_runs_v1(id) ON DELETE CASCADE,
        UNIQUE(run_id, profile_id)
      );
    `);
    db.prepare("INSERT INTO automation_runs_v1 (id, project_id, profile_id, manifest_snapshot, status, created_at, updated_at) VALUES ('r1','p','11111111-1111-4111-8111-111111111111','{}','partial','t','t')").run();
    migrateTables(db);
    expect(db.prepare('SELECT COUNT(*) AS c FROM automation_runs_v1').get().c).toBe(1);
    expect(db.pragma('table_info(automation_schedules_v1)').length).toBeGreaterThan(0);
    expect(db.prepare('PRAGMA integrity_check').pluck().get()).toBe('ok');
    expect(db.prepare('PRAGMA foreign_key_check').all().length).toBe(0);
  });

  it('narrow pre-v1 DB: widening still runs AND scheduler tables ensured', () => {
    // Narrow tables with a seeded 1x1 row (widening path must preserve it).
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
    db.prepare("INSERT INTO automation_runs_v1 (id, project_id, profile_id, manifest_snapshot, status, created_at, updated_at) VALUES ('old-run','p','11111111-1111-4111-8111-111111111111','{}','queued','t1','t1')").run();
    db.prepare("INSERT INTO automation_run_tasks_v1 (id, run_id, profile_id, status, updated_at) VALUES ('old-task','old-run','11111111-1111-4111-8111-111111111111','queued','t1')").run();
    migrateTables(db);
    // Widening happened.
    const run = db.prepare("SELECT * FROM automation_runs_v1 WHERE id='old-run'").get();
    expect(run).toBeTruthy();
    expect(db.pragma('table_info(automation_runs_v1)').map((r) => r.name)).toContain('max_parallel');
    // Scheduler ensured too.
    expect(db.pragma('table_info(automation_schedules_v1)').length).toBeGreaterThan(0);
    expect(db.pragma('table_info(automation_schedule_occurrences_v1)').length).toBeGreaterThan(0);
  });
});
