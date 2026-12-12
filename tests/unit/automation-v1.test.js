import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

// Focused executor contract tests (WMM-20260930-01 §8): snapshot identity,
// single Run/Task creation with automation lease, busy/no-python safety,
// idempotent cancel, timeout and scoped spawn.
const { AutomationV1Executor, validateManifestSnapshot } = require('../../src/services/automation-v1-executor');
const { createTables } = require('../../src/db/schema.js');
const { createAutomationV1Queries } = require('../../src/db/automation-v1.js');
const { createBrowserLifecycleQueries } = require('../../src/db/browser-instances.js');
const { createProfileDataQueries } = require('../../src/db/profile-data.js');

const PROFILE_ID = '11111111-1111-4111-8111-111111111111';
const RUN_ID = '22222222-2222-4222-8222-222222222222';
const TASK_ID = '33333333-3333-4333-8333-333333333333';
const INSTANCE_ID = '44444444-4444-4444-8444-444444444444';
const tmpDirs = [];

function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-automation-v1-'));
  tmpDirs.push(dir);
  return dir;
}

function projectFixture(overrides = {}) {
  const root = tmpDir();
  const projectId = 'sample-project';
  const projectDir = path.join(root, 'projects', projectId);
  fs.mkdirSync(projectDir, { recursive: true });
  const manifest = {
    projectId,
    version: '1.0.0',
    manifestFormat: 'webmm-automation-project',
    manifestVersion: 1,
    entrypoint: 'main.py',
    timeoutSeconds: 5,
    ...overrides,
  };
  const raw = JSON.stringify(manifest);
  const entry = 'print("ok")\n';
  fs.writeFileSync(path.join(projectDir, 'project.json'), raw);
  fs.writeFileSync(path.join(projectDir, 'main.py'), entry);
  return {
    root,
    projectId,
    entrypoint: path.join(projectDir, 'main.py'),
    snapshot: {
      projectId,
      manifest,
      manifestSha256: crypto.createHash('sha256').update(raw).digest('hex'),
      entrypointSha256: crypto.createHash('sha256').update(entry).digest('hex'),
    },
  };
}

function makeDb() {
  const db = new Database(':memory:');
  createTables(db);
  db.prepare("INSERT INTO profiles (id, number, name, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory, extensions, tags, notes, status) VALUES (?, 1, 'p', 'seed', 'windows', 'ua', '1280x800', 2, 4, '[]', '[]', '', 'stopped')").run(PROFILE_ID);
  return db;
}

// Immediate-exit stub child: records spawn args, never touches the network.
function immediateChild(exitCode = 0) {
  const child = new EventEmitter();
  child.pid = 9101;
  child.exitCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  queueMicrotask(() => {
    child.stdout.emit('data', Buffer.from('fixture output\n'));
    child.exitCode = exitCode;
    child.emit('close', exitCode);
  });
  return child;
}

function immediateSpawn(calls) {
  return vi.fn((...args) => {
    calls.push(args);
    return immediateChild(0);
  });
}

// Immediate-exit stub child that captures context.json contents during the
// spawn call (WMM-20261013-01): reads the file synchronously before the
// finally block can delete it.
function immediateSpawnCapture(calls, captured) {
  return vi.fn((...args) => {
    calls.push(args);
    const contextPath = args[1].find((a) => String(a).endsWith('context.json'));
    if (contextPath && captured) {
      captured.push(JSON.parse(fs.readFileSync(contextPath, 'utf8')));
    }
    return immediateChild(0);
  });
}

function waitFor(fn, timeoutMs = 8000) {
  const start = Date.now();
  return (async () => {
    for (;;) {
      const value = fn();
      if (value) return value;
      if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

describe('automation v1 executor (WMM-20260930-01)', () => {
  it('accepts a matching snapshot identity without importing project code', () => {
    const fixture = projectFixture();
    const checked = validateManifestSnapshot(fixture.snapshot, fixture.root);
    expect(checked.projectId).toBe(fixture.projectId);
    expect(checked.entrypoint).toBe(fixture.entrypoint);
    expect(checked.manifest.version).toBe('1.0.0');
  });

  it('rejects a manifest whose bytes changed after the snapshot', () => {
    const fixture = projectFixture();
    fs.writeFileSync(
      path.join(fixture.root, 'projects', fixture.projectId, 'project.json'),
      JSON.stringify({ ...fixture.snapshot.manifest, version: '9.9.9' }),
    );
    expect(() => validateManifestSnapshot(fixture.snapshot, fixture.root)).toThrow(
      expect.objectContaining({ code: 'MANIFEST_MISMATCH' }),
    );
  });

  it('rejects an unavailable manifest without creating anything', () => {
    const fixture = projectFixture();
    fs.rmSync(path.join(fixture.root, 'projects', fixture.projectId, 'project.json'));
    expect(() => validateManifestSnapshot(fixture.snapshot, fixture.root)).toThrow(
      expect.objectContaining({ code: 'MANIFEST_UNAVAILABLE' }),
    );
  });

  it('submit creates one run plus one task with an automation lease and fixed argv', async () => {
    const fixture = projectFixture();
    const db = makeDb();
    const spawnCalls = [];
    const stops = [];
    const lifecycleQueries = createBrowserLifecycleQueries(db);
    const browser = {
      start: vi.fn(async (args) => ({ browser_instance_id: args.browserInstanceId })),
      runtime: { getCdpEndpoint: vi.fn(async () => 'http://127.0.0.1:19999') },
      // Emulates the real service contract: an owner-matching stop settles
      // the instance terminal and releases the lease in one transaction.
      stop: vi.fn(async (args) => {
        stops.push(args);
        const lease = lifecycleQueries.getLease(args.profileId);
        if (lease && args.expectedOwnerType === lease.owner_type && args.expectedOwnerId === lease.owner_id) {
          lifecycleQueries.settleTerminal(lease.browser_instance_id, { state: 'stopped' });
        }
        return {};
      }),
    };
    const executor = new AutomationV1Executor({
      db,
      queries: createAutomationV1Queries(db),
      lifecycleQueries,
      automationRoot: fixture.root,
      dataDir: tmpDir(),
      python: '/bin/sh',
      browserLifecycle: browser,
      spawn: immediateSpawn(spawnCalls),
    });
    const run = executor.submit({ snapshot: fixture.snapshot, profileId: PROFILE_ID });
    expect(run.project_id).toBe(fixture.projectId);
    // Immediate dispatch may already have marked the run running; both are
    // valid durable states right after acceptance.
    expect(['queued', 'running']).toContain(run.status);

    const tasks = executor.queries.getTasks(run.id);
    expect(tasks).toHaveLength(1);
    const lease = executor.lifecycleQueries.getLease(PROFILE_ID);
    expect(lease.owner_type).toBe('automation');
    expect(lease.owner_id).toBe(`automation:${run.id}:${tasks[0].id}`);
    expect(fs.existsSync(path.join(executor._runDir(run.id), 'run.log'))).toBe(true);

    const terminal = await waitFor(() => {
      const current = executor.queries.getRun(run.id);
      return ['completed', 'failed', 'cancelled', 'timed_out'].includes(current.status) ? current : null;
    });
    expect(terminal.status).toBe('completed');
    // Fixed protocol: validated entrypoint plus exactly one context flag, in a
    // per-task writable cwd that is never the read-only source mount.
    expect(spawnCalls).toHaveLength(1);
    const [python, argv, options] = spawnCalls[0];
    expect(python).toBe('/bin/sh');
    expect(argv[0]).toBe(fixture.entrypoint);
    expect(argv).toEqual([fixture.entrypoint, '--webmm-context-file', expect.any(String)]);
    expect(argv.join(' ')).not.toContain('http://127.0.0.1:19999');
    expect(options.cwd).toContain(run.id);
    expect(options.cwd).not.toBe(fixture.root);
    expect(options.shell).toBe(false);
    expect(options.env).toEqual({ PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' });
    // Terminal cleanup: context removed, owned browser stopped, lease released.
    expect(fs.existsSync(path.join(executor._runDir(run.id), tasks[0].id, 'context.json'))).toBe(false);
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatchObject({ profileId: PROFILE_ID, expectedOwnerType: 'automation' });
    expect(executor.lifecycleQueries.getLease(PROFILE_ID)).toBeNull();
    db.close();
  });

  // WMM-20261013-01: opaque profile KV injected into context.json.
  it('context.json carries profileData deep-equal to the stored KV row', async () => {
    const fixture = projectFixture();
    const db = makeDb();
    const kvValue = { lastRun: '2026-10-13T09:00:00Z', flags: ['once'], nested: { n: 2 } };
    createProfileDataQueries(db).upsert(PROFILE_ID, JSON.stringify(kvValue), new Date().toISOString());
    const spawnCalls = [];
    const captured = [];
    const browser = {
      start: vi.fn(async (args) => ({ browser_instance_id: args.browserInstanceId })),
      runtime: { getCdpEndpoint: vi.fn(async () => 'http://127.0.0.1:19999') },
      stop: vi.fn(async () => ({})),
    };
    const executor = new AutomationV1Executor({
      db,
      queries: createAutomationV1Queries(db),
      lifecycleQueries: createBrowserLifecycleQueries(db),
      automationRoot: fixture.root,
      dataDir: tmpDir(),
      python: '/bin/sh',
      browserLifecycle: browser,
      spawn: immediateSpawnCapture(spawnCalls, captured),
    });
    const run = executor.submit({ snapshot: fixture.snapshot, profileId: PROFILE_ID });
    await waitFor(() => {
      const current = executor.queries.getRun(run.id);
      return ['completed', 'failed', 'cancelled', 'timed_out'].includes(current.status) ? current : null;
    });
    expect(spawnCalls).toHaveLength(1);
    expect(captured).toHaveLength(1);
    expect(captured[0].profileData).toEqual(kvValue);
    // Context stays backward compatible: existing fields unchanged.
    expect(captured[0].profileId).toBe(PROFILE_ID);
    expect(captured[0].runId).toBe(run.id);
    expect(captured[0].cdpEndpoint).toBe('http://127.0.0.1:19999');
    expect(captured[0].outputDir).toContain(run.id);
    db.close();
  });

  it('context.json carries profileData null when the KV row was never written', async () => {
    const fixture = projectFixture();
    const db = makeDb();
    const spawnCalls = [];
    const captured = [];
    const browser = {
      start: vi.fn(async (args) => ({ browser_instance_id: args.browserInstanceId })),
      runtime: { getCdpEndpoint: vi.fn(async () => 'http://127.0.0.1:19999') },
      stop: vi.fn(async () => ({})),
    };
    const executor = new AutomationV1Executor({
      db,
      queries: createAutomationV1Queries(db),
      lifecycleQueries: createBrowserLifecycleQueries(db),
      automationRoot: fixture.root,
      dataDir: tmpDir(),
      python: '/bin/sh',
      browserLifecycle: browser,
      spawn: immediateSpawnCapture(spawnCalls, captured),
    });
    const run = executor.submit({ snapshot: fixture.snapshot, profileId: PROFILE_ID });
    await waitFor(() => {
      const current = executor.queries.getRun(run.id);
      return ['completed', 'failed', 'cancelled', 'timed_out'].includes(current.status) ? current : null;
    });
    expect(spawnCalls).toHaveLength(1);
    expect(captured[0].profileData).toBeNull();
    db.close();
  });

  it('corrupt KV row fails the task closed (EXECUTION_SETUP_FAILED), context never written', async () => {
    const fixture = projectFixture();
    const db = makeDb();
    db.prepare('INSERT INTO profile_data (profile_id, value, updated_at) VALUES (?, ?, ?)')
      .run(PROFILE_ID, 'not-json-at-all', new Date().toISOString());
    const spawnCalls = [];
    const browser = {
      start: vi.fn(async (args) => ({ browser_instance_id: args.browserInstanceId })),
      runtime: { getCdpEndpoint: vi.fn(async () => 'http://127.0.0.1:19999') },
      stop: vi.fn(async () => ({})),
    };
    const executor = new AutomationV1Executor({
      db,
      queries: createAutomationV1Queries(db),
      lifecycleQueries: createBrowserLifecycleQueries(db),
      automationRoot: fixture.root,
      dataDir: tmpDir(),
      python: '/bin/sh',
      browserLifecycle: browser,
      spawn: immediateSpawnCapture(spawnCalls, null),
    });
    const run = executor.submit({ snapshot: fixture.snapshot, profileId: PROFILE_ID });
    await waitFor(() => {
      const current = executor.queries.getRun(run.id);
      return ['completed', 'failed', 'cancelled', 'timed_out'].includes(current.status) ? current : null;
    });
    expect(spawnCalls).toHaveLength(0);
    const tasks = executor.queries.getTasks(run.id);
    const run2 = executor.queries.getRun(run.id);
    expect(run2.status).toBe('failed');
    expect(run2.error_code).toBe('EXECUTION_SETUP_FAILED');
    expect(tasks[0].error_code).toBe('EXECUTION_SETUP_FAILED');
    db.close();
  });

  it('submit fails safely without a validated fixed interpreter and keeps no lease', () => {
    const fixture = projectFixture();
    const db = makeDb();
    const queries = createAutomationV1Queries(db);
    const create = vi.spyOn(queries, 'create');
    const executor = new AutomationV1Executor({
      db,
      queries,
      lifecycleQueries: createBrowserLifecycleQueries(db),
      automationRoot: fixture.root,
      dataDir: tmpDir(),
      python: '/nonexistent/python3',
      browserLifecycle: {},
    });
    expect(() => executor.submit({ snapshot: fixture.snapshot, profileId: PROFILE_ID })).toThrow(
      expect.objectContaining({ code: 'EXECUTOR_UNAVAILABLE' }),
    );
    expect(create).not.toHaveBeenCalled();
    expect(executor.lifecycleQueries.getLease(PROFILE_ID)).toBeNull();
    expect(db.prepare('SELECT count(*) AS count FROM automation_runs_v1').get().count).toBe(0);
    db.close();
  });

  it('submit on a busy profile yields PROFILE_BUSY with no run record', () => {
    const fixture = projectFixture();
    const db = makeDb();
    const lifecycleQueries = createBrowserLifecycleQueries(db);
    lifecycleQueries.acquire(PROFILE_ID, { ownerType: 'manual', ownerId: 'manual:other', browserInstanceId: INSTANCE_ID });
    const queries = createAutomationV1Queries(db);
    const create = vi.spyOn(queries, 'create');
    const executor = new AutomationV1Executor({
      db,
      queries,
      lifecycleQueries,
      automationRoot: fixture.root,
      dataDir: tmpDir(),
      python: '/bin/sh',
      browserLifecycle: {},
    });
    expect(() => executor.submit({ snapshot: fixture.snapshot, profileId: PROFILE_ID })).toThrow(
      expect.objectContaining({ code: 'PROFILE_BUSY' }),
    );
    expect(create).not.toHaveBeenCalled();
    db.close();
  });

  it('repeated cancel of a terminal run keeps one terminal commit', async () => {
    const fixture = projectFixture();
    const db = makeDb();
    const browser = {
      start: vi.fn(async (args) => ({ browser_instance_id: args.browserInstanceId })),
      runtime: { getCdpEndpoint: vi.fn(async () => 'http://127.0.0.1:19998') },
      stop: vi.fn(async () => ({})),
    };
    const executor = new AutomationV1Executor({
      db,
      queries: createAutomationV1Queries(db),
      lifecycleQueries: createBrowserLifecycleQueries(db),
      automationRoot: fixture.root,
      dataDir: tmpDir(),
      python: '/bin/sh',
      browserLifecycle: browser,
      spawn: immediateSpawn([]),
    });
    const run = executor.submit({ snapshot: fixture.snapshot, profileId: PROFILE_ID });
    await waitFor(() => {
      const current = executor.queries.getRun(run.id);
      return current.status === 'completed' ? current : null;
    });
    const first = executor.cancel(run.id);
    const second = executor.cancel(run.id);
    expect(first.status).toBe('completed');
    expect(second.status).toBe('completed');
    const tasks = executor.queries.getTasks(run.id);
    expect(tasks[0].status).toBe('completed');
    db.close();
  });

  it('a child outliving its manifest timeout settles timed_out', async () => {
    const dataDir = tmpDir();
    const executor = new AutomationV1Executor({
      db: {},
      queries: { setTaskExecution: vi.fn() },
      lifecycleQueries: {},
      dataDir,
      python: '/bin/sh',
    });
    const runDir = executor._runDir(RUN_ID);
    fs.mkdirSync(runDir, { recursive: true });
    const outputDir = path.join(runDir, TASK_ID);
    fs.mkdirSync(outputDir, { recursive: true });
    const contextPath = path.join(outputDir, 'context.json');
    executor.spawn = vi.fn(() => {
      const child = new EventEmitter();
      child.pid = 9202;
      child.exitCode = null;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setTimeout(() => {
        child.exitCode = 0;
        child.emit('close', 0);
      }, 50);
      return child;
    });
    const result = await executor._spawnTask(
      RUN_ID,
      { id: TASK_ID, profile_id: PROFILE_ID, browser_instance_id: INSTANCE_ID },
      { entrypoint: '/tmp/entry.py', manifest: { timeoutSeconds: 0 } },
      contextPath,
      outputDir,
      'http://127.0.0.1:9222',
    );
    expect(result.status).toBe('timed_out');
    expect(result.failure).toBe('TIMED_OUT');
  });

  it('cancel during a running child settles cancelled exactly once', async () => {
    const dataDir = tmpDir();
    const executor = new AutomationV1Executor({
      db: {},
      queries: { setTaskExecution: vi.fn(), getRun: vi.fn(() => ({ cancel_requested: 0 })) },
      lifecycleQueries: {},
      dataDir,
      python: '/bin/sh',
    });
    const runDir = executor._runDir(RUN_ID);
    fs.mkdirSync(runDir, { recursive: true });
    const outputDir = path.join(runDir, TASK_ID);
    fs.mkdirSync(outputDir, { recursive: true });
    const contextPath = path.join(outputDir, 'context.json');
    executor.spawn = vi.fn(() => {
      const child = new EventEmitter();
      child.pid = 9303;
      child.exitCode = null;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setTimeout(() => {
        child.exitCode = null;
        child.emit('close', null);
      }, 100);
      return child;
    });
    const pending = executor._spawnTask(
      RUN_ID,
      { id: TASK_ID, profile_id: PROFILE_ID, browser_instance_id: INSTANCE_ID },
      { entrypoint: '/tmp/entry.py', manifest: { timeoutSeconds: 30 } },
      contextPath,
      outputDir,
      'http://127.0.0.1:9222',
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    executor.running.get(RUN_ID).cancel();
    const result = await pending;
    expect(result.status).toBe('cancelled');
  });
});

// WMM-20260930-04: multi-profile run aggregation and query-layer tests.
describe('automation v1 multi-profile (WMM-20260930-04)', () => {
  const PROFILE_A = '11111111-1111-4111-8111-111111111111';
  const PROFILE_B = '22222222-2222-4222-8222-222222222222';
  const PROFILE_C = '33333333-3333-4333-8333-333333333333';
  const RUN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  function multiDb() {
    const db = new Database(':memory:');
    createTables(db);
    for (const pid of [PROFILE_A, PROFILE_B, PROFILE_C]) {
      db.prepare("INSERT INTO profiles (id, number, name, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory, extensions, tags, notes, status) VALUES (?, 1, 'p', 'seed', 'linux', 'ua', '1280x800', 2, 4, '[]', '[]', '', 'stopped')").run(pid);
    }
    return db;
  }

  it('createMulti persists one run + N tasks transactionally with shared max_parallel', () => {
    const db = multiDb();
    const now = new Date().toISOString();
    const queries = createAutomationV1Queries(db);
    queries.createMulti(
      { id: RUN_ID, projectId: 'demo', profileId: PROFILE_A, maxParallel: 3, manifestSnapshot: '{}', now },
      [
        { id: crypto.randomUUID(), runId: RUN_ID, profileId: PROFILE_A, now },
        { id: crypto.randomUUID(), runId: RUN_ID, profileId: PROFILE_B, now },
        { id: crypto.randomUUID(), runId: RUN_ID, profileId: PROFILE_C, now },
      ],
    );
    const run = queries.getRun(RUN_ID);
    expect(run.max_parallel).toBe(3);
    const tasks = queries.getTasks(RUN_ID);
    expect(tasks).toHaveLength(3);
    expect(tasks.map((t) => t.profile_id).sort()).toEqual([PROFILE_A, PROFILE_B, PROFILE_C]);
    // UNIQUE guard prevents duplicate task for same profile within a run.
    const dupRunId = crypto.randomUUID();
    queries.createMulti(
      { id: dupRunId, projectId: 'demo', profileId: PROFILE_A, maxParallel: 2, manifestSnapshot: '{}', now },
      [{ id: crypto.randomUUID(), runId: dupRunId, profileId: PROFILE_A, now }],
    );
    const dupTaskId = crypto.randomUUID();
    expect(() => queries.createMulti(
      { id: dupRunId, projectId: 'demo', profileId: PROFILE_A, maxParallel: 2, manifestSnapshot: '{}', now },
      [{ id: dupTaskId, runId: dupRunId, profileId: PROFILE_A, now }],
    )).toThrow(); // UNIQUE(run_id, profile_id) violation
    db.close();
  });

  it('listRecentRuns returns allowlisted columns newest-first, capped, never manifest_snapshot (WMM-20261014-02)', () => {
    const db = multiDb();
    const queries = createAutomationV1Queries(db);
    const now = new Date().toISOString();
    const sensitiveManifest = JSON.stringify({ token: 'bot-token-secret', defaults: { proxy: 'user:pass@host' } });
    const runId1 = crypto.randomUUID();
    const runId2 = crypto.randomUUID();
    queries.createMulti(
      { id: runId1, projectId: 'demo-old', profileId: PROFILE_A, maxParallel: 2, manifestSnapshot: sensitiveManifest, now },
      [{ id: crypto.randomUUID(), runId: runId1, profileId: PROFILE_A, now }],
    );
    // Force a strictly later created_at (ISO string ordering).
    db.prepare("UPDATE automation_runs_v1 SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(runId1);
    queries.createMulti(
      { id: runId2, projectId: 'demo-new', profileId: PROFILE_B, maxParallel: 2, manifestSnapshot: sensitiveManifest, now },
      [{ id: crypto.randomUUID(), runId: runId2, profileId: PROFILE_B, now }],
    );
    const recent = queries.listRecentRuns(5);
    expect(recent).toHaveLength(2);
    // Newest first (created_at DESC).
    expect(recent[0].id).toBe(runId2);
    expect(recent[0].project_id).toBe('demo-new');
    // Allowlist: no manifest_snapshot, no sensitive manifest content.
    for (const row of recent) {
      expect(row.manifest_snapshot).toBeUndefined();
      expect(JSON.stringify(row)).not.toContain('bot-token-secret');
      expect(JSON.stringify(row)).not.toContain('user:pass@host');
    }
    // Cap: limit smaller than rows.
    expect(queries.listRecentRuns(1)).toHaveLength(1);
    db.close();
  });

  it('listRuns/countRuns: offset-page newest-first с id-тай-брейком, allowlist колонок, clamp (WMM-20261212-01)', () => {
    const db = multiDb();
    const queries = createAutomationV1Queries(db);
    const sensitiveManifest = JSON.stringify({ token: 'bot-token-secret', defaults: { proxy: 'user:pass@host' } });
    const now = new Date().toISOString();
    // Старый ран — всегда последний; три новых делят created_at → стабильный
    // порядок обеспечивает id DESC (страницы не «прыгают» между прогонами).
    const oldId = crypto.randomUUID();
    queries.create(
      { id: oldId, projectId: 'demo-old', profileId: PROFILE_A, maxParallel: 2, manifestSnapshot: sensitiveManifest, now: '2026-01-01T00:00:00.000Z' },
      [],
    );
    const sameTime = [];
    for (let i = 0; i < 3; i += 1) {
      const id = crypto.randomUUID();
      sameTime.push(id);
      queries.create(
        { id, projectId: 'demo', profileId: PROFILE_A, maxParallel: 2, manifestSnapshot: sensitiveManifest, now },
        [],
      );
    }
    const newestFirst = sameTime.slice().sort().reverse();
    const expected = [...newestFirst, oldId];

    expect(queries.countRuns()).toBe(4);
    expect(queries.listRuns(2, 0).map((r) => r.id)).toEqual(expected.slice(0, 2));
    expect(queries.listRuns(2, 2).map((r) => r.id)).toEqual(expected.slice(2, 4));
    expect(queries.listRuns(1, 3).map((r) => r.id)).toEqual([oldId]);
    expect(queries.listRuns(1, 4)).toHaveLength(0);
    expect(queries.listRuns(100, 0)).toHaveLength(4);

    // Allowlist: manifest_snapshot и его содержимое не покидают слой БД.
    for (const row of queries.listRuns(100, 0)) {
      expect(row.manifest_snapshot).toBeUndefined();
      expect(JSON.stringify(row)).not.toContain('bot-token-secret');
      expect(JSON.stringify(row)).not.toContain('user:pass@host');
      expect(Object.keys(row).sort()).toEqual(
        ['completed_at', 'created_at', 'error_code', 'id', 'max_parallel', 'profile_id', 'project_id', 'retried_from_run_id', 'started_at', 'status'].sort(),
      );
    }

    // error_code и провенанс доступны как колонки (их читает runSummaryDto).
    queries.markRun(newestFirst[0], 'failed', 'TIMED_OUT');
    queries.setRetriedFrom(newestFirst[0], oldId);
    const failed = queries.listRuns(1, 0)[0];
    expect(failed.id).toBe(newestFirst[0]);
    expect(failed.error_code).toBe('TIMED_OUT');
    expect(failed.retried_from_run_id).toBe(oldId);

    // Clamp по образцу listRecentRuns: limit всегда ≥1 и ≤100, offset ≥0.
    expect(queries.listRuns(-1, 0)).toHaveLength(1);
    expect(queries.listRuns(0, 0)).toHaveLength(4); // 0 → default 20
    expect(queries.listRuns(1000, 0)).toHaveLength(4);
    expect(queries.listRuns('abc', 'xyz')).toHaveLength(4);
    expect(queries.listRuns(20, -5).map((r) => r.id)).toEqual(expected);
    db.close();
  });

  it('aggregateRun yields completed when all tasks completed', () => {
    const db = multiDb();
    const queries = createAutomationV1Queries(db);
    const now = new Date().toISOString();
    const t1 = crypto.randomUUID(), t2 = crypto.randomUUID(), t3 = crypto.randomUUID();
    queries.createMulti(
      { id: RUN_ID, projectId: 'demo', profileId: PROFILE_A, maxParallel: 3, manifestSnapshot: '{}', now },
      [{ id: t1, runId: RUN_ID, profileId: PROFILE_A, now }, { id: t2, runId: RUN_ID, profileId: PROFILE_B, now }, { id: t3, runId: RUN_ID, profileId: PROFILE_C, now }],
    );
    for (const t of [t1, t2, t3]) queries.markTask(t, 'completed', 0, null);
    expect(queries.aggregateRun(RUN_ID)).toBe('completed');
    db.close();
  });

  it('aggregateRun yields partial for mixed ok + failure', () => {
    const db = multiDb();
    const queries = createAutomationV1Queries(db);
    const now = new Date().toISOString();
    const t1 = crypto.randomUUID(), t2 = crypto.randomUUID();
    queries.createMulti(
      { id: RUN_ID, projectId: 'demo', profileId: PROFILE_A, maxParallel: 2, manifestSnapshot: '{}', now },
      [{ id: t1, runId: RUN_ID, profileId: PROFILE_A, now }, { id: t2, runId: RUN_ID, profileId: PROFILE_B, now }],
    );
    queries.markTask(t1, 'completed', 0, null);
    queries.markTask(t2, 'failed', 1, 'PROCESS_FAILED');
    expect(queries.aggregateRun(RUN_ID)).toBe('partial');
    db.close();
  });

  it('aggregateRun yields failed when all tasks fail', () => {
    const db = multiDb();
    const queries = createAutomationV1Queries(db);
    const now = new Date().toISOString();
    const t1 = crypto.randomUUID(), t2 = crypto.randomUUID();
    queries.createMulti(
      { id: RUN_ID, projectId: 'demo', profileId: PROFILE_A, maxParallel: 2, manifestSnapshot: '{}', now },
      [{ id: t1, runId: RUN_ID, profileId: PROFILE_A, now }, { id: t2, runId: RUN_ID, profileId: PROFILE_B, now }],
    );
    queries.markTask(t1, 'failed', 1, 'PROCESS_FAILED');
    queries.markTask(t2, 'timed_out', null, 'TIMED_OUT');
    expect(queries.aggregateRun(RUN_ID)).toBe('failed');
    db.close();
  });

  it('aggregateRun yields cancelled when all tasks cancelled', () => {
    const db = multiDb();
    const queries = createAutomationV1Queries(db);
    const now = new Date().toISOString();
    const t1 = crypto.randomUUID();
    queries.createMulti(
      { id: RUN_ID, projectId: 'demo', profileId: PROFILE_A, maxParallel: 1, manifestSnapshot: '{}', now },
      [{ id: t1, runId: RUN_ID, profileId: PROFILE_A, now }],
    );
    queries.markTask(t1, 'cancelled', null, null);
    expect(queries.aggregateRun(RUN_ID)).toBe('cancelled');
    db.close();
  });

  it('aggregateRun yields running when some tasks non-terminal', () => {
    const db = multiDb();
    const queries = createAutomationV1Queries(db);
    const now = new Date().toISOString();
    const t1 = crypto.randomUUID(), t2 = crypto.randomUUID();
    queries.createMulti(
      { id: RUN_ID, projectId: 'demo', profileId: PROFILE_A, maxParallel: 2, manifestSnapshot: '{}', now },
      [{ id: t1, runId: RUN_ID, profileId: PROFILE_A, now }, { id: t2, runId: RUN_ID, profileId: PROFILE_B, now }],
    );
    queries.markTask(t1, 'completed', 0, null);
    queries.setTaskState(t2, 'running');
    expect(queries.aggregateRun(RUN_ID)).toBe('running');
    db.close();
  });

  it('requestCancel moves a queued run to cancellable', () => {
    const db = multiDb();
    const queries = createAutomationV1Queries(db);
    const now = new Date().toISOString();
    queries.createMulti(
      { id: RUN_ID, projectId: 'demo', profileId: PROFILE_A, maxParallel: 2, manifestSnapshot: '{}', now },
      [{ id: crypto.randomUUID(), runId: RUN_ID, profileId: PROFILE_A, now }, { id: crypto.randomUUID(), runId: RUN_ID, profileId: PROFILE_B, now }],
    );
    const run = queries.requestCancel(RUN_ID);
    expect(run.cancel_requested).toBe(1);
    db.close();
  });
});

describe('automation v1 multi-profile fix verification (review)', () => {
  const PROFILE_A = '11111111-1111-4111-8111-111111111111';
  const PROFILE_B = '22222222-2222-4222-8222-222222222222';
  const RUN_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  function fixDb() {
    const db = new Database(':memory:');
    createTables(db);
    for (const pid of [PROFILE_A, PROFILE_B]) {
      db.prepare("INSERT INTO profiles (id, number, name, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory, extensions, tags, notes, status) VALUES (?, 1, 'p', 'seed', 'linux', 'ua', '1280x800', 2, 4, '[]', '[]', '', 'stopped')").run(pid);
    }
    return db;
  }

  it('claim helpers return real task rows (UPDATE...RETURNING via .get)', () => {
    const db = fixDb();
    const queries = createAutomationV1Queries(db);
    const now = new Date().toISOString();
    const t1 = crypto.randomUUID();
    queries.createMulti(
      { id: RUN_ID, projectId: 'demo', profileId: PROFILE_A, maxParallel: 2, manifestSnapshot: '{}', now },
      [{ id: t1, runId: RUN_ID, profileId: PROFILE_A, now }],
    );
    // Regression: .run() returned { changes, lastInsertRowid } with no id.
    const claimed = queries.claimQueuedTask(RUN_ID, PROFILE_A);
    expect(claimed && claimed.id).toBe(t1);
    expect(claimed.profile_id).toBe(PROFILE_A);
    const ready = queries.claimWaitingLeaseById(t1);
    expect(ready && ready.id).toBe(t1);
    // Second claim on the same task loses the race → null, not a phantom row.
    expect(queries.claimWaitingLeaseById(t1)).toBeNull();
    db.close();
  });

  it('runtime taskDto buckets internal states to the public subset', async () => {
    const { taskDto, safeRunDto } = require('../../src/api/automation-runtime');
    const base = { id: TASK_ID, profile_id: PROFILE_ID, exit_code: null, created_at: 't', started_at: null, completed_at: null, error_code: null };
    expect(taskDto({ ...base, status: 'waiting_lease' }).status).toBe('queued');
    expect(taskDto({ ...base, status: 'starting_browser' }).status).toBe('queued');
    expect(taskDto({ ...base, status: 'cancelling' }).status).toBe('running');
    expect(taskDto({ ...base, status: 'running' }).status).toBe('running');
    expect(taskDto({ ...base, status: 'bogus' })).toBeNull();
    // A run in transient cancelling with waiting tasks must serialize —
    // previously it produced null → control plane 503 RUNTIME_UNAVAILABLE.
    const run = { id: RUN_ID, project_id: 'demo', profile_id: PROFILE_ID, max_parallel: 2, manifest_snapshot: '{}', status: 'cancelling', created_at: 't', started_at: 't', completed_at: null, updated_at: 't', error_code: null };
    const dto = safeRunDto(run, [{ ...base, status: 'waiting_lease' }]);
    expect(dto && dto.status).toBe('cancelling');
    expect(dto.tasks).toHaveLength(1);
    expect(dto.tasks[0].status).toBe('queued');
  });

  it('server-owned caps match the agreed task bounds (10 / 2 / 2)', async () => {
    const executor = require('../../src/services/automation-v1-executor');
    expect(executor.MAX_TASKS_PER_RUN).toBe(10);
    expect(executor.DEFAULT_MAX_PARALLEL).toBe(2);
    expect(executor.GLOBAL_MAX_PARALLEL).toBe(2);
    const cp = require('../../src/control-plane/routes');
    expect(cp.MAX_TASKS_PER_RUN).toBe(10);
    expect(cp.DEFAULT_MAX_PARALLEL).toBe(2);
    expect(cp.MAX_PARALLEL_LIMIT).toBe(10);
  });

  it('_reconcileRun flips cancelling → cancelled once all tasks are terminal', () => {    const db = fixDb();
    const queries = createAutomationV1Queries(db);
    const lifecycleQueries = createBrowserLifecycleQueries(db);
    const now = new Date().toISOString();
    const t1 = crypto.randomUUID(), t2 = crypto.randomUUID();
    queries.createMulti(
      { id: RUN_ID, projectId: 'demo', profileId: PROFILE_A, maxParallel: 2, manifestSnapshot: '{}', now },
      [{ id: t1, runId: RUN_ID, profileId: PROFILE_A, now }, { id: t2, runId: RUN_ID, profileId: PROFILE_B, now }],
    );
    queries.markRun(RUN_ID, 'running');
    queries.requestCancel(RUN_ID);
    const executor = new AutomationV1Executor({
      db, queries, lifecycleQueries, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-')), python: '/bin/sh', browserLifecycle: {},
    });
    // One task still active → transient cancelling, no stall to a wrong state.
    queries.markTask(t1, 'cancelled', null, null);
    executor._reconcileRun(RUN_ID);
    expect(queries.getRun(RUN_ID).status).toBe('cancelling');
    // All terminal → cancelled (previously stuck at cancelling forever).
    queries.markTask(t2, 'cancelled', null, null);
    executor._reconcileRun(RUN_ID);
    expect(queries.getRun(RUN_ID).status).toBe('cancelled');
    db.close();
  });

  it('executeMulti loop sleeps when active < slots (no 100% CPU spin)', async () => {
    // Regression: with slots=2 and one ghost-running task, the loop re-read
    // the same rows thousands of times per second (live CPU profile: 30k
    // getRun/getTasks hits in 12s) because _awaitSlotFree returned instantly
    // on a free slot. The loop must keep a ~1s backstop beat instead.
    const db = fixDb();
    const queries = createAutomationV1Queries(db);
    const lifecycleQueries = createBrowserLifecycleQueries(db);
    const now = new Date().toISOString();
    const t1 = crypto.randomUUID(), t2 = crypto.randomUUID();
    queries.createMulti(
      { id: RUN_ID, projectId: 'demo', profileId: PROFILE_A, maxParallel: 2, manifestSnapshot: '{}', now },
      [{ id: t1, runId: RUN_ID, profileId: PROFILE_A, now }, { id: t2, runId: RUN_ID, profileId: PROFILE_B, now }],
    );
    let releaseSecond = null;
    const browserLifecycle = {
      start: (args) => (args.profileId === PROFILE_A
        ? Promise.reject(Object.assign(new Error('boom'), { code: 'BROWSER_START_FAILED' }))
        : new Promise((resolve) => { releaseSecond = () => resolve({ browser_instance_id: args.browserInstanceId }); })),
      stop: async () => ({}),
      runtime: { getCdpEndpoint: async () => 'http://127.0.0.1:1/json' },
    };
    const executor = new AutomationV1Executor({
      db, queries, lifecycleQueries,
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-spin-')),
      python: '/bin/sh', browserLifecycle,
    });
    const origGetTasks = queries.getTasks.bind(queries);
    let reads = 0;
    queries.getTasks = (...a) => { reads += 1; return origGetTasks(...a); };
    const checked = { manifest: { timeoutSeconds: 5 }, entrypoint: '/x' };
    const done = executor.executeMulti(RUN_ID, checked, 2);
    // Let task A fail fast; task B stays active (ghost-like): active(1) < slots(2).
    await new Promise((r) => setTimeout(r, 2200));
    const spinning = reads;
    // Cleanup: cancel, release the stuck start, await full termination.
    executor.cancel(RUN_ID);
    if (releaseSecond) releaseSecond();
    await Promise.race([
      done,
      new Promise((_, rej) => setTimeout(() => rej(new Error('loop did not exit')), 15000)),
    ]);
    await new Promise((r) => setTimeout(r, 300));
    expect(queries.getRun(RUN_ID).status).toBe('cancelled');
    expect(executor.running.has(RUN_ID)).toBe(false);
    // ~2 reads/iteration at 1s cadence → single digits; spinning loop did thousands.
    expect(spinning).toBeLessThan(30);
    db.close();
  });
});

