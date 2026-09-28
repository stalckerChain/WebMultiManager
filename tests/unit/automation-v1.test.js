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
const { createTables } = require('../../src/db/schema');
const { createAutomationV1Queries } = require('../../src/db/automation-v1');
const { createBrowserLifecycleQueries } = require('../../src/db/browser-instances');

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
