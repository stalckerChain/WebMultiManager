import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

// WMM-20261014-01 §7.2: emission contract tests — run.finished from the
// executor terminal transition (exactly once; nothing on the early exit
// for already-terminal runs) and scheduler.tick_failed from the tick
// catch. Real DB + stub spawn, no network.
const { AutomationV1Executor } = require('../../src/services/automation-v1-executor');
const { createTables } = require('../../src/db/schema.js');
const { createAutomationV1Queries } = require('../../src/db/automation-v1.js');
const { createBrowserLifecycleQueries } = require('../../src/db/browser-instances.js');

const PROFILE_ID = '11111111-1111-4111-8111-111111111111';
const tmpDirs = [];

function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-notify-emit-'));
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

function makeExecutor(fixture, db, spawnFn, events) {
  const lifecycleQueries = createBrowserLifecycleQueries(db);
  const browser = {
    start: vi.fn(async (args) => ({ browser_instance_id: args.browserInstanceId })),
    runtime: { getCdpEndpoint: vi.fn(async () => 'http://127.0.0.1:19999') },
    stop: vi.fn(async () => ({})),
  };
  return new AutomationV1Executor({
    db,
    queries: createAutomationV1Queries(db),
    lifecycleQueries,
    automationRoot: fixture.root,
    dataDir: tmpDir(),
    python: '/bin/sh',
    browserLifecycle: browser,
    spawn: spawnFn,
    events,
  });
}

describe('run.finished emission (WMM-20261014-01)', () => {
  it('emits exactly once with the terminal payload on a completed run', async () => {
    const fixture = projectFixture();
    const db = makeDb();
    const emitted = [];
    const events = { on: () => () => {}, emit: (type, payload) => { if (type === 'run.finished') emitted.push(payload); } };
    const executor = makeExecutor(fixture, db, () => immediateChild(0), events);

    const run = executor.submit({ snapshot: fixture.snapshot, profileId: PROFILE_ID });
    await waitFor(() => ['completed', 'failed'].includes(executor.queries.getRun(run.id).status));
    // let late callbacks settle (would double-emit on a regression)
    await new Promise((r) => setTimeout(r, 200));

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      runId: run.id,
      projectId: fixture.projectId,
      status: 'completed',
      totals: { total: 1, completed: 1, failed: 0, cancelled: 0 },
    });
    expect(emitted[0].failedTasks).toEqual([]);
    db.close();
  });

  it('payload contains no secrets (ids, status, counters only)', async () => {
    const fixture = projectFixture();
    const db = makeDb();
    const emitted = [];
    const events = { on: () => () => {}, emit: (type, payload) => { if (type === 'run.finished') emitted.push(payload); } };
    const executor = makeExecutor(fixture, db, () => immediateChild(0), events);

    const run = executor.submit({ snapshot: fixture.snapshot, profileId: PROFILE_ID });
    await waitFor(() => ['completed', 'failed'].includes(executor.queries.getRun(run.id).status));
    await new Promise((r) => setTimeout(r, 200));

    const serialized = JSON.stringify(emitted[0]);
    expect(serialized).not.toContain('http://127.0.0.1:19999');
    expect(serialized).not.toContain('context.json');
    expect(serialized).not.toMatch(/\/(data|profiles|automation-v1)\//);
    db.close();
  });

  it('a failed task is reflected in totals and failedTasks with its errorCode', async () => {
    const fixture = projectFixture();
    const db = makeDb();
    const emitted = [];
    const events = { on: () => () => {}, emit: (type, payload) => { if (type === 'run.finished') emitted.push(payload); } };
    // child exits 3 -> task failed with EXECUTION_FAILED
    const executor = makeExecutor(fixture, db, () => immediateChild(3), events);

    const run = executor.submit({ snapshot: fixture.snapshot, profileId: PROFILE_ID });
    await waitFor(() => ['completed', 'failed', 'partial'].includes(executor.queries.getRun(run.id).status));
    await new Promise((r) => setTimeout(r, 200));

    expect(emitted).toHaveLength(1);
    expect(emitted[0].status).toBe('failed');
    expect(emitted[0].totals.failed).toBe(1);
    expect(emitted[0].failedTasks).toHaveLength(1);
    expect(emitted[0].failedTasks[0]).toMatchObject({
      taskId: expect.any(String),
      profileId: PROFILE_ID,
      errorCode: expect.any(String),
    });
    db.close();
  });

  it('late finalization of an already-terminal run emits nothing (idempotency gate)', async () => {
    const fixture = projectFixture();
    const db = makeDb();
    const emitted = [];
    const events = { on: () => () => {}, emit: (type, payload) => { if (type === 'run.finished') emitted.push(payload); } };
    const executor = makeExecutor(fixture, db, () => immediateChild(0), events);

    const run = executor.submit({ snapshot: fixture.snapshot, profileId: PROFILE_ID });
    await waitFor(() => ['completed', 'failed'].includes(executor.queries.getRun(run.id).status));
    await new Promise((r) => setTimeout(r, 200));
    expect(emitted).toHaveLength(1);

    // Second finalization of the same terminal run: early exit, no emit.
    executor._finalizeRun(run.id);
    executor._finalizeRun(run.id);
    expect(emitted).toHaveLength(1);
    db.close();
  });

  it('a throwing subscriber does not break finalization', async () => {
    const fixture = projectFixture();
    const db = makeDb();
    const events = { on: () => () => {}, emit: () => { throw new Error('subscriber down'); } };
    const executor = makeExecutor(fixture, db, () => immediateChild(0), events);

    const run = executor.submit({ snapshot: fixture.snapshot, profileId: PROFILE_ID });
    // Run still reaches terminal despite the throw: best-effort notify.
    await waitFor(() => {
      const current = executor.queries.getRun(run.id);
      return current && ['completed', 'failed'].includes(current.status) ? current.status : null;
    });
    expect(executor.queries.getRun(run.id).status).toBe('completed');
    // The early-exit idempotency gate still protects a repeat finalize.
    expect(() => executor._finalizeRun(run.id)).not.toThrow();
    db.close();
  });

  // WMM-20261014-01 (review A): the single-path early branches are
  // terminal too — a setup failure and a pre-cancel must notify like
  // every other finalize path (§5 п.1).
  it('single-path setup failure (bad python) emits run.finished once', async () => {
    const fixture = projectFixture();
    const db = makeDb();
    const emitted = [];
    const events = { on: () => () => {}, emit: (type, payload) => { if (type === 'run.finished') emitted.push(payload); } };
    const executor = makeExecutor(fixture, db, () => immediateChild(0), events);

    // Create the run directly, then drive the single path without a
    // pre-checked snapshot and with a broken python: _python() throws
    // inside execute() → setup-fail branch (markRun failed + return).
    const now = new Date().toISOString();
    const runId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    executor.queries.create(
      { id: runId, projectId: fixture.projectId, profileId: PROFILE_ID, maxParallel: 2, manifestSnapshot: JSON.stringify(fixture.snapshot), now },
      [{ id: taskId, runId, profileId: PROFILE_ID, now }],
    );
    executor.python = '/nonexistent/python';
    await executor.execute(runId);
    await new Promise((r) => setTimeout(r, 100));

    expect(emitted).toHaveLength(1);
    expect(emitted[0].status).toBe('failed');
    expect(emitted[0].totals.failed).toBe(1);
    db.close();
  });

  it('single-path pre-cancel emits run.finished once', async () => {
    const fixture = projectFixture();
    const db = makeDb();
    const emitted = [];
    const events = { on: () => () => {}, emit: (type, payload) => { if (type === 'run.finished') emitted.push(payload); } };
    const executor = makeExecutor(fixture, db, () => immediateChild(0), events);
    // The pre-cancel check reads getRun AFTER markRun('running'): make
    // every read after the first report cancel_requested (the first read
    // is execute()'s own entry check, which must stay false).
    const origGetRun = executor.queries.getRun.bind(executor.queries);
    let reads = 0;
    executor.queries.getRun = (id) => {
      const row = origGetRun(id);
      reads += 1;
      if (row && reads > 1) row.cancel_requested = 1;
      return row;
    };

    const run = executor.submit({ snapshot: fixture.snapshot, profileId: PROFILE_ID });
    await waitFor(() => {
      const current = origGetRun(run.id);
      return current && ['completed', 'failed', 'cancelled'].includes(current.status) ? current.status : null;
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(emitted).toHaveLength(1);
    expect(emitted[0].status).toBe('cancelled');
    db.close();
  });
});
