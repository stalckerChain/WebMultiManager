import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

const { AutomationV1Executor, validateManifestSnapshot } = require('../../src/services/automation-v1-executor');
const { BrowserLifecycleService } = require('../../src/services/browser-lifecycle');
const { CurrentProcessBrowserRuntime } = require('../../src/runtime/current-process-runtime');
const { createTables } = require('../../src/db/schema');
const { createProfileQueries } = require('../../src/db/queries');
const { createBrowserLifecycleQueries } = require('../../src/db/browser-instances');
const { createAutomationV1Queries } = require('../../src/db/automation-v1');

const PROFILE_ID = '11111111-1111-4111-8111-111111111111';
const RUN_ID = '22222222-2222-4222-8222-222222222222';
const TASK_ID = '33333333-3333-4333-8333-333333333333';
const INSTANCE_ID = '44444444-4444-4444-8444-444444444444';
const tmpDirs = [];

function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-automation-remediation-'));
  tmpDirs.push(dir);
  return dir;
}

function projectFixture() {
  const root = tmpDir();
  const projectId = 'sample-project';
  const projectDir = path.join(root, 'projects', projectId);
  fs.mkdirSync(projectDir, { recursive: true });
  const manifest = { projectId, version: '1.0.0', manifestFormat: 'webmm-automation-project', manifestVersion: 1, entrypoint: 'main.py', timeoutSeconds: 1 };
  const raw = JSON.stringify(manifest);
  fs.writeFileSync(path.join(projectDir, 'project.json'), raw);
  fs.writeFileSync(path.join(projectDir, 'main.py'), 'print("ok")\n');
  return {
    root,
    snapshot: {
      projectId,
      manifest,
      manifestSha256: crypto.createHash('sha256').update(raw).digest('hex'),
      entrypointSha256: crypto.createHash('sha256').update('print("ok")\n').digest('hex'),
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

describe('WMM v1 automation remediation', () => {
  it('rejects a snapshot when the entrypoint hash no longer matches', () => {
    const fixture = projectFixture();
    fs.writeFileSync(path.join(fixture.root, 'projects', fixture.snapshot.projectId, 'main.py'), 'print("changed")\n');
    expect(() => validateManifestSnapshot(fixture.snapshot, fixture.root)).toThrow(expect.objectContaining({ code: 'ENTRYPOINT_MISMATCH' }));
  });

  it('rejects a non-canonical UUID at the private submit boundary', () => {
    const fixture = projectFixture();
    const queries = { create: vi.fn(), getRun: vi.fn() };
    const executor = new AutomationV1Executor({ db: {}, queries, lifecycleQueries: { acquire: vi.fn() }, automationRoot: fixture.root, dataDir: tmpDir(), python: '/bin/sh', browserLifecycle: {} });
    expect(() => executor.submit({ snapshot: fixture.snapshot, profileId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' })).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }));
    expect(queries.create).not.toHaveBeenCalled();
  });

  it('redacts CDP endpoint and context path when each secret is split across output chunks', async () => {
    const dataDir = tmpDir();
    const executor = new AutomationV1Executor({ db: {}, queries: { setTaskExecution: vi.fn() }, lifecycleQueries: {}, dataDir, python: '/bin/sh' });
    const runDir = executor._runDir(RUN_ID);
    fs.mkdirSync(runDir, { recursive: true });
    const contextPath = path.join(runDir, TASK_ID, 'context.json');
    const cdpEndpoint = 'http://127.0.0.1:9222';
    executor.spawn = vi.fn(() => {
      const child = new EventEmitter();
      child.pid = 8765;
      child.exitCode = null;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from(`endpoint=${cdpEndpoint.slice(0, 14)}`));
        child.stderr.emit('data', Buffer.from(`${cdpEndpoint.slice(14)} path=${contextPath.slice(0, 11)}`));
        child.stdout.emit('data', Buffer.from(contextPath.slice(11)));
        child.exitCode = 0;
        child.emit('close', 0);
      });
      return child;
    });
    await expect(executor._spawnTask(RUN_ID, { id: TASK_ID, profile_id: PROFILE_ID, browser_instance_id: INSTANCE_ID }, { entrypoint: '/tmp/entry.py', manifest: { timeoutSeconds: 1 } }, contextPath, path.dirname(contextPath), cdpEndpoint)).resolves.toMatchObject({ status: 'completed' });
    const log = fs.readFileSync(path.join(runDir, 'run.log'), 'utf8');
    expect(log).toContain('[REDACTED]');
    expect(log).not.toContain(cdpEndpoint);
    expect(log).not.toContain(contextPath);
    const [, argv, options] = executor.spawn.mock.calls[0];
    expect(argv).not.toContain(cdpEndpoint);
    expect(Object.values(options.env)).not.toContain(cdpEndpoint);
  });

  it('returns PROFILE_BUSY when manual stop targets an automation lease', async () => {
    const db = new Database(':memory:');
    createTables(db);
    db.prepare("INSERT INTO profiles (id, number, name, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory, extensions, tags, notes, status) VALUES (?, 1, 'p', 'seed', 'windows', 'ua', '1280x800', 2, 4, '[]', '[]', '', 'running')").run(PROFILE_ID);
    const lifecycleQueries = createBrowserLifecycleQueries(db);
    lifecycleQueries.acquire(PROFILE_ID, { ownerType: 'automation', ownerId: 'automation:run:task', browserInstanceId: INSTANCE_ID });
    const service = new BrowserLifecycleService({ runtime: new CurrentProcessBrowserRuntime(), db, profileQueries: createProfileQueries(db), logQueries: { add: vi.fn() }, broadcaster: vi.fn(), serviceLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
    await expect(service.stop({ profileId: PROFILE_ID })).rejects.toMatchObject({ code: 'PROFILE_BUSY' });
    db.close();
  });

  it('does not create a run or task when synchronous reservation is busy', () => {
    const fixture = projectFixture();
    const queries = { create: vi.fn(), getRun: vi.fn() };
    const busy = Object.assign(new Error('busy'), { code: 'PROFILE_BUSY' });
    const executor = new AutomationV1Executor({ db: {}, queries, lifecycleQueries: { acquire: vi.fn(() => { throw busy; }) }, automationRoot: fixture.root, dataDir: tmpDir(), python: '/bin/sh', browserLifecycle: {} });
    expect(() => executor.submit({ snapshot: fixture.snapshot, profileId: PROFILE_ID })).toThrow(expect.objectContaining({ code: 'PROFILE_BUSY' }));
    expect(queries.create).not.toHaveBeenCalled();
  });

  it('rolls back a reserved instance when creating run.log fails', () => {
    const fixture = projectFixture();
    const db = new Database(':memory:');
    createTables(db);
    db.prepare("INSERT INTO profiles (id, number, name, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory, extensions, tags, notes, status) VALUES (?, 1, 'p', 'seed', 'windows', 'ua', '1280x800', 2, 4, '[]', '[]', '', 'stopped')").run(PROFILE_ID);
    const lifecycleQueries = createBrowserLifecycleQueries(db);
    const originalWriteFileSync = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, ...args) => {
      if (path.basename(file) === 'run.log') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return originalWriteFileSync(file, ...args);
    });
    const executor = new AutomationV1Executor({
      db,
      queries: createAutomationV1Queries(db),
      lifecycleQueries,
      automationRoot: fixture.root,
      dataDir: tmpDir(),
      python: '/bin/sh',
      browserLifecycle: {},
    });
    expect(() => executor.submit({ snapshot: fixture.snapshot, profileId: PROFILE_ID })).toThrow('disk full');
    expect(lifecycleQueries.getLease(PROFILE_ID)).toBeNull();
    expect(db.prepare('SELECT count(*) AS count FROM browser_instances').get().count).toBe(0);
    expect(db.prepare('SELECT count(*) AS count FROM automation_runs_v1').get().count).toBe(0);
    expect(db.prepare('SELECT count(*) AS count FROM automation_run_tasks_v1').get().count).toBe(0);
    db.close();
  });

  it('recovery kills only the recorded process group, removes context, owner-stops browser, and marks interrupted', async () => {
    const dataDir = tmpDir();
    const contextPath = path.join(dataDir, 'automation-v1', 'runs', RUN_ID, TASK_ID, 'context.json');
    fs.mkdirSync(path.dirname(contextPath), { recursive: true });
    fs.writeFileSync(contextPath, '{}');
    const task = { id: TASK_ID, profile_id: PROFILE_ID, child_pgid: 7654 };
    const queries = { listRecoverable: vi.fn(() => [{ id: RUN_ID }]), getTasks: vi.fn(() => [task]), markTask: vi.fn(), markRun: vi.fn() };
    const browser = { stop: vi.fn(async () => ({})) };
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const executor = new AutomationV1Executor({ db: {}, queries, lifecycleQueries: {}, browserLifecycle: browser, dataDir });
    await executor.reconcile();
    expect(kill).toHaveBeenCalledWith(-7654, 'SIGKILL');
    expect(fs.existsSync(contextPath)).toBe(false);
    expect(browser.stop).toHaveBeenCalledWith({ profileId: PROFILE_ID, expectedOwnerType: 'automation', expectedOwnerId: `automation:${RUN_ID}:${TASK_ID}` });
    expect(queries.markTask).toHaveBeenCalledWith(TASK_ID, 'failed', null, 'INTERRUPTED_BY_RESTART');
    expect(queries.markRun).toHaveBeenCalledWith(RUN_ID, 'failed', 'INTERRUPTED_BY_RESTART');
  });
});
