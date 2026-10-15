import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

// WMM-20261015-01: run retry. Migration (retried_from_run_id column) +
// executor.retryFailed guards matrix + submit + provenance + grep-control.

const { AutomationV1Executor } = require('../../src/services/automation-v1-executor');
const { migrateTables } = require('../../src/db/schema.js');
const { createAutomationV1Queries } = require('../../src/db/automation-v1.js');
const { createBrowserLifecycleQueries } = require('../../src/db/browser-instances.js');

const PROFILE_A = '11111111-1111-4111-8111-111111111111';
const PROFILE_B = '22222222-2222-4222-8222-222222222222';
const PROFILE_C = '33333333-3333-4333-8333-333333333333';
const tmpDirs = [];

function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-automation-retry-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

// --- Migration: retried_from_run_id column --------------------------------

describe('migrateTables — retried_from_run_id column (WMM-20261015-01)', () => {
  let db;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec('CREATE TABLE profiles (id TEXT PRIMARY KEY, number INTEGER, name TEXT);');
    db.exec('CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY, value TEXT);');
    db.prepare("INSERT INTO profiles (id, number, name) VALUES (?, 1, 'p')").run(PROFILE_A);
  });

  it('fresh DB carries the column after one pass', () => {
    migrateTables(db);
    const cols = db.pragma('table_info(automation_runs_v1)').map((r) => r.name);
    expect(cols).toContain('retried_from_run_id');
    // Second pass is a no-op (idempotent).
    migrateTables(db);
    expect(db.pragma('table_info(automation_runs_v1)').map((r) => r.name)).toContain('retried_from_run_id');
    expect(db.prepare('PRAGMA integrity_check').pluck().get()).toBe('ok');
    expect(db.prepare('PRAGMA foreign_key_check').all().length).toBe(0);
  });

  it('pre-column DB: ALTER adds the column, old rows stay NULL, second pass no-op', () => {
    // Old-schema table (pre-slice shape: no retried_from_run_id).
    db.exec(`
      CREATE TABLE automation_runs_v1 (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, profile_id TEXT NOT NULL,
        manifest_snapshot TEXT NOT NULL, max_parallel INTEGER NOT NULL DEFAULT 2,
        status TEXT NOT NULL CHECK(status IN ('queued','running','completed','partial','cancelling','failed','cancelled','timed_out')),
        cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0,1)), error_code TEXT,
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
    db.prepare("INSERT INTO automation_runs_v1 (id, project_id, profile_id, manifest_snapshot, max_parallel, status, created_at, updated_at) VALUES ('old-run','p',?,'{}',2,'partial','t','t')").run(PROFILE_A);
    migrateTables(db);
    const run = db.prepare('SELECT * FROM automation_runs_v1 WHERE id = ?').get('old-run');
    expect(run).toBeTruthy();
    expect(run.retried_from_run_id).toBeNull();
    // Column accepts a value.
    db.prepare("UPDATE automation_runs_v1 SET retried_from_run_id = 'src-run' WHERE id = 'old-run'").run();
    expect(db.prepare('SELECT retried_from_run_id FROM automation_runs_v1 WHERE id = ?').get('old-run').retried_from_run_id).toBe('src-run');
    // Second pass: no-op, data intact.
    migrateTables(db);
    expect(db.prepare('SELECT COUNT(*) AS c FROM automation_runs_v1').get().c).toBe(1);
    expect(db.prepare('PRAGMA integrity_check').pluck().get()).toBe('ok');
    expect(db.prepare('PRAGMA foreign_key_check').all().length).toBe(0);
  });

  it('widening rebuild carries the column (narrow CHECK pre-column DB)', () => {
    // Narrow CHECK + no retried_from_run_id: widening rebuilds the table and
    // the rebuild must include the new column in both DDL and INSERT...SELECT.
    db.exec(`
      CREATE TABLE automation_runs_v1 (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, profile_id TEXT NOT NULL,
        manifest_snapshot TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','cancelled','timed_out')),
        cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0,1)), error_code TEXT,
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
    db.prepare("INSERT INTO automation_runs_v1 (id, project_id, profile_id, manifest_snapshot, status, created_at, updated_at) VALUES ('old-run','p',?,'{}','queued','t','t')").run(PROFILE_A);
    migrateTables(db);
    const cols = db.pragma('table_info(automation_runs_v1)').map((r) => r.name);
    expect(cols).toContain('retried_from_run_id');
    expect(cols).toContain('max_parallel');
    const run = db.prepare('SELECT * FROM automation_runs_v1 WHERE id = ?').get('old-run');
    expect(run).toBeTruthy();
    expect(run.retried_from_run_id).toBeNull();
    expect(db.prepare('PRAGMA integrity_check').pluck().get()).toBe('ok');
    expect(db.prepare('PRAGMA foreign_key_check').all().length).toBe(0);
  });
});

// --- Queries: setRetriedFrom ----------------------------------------------

describe('automation v1 queries — setRetriedFrom (WMM-20261015-01)', () => {
  function makeDb() {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec('CREATE TABLE profiles (id TEXT PRIMARY KEY, number INTEGER, name TEXT);');
    db.exec('CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY, value TEXT);');
    for (const pid of [PROFILE_A, PROFILE_B, PROFILE_C]) {
      db.prepare("INSERT INTO profiles (id, number, name) VALUES (?, 1, 'p')").run(pid);
    }
    migrateTables(db);
    return db;
  }

  it('records provenance on the new run and never touches the source', () => {
    const db = makeDb();
    const queries = createAutomationV1Queries(db);
    const now = new Date().toISOString();
    const sourceId = crypto.randomUUID();
    const newId = crypto.randomUUID();
    queries.createMulti(
      { id: sourceId, projectId: 'demo', profileId: PROFILE_A, maxParallel: 2, manifestSnapshot: '{}', now },
      [{ id: crypto.randomUUID(), runId: sourceId, profileId: PROFILE_A, now }],
    );
    queries.createMulti(
      { id: newId, projectId: 'demo', profileId: PROFILE_B, maxParallel: 2, manifestSnapshot: '{}', now },
      [{ id: crypto.randomUUID(), runId: newId, profileId: PROFILE_B, now }],
    );
    queries.setRetriedFrom(newId, sourceId);
    const newRun = queries.getRun(newId);
    expect(newRun.retried_from_run_id).toBe(sourceId);
    // Source run is never mutated by provenance recording.
    const sourceRun = queries.getRun(sourceId);
    expect(sourceRun.retried_from_run_id).toBeNull();
    db.close();
  });

  it('no-ops on missing ids (best-effort provenance)', () => {
    const db = makeDb();
    const queries = createAutomationV1Queries(db);
    expect(() => queries.setRetriedFrom(null, 'x')).not.toThrow();
    expect(() => queries.setRetriedFrom('x', null)).not.toThrow();
    db.close();
  });
});

// --- Executor: retryFailed -------------------------------------------------

function makeExecutor(fixture, db, { profiles = [PROFILE_A, PROFILE_B, PROFILE_C], spawnCalls = [] } = {}) {
  const browser = {
    start: vi.fn(async (args) => ({ browser_instance_id: args.browserInstanceId })),
    runtime: { getCdpEndpoint: vi.fn(async () => 'http://127.0.0.1:19999') },
    stop: vi.fn(async () => ({})),
  };
  return new AutomationV1Executor({
    db,
    queries: createAutomationV1Queries(db),
    lifecycleQueries: createBrowserLifecycleQueries(db),
    automationRoot: fixture.root,
    dataDir: tmpDir(),
    python: '/bin/sh',
    browserLifecycle: browser,
    spawn: (...args) => {
      spawnCalls.push(args);
      const child = new EventEmitter();
      child.pid = 9101;
      child.exitCode = null;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from('fixture output\n'));
        child.exitCode = 0;
        child.emit('close', 0);
      });
      return child;
    },
  });
}

describe('executor.retryFailed (WMM-20261015-01)', () => {
  let db;
  let fixture;
  let executor;

  function projectFixture() {
    const root = tmpDir();
    const projectId = 'sample-project';
    const projectDir = path.join(root, 'projects', projectId);
    fs.mkdirSync(projectDir, { recursive: true });
    const manifest = {
      projectId, version: '1.0.0', manifestFormat: 'webmm-automation-project',
      manifestVersion: 1, entrypoint: 'main.py', timeoutSeconds: 5,
    };
    const raw = JSON.stringify(manifest);
    const entry = 'print("ok")\n';
    fs.writeFileSync(path.join(projectDir, 'project.json'), raw);
    fs.writeFileSync(path.join(projectDir, 'main.py'), entry);
    return {
      root, projectId, entrypoint: path.join(projectDir, 'main.py'),
      snapshot: {
        projectId, manifest,
        manifestSha256: crypto.createHash('sha256').update(raw).digest('hex'),
        entrypointSha256: crypto.createHash('sha256').update(entry).digest('hex'),
      },
    };
  }

  function makeDb() {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec('CREATE TABLE profiles (id TEXT PRIMARY KEY, number INTEGER, name TEXT, fingerprint_seed TEXT, platform TEXT, user_agent TEXT, screen_resolution TEXT, hardware_cores INTEGER, hardware_memory INTEGER, extensions TEXT DEFAULT \'[]\', tags TEXT DEFAULT \'[]\', notes TEXT DEFAULT \'\', status TEXT DEFAULT \'stopped\');');
    db.exec('CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY, value TEXT);');
    for (const pid of [PROFILE_A, PROFILE_B, PROFILE_C]) {
      db.prepare("INSERT INTO profiles (id, number, name, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory, extensions, tags, notes, status) VALUES (?, 1, 'p', 'seed', 'linux', 'ua', '1280x800', 2, 4, '[]', '[]', '', 'stopped')").run(pid);
    }
    migrateTables(db);
    return db;
  }

  function seedTerminalRun(status, taskStatuses) {
    // taskStatuses: array of { profileId, status }
    const now = new Date().toISOString();
    const runId = crypto.randomUUID();
    const tasks = taskStatuses.map((t) => ({ id: crypto.randomUUID(), runId, profileId: t.profileId, now }));
    executor.queries.createMulti(
      { id: runId, projectId: fixture.projectId, profileId: taskStatuses[0].profileId, maxParallel: 3, manifestSnapshot: JSON.stringify(fixture.snapshot), now },
      tasks,
    );
    for (const [i, t] of taskStatuses.entries()) {
      executor.queries.markTask(tasks[i].id, t.status, t.status === 'completed' ? 0 : 1, t.status === 'completed' ? null : 'PROCESS_FAILED');
    }
    executor.queries.markRun(runId, status, status === 'partial' ? 'PARTIAL_FAILURE' : null);
    return { runId, tasks };
  }

  beforeEach(() => {
    fixture = projectFixture();
    db = makeDb();
    executor = makeExecutor(fixture, db);
  });

  afterEach(() => {
    try { db.close(); } catch { /* ignore */ }
  });

  it('partial run with 2 failed of 5 → retry creates a run on exactly 2 profiles with byte-identical snapshot and inherited maxParallel', () => {
    // Seed with maxParallel=2 (DEFAULT) so the clamp is a no-op and the
    // inherited value is directly observable.
    const now = new Date().toISOString();
    const runId = crypto.randomUUID();
    const tasks = [
      { id: crypto.randomUUID(), runId, profileId: PROFILE_A, now },
      { id: crypto.randomUUID(), runId, profileId: PROFILE_B, now },
      { id: crypto.randomUUID(), runId, profileId: PROFILE_C, now },
    ];
    executor.queries.createMulti(
      { id: runId, projectId: fixture.projectId, profileId: PROFILE_A, maxParallel: 2, manifestSnapshot: JSON.stringify(fixture.snapshot), now },
      tasks,
    );
    executor.queries.markTask(tasks[0].id, 'completed', 0, null);
    executor.queries.markTask(tasks[1].id, 'failed', 1, 'PROCESS_FAILED');
    executor.queries.markTask(tasks[2].id, 'timed_out', null, 'TIMED_OUT');
    executor.queries.markRun(runId, 'partial', 'PARTIAL_FAILURE');

    const newRun = executor.retryFailed(runId);
    // 2 failed profiles (B + C), A not retried.
    expect(newRun.retried_from_run_id).toBe(runId);
    const newTasks = executor.queries.getTasks(newRun.id);
    expect(newTasks).toHaveLength(2);
    const newProfiles = newTasks.map((t) => t.profile_id).sort();
    expect(newProfiles).toEqual([PROFILE_B, PROFILE_C].sort());
    // Snapshot byte-identical (same object stringified).
    const source = executor.queries.getRun(runId);
    expect(newRun.manifest_snapshot).toBe(source.manifest_snapshot);
    // maxParallel inherited from source (clamp is a no-op at 2).
    expect(newRun.max_parallel).toBe(source.max_parallel);
  });

  it('matrix: non-existent run → RUN_NOT_FOUND; running/queued → 409; cancelled → 409; all-ok completed → 409 NO_RETRYABLE_TASKS', () => {
    // Non-existent
    expect(() => executor.retryFailed(crypto.randomUUID())).toThrow(expect.objectContaining({ code: 'RUN_NOT_FOUND' }));
    // Invalid id shape
    expect(() => executor.retryFailed('not-a-uuid')).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }));
    // running (non-terminal)
    const { runId: runningId } = seedTerminalRun('running', [
      { profileId: PROFILE_A, status: 'running' },
      { profileId: PROFILE_B, status: 'completed' },
    ]);
    expect(() => executor.retryFailed(runningId)).toThrow(expect.objectContaining({ code: 'RUN_NOT_RETRYABLE' }));
    // queued
    const { runId: queuedId } = seedTerminalRun('queued', [
      { profileId: PROFILE_A, status: 'queued' },
      { profileId: PROFILE_B, status: 'queued' },
    ]);
    expect(() => executor.retryFailed(queuedId)).toThrow(expect.objectContaining({ code: 'RUN_NOT_RETRYABLE' }));
    // cancelled — deliberate user action
    const { runId: cancelledId } = seedTerminalRun('cancelled', [
      { profileId: PROFILE_A, status: 'cancelled' },
      { profileId: PROFILE_B, status: 'completed' },
    ]);
    expect(() => executor.retryFailed(cancelledId)).toThrow(expect.objectContaining({ code: 'RUN_NOT_RETRYABLE' }));
    // all-ok completed — no failed tasks
    const { runId: okId } = seedTerminalRun('completed', [
      { profileId: PROFILE_A, status: 'completed' },
      { profileId: PROFILE_B, status: 'completed' },
    ]);
    expect(() => executor.retryFailed(okId)).toThrow(expect.objectContaining({ code: 'NO_RETRYABLE_TASKS' }));
  });

  it('deleted profile → RETRY_PROFILE_MISSING + details.profiles (UUIDs only)', () => {
    const { runId } = seedTerminalRun('failed', [
      { profileId: PROFILE_A, status: 'failed' },
      { profileId: PROFILE_B, status: 'failed' },
    ]);
    // Delete one profile directly.
    db.prepare('DELETE FROM profiles WHERE id = ?').run(PROFILE_A);
    let err;
    try { executor.retryFailed(runId); } catch (e) { err = e; }
    expect(err).toBeTruthy();
    expect(err.code).toBe('RETRY_PROFILE_MISSING');
    expect(err.details.profiles).toEqual([PROFILE_A]);
    // No new run created.
    expect(executor.queries.getRun(runId).retried_from_run_id).toBeNull();
  });

  it('repeat POST creates another new run (non-idempotent, like create)', () => {
    const { runId } = seedTerminalRun('failed', [
      { profileId: PROFILE_A, status: 'failed' },
      { profileId: PROFILE_B, status: 'failed' },
    ]);
    const first = executor.retryFailed(runId);
    const second = executor.retryFailed(runId);
    expect(first.id).not.toBe(second.id);
    expect(second.retried_from_run_id).toBe(runId);
    // Source run untouched.
    const source = executor.queries.getRun(runId);
    expect(source.status).toBe('failed');
    expect(source.retried_from_run_id).toBeNull();
  });

  it('retry-of-retry works naturally: retried_from = immediate parent', () => {
    const { runId } = seedTerminalRun('failed', [
      { profileId: PROFILE_A, status: 'failed' },
    ]);
    const retry1 = executor.retryFailed(runId);
    expect(retry1.retried_from_run_id).toBe(runId);
    // Mark retry1 failed, retry it → retry2's parent is retry1 (not runId).
    executor.queries.markTask(executor.queries.getTasks(retry1.id)[0].id, 'failed', 1, 'PROCESS_FAILED');
    executor.queries.markRun(retry1.id, 'failed', 'PROCESS_FAILED');
    const retry2 = executor.retryFailed(retry1.id);
    expect(retry2.retried_from_run_id).toBe(retry1.id);
    expect(retry2.retried_from_run_id).not.toBe(runId);
  });

  it('executor never auto-retries: no internal caller of retryFailed besides the route (grep-control)', () => {
    // Static grep over the executor source: retryFailed must appear only as
    // its own definition — never called inside execute/executeMulti/tick.
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'src', 'services', 'automation-v1-executor.js'),
      'utf8',
    );
    // Definition line.
    const defMatches = src.match(/retryFailed\(runId\)\s*\{/g) || [];
    expect(defMatches.length).toBe(1);
    // All other occurrences must be comments (// ... retryFailed) or the
    // method definition — no `this.retryFailed(` invocation inside methods.
    const callSites = src.match(/this\.retryFailed\(/g) || [];
    expect(callSites.length).toBe(0);
  });
});
