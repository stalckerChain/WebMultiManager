import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * WMM-20261009-04: unit tests for the v1-tick -> v1-executor handoff.
 *
 * Matrix:
 *  - buildSnapshot: parity with the manual path, requireEnabled=false (tick),
 *    MANIFEST_UNAVAILABLE -> PROJECT_UNAVAILABLE code.
 *  - Executor submit seam: submitRun delegates to _submitMulti via submit.
 *  - Tick submitRun: terminal mapping matrix (completed/failed/cancelled/
 *    timed_out/poll-timeout/submit-throw), run_id backfill, legacy emptiness.
 */

const { buildSnapshot } = require('../../src/automation-snapshot');
const { AutomationV1Executor } = require('../../src/services/automation-v1-executor');
const { createRuntimeScheduler } = require('../../src/scheduler/scheduler-v1-integration');
const { v4: uuidv4 } = require('uuid');
const Database = require('better-sqlite3');

const MASTER_KEY = 'wmm-20261009-04-master-key-0123456789abcdef';
const USER_ID = 'a'.repeat(32);

// --- Catalogue fixture -----------------------------------------------------
let catalogueRoot;
const PROJECT_ID = 'proj-test';

function writeManifest(overrides = {}) {
  const projectDir = path.join(catalogueRoot, 'projects', PROJECT_ID);
  fs.mkdirSync(projectDir, { recursive: true });
  const manifest = {
    projectId: PROJECT_ID,
    displayName: 'Test Project',
    version: '1.0.0',
    manifestFormat: 'webmm-automation-project',
    manifestVersion: 1,
    entrypoint: 'main.py',
    timeoutSeconds: 1,
    ...overrides,
  };
  fs.writeFileSync(path.join(projectDir, 'project.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(projectDir, 'main.py'), 'print("ok")\n');
  return manifest;
}

function removeManifest() {
  fs.rmSync(path.join(catalogueRoot, 'projects', PROJECT_ID), { recursive: true, force: true });
}

beforeAll(() => {
  catalogueRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-04-snap-'));
  writeManifest();
});

afterAll(() => {
  try { fs.rmSync(catalogueRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('automation-snapshot buildSnapshot (WMM-20261009-04)', () => {
  it('builds a snapshot with hash pins for a valid project', () => {
    const snapshot = buildSnapshot(PROJECT_ID, { catalogueRoot, requireEnabled: false });
    expect(snapshot.projectId).toBe(PROJECT_ID);
    expect(snapshot.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(snapshot.entrypointSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(snapshot.manifest.entrypoint).toBe('main.py');
    expect(snapshot.manifest.timeoutSeconds).toBe(1);
  });

  it('requireEnabled=false (tick) does not consult the policy file', () => {
    // No policy file exists at the resolved path; a policy-gated call would
    // throw PROJECT_NOT_ENABLED. The tick variant must not.
    expect(() => buildSnapshot(PROJECT_ID, { catalogueRoot, requireEnabled: false })).not.toThrow();
  });

  it('invalid manifest -> PROJECT_UNAVAILABLE', () => {
    const manifestPath = path.join(catalogueRoot, 'projects', PROJECT_ID, 'project.json');
    const good = fs.readFileSync(manifestPath);
    fs.writeFileSync(manifestPath, '{ broken json');
    try {
      let caught = null;
      try { buildSnapshot(PROJECT_ID, { catalogueRoot, requireEnabled: false }); } catch (e) { caught = e; }
      expect(caught).toBeTruthy();
      expect(caught.code).toBe('PROJECT_UNAVAILABLE');
    } finally {
      fs.writeFileSync(manifestPath, good);
    }
  });

  it('unknown project -> PROJECT_NOT_FOUND', () => {
    let caught = null;
    try { buildSnapshot('no-such-project', { catalogueRoot, requireEnabled: false }); } catch (e) { caught = e; }
    expect(caught).toBeTruthy();
    expect(caught.code).toBe('PROJECT_NOT_FOUND');
  });
});

describe('AutomationV1Executor submit seam (WMM-20261009-04 §4.1)', () => {
  function makeExecutor() {
    const db = new Database(':memory:');
    const { createTables } = require('../../src/db/schema');
    createTables(db);
    db.prepare("INSERT INTO profiles (id, number, name, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory, extensions, tags, notes, status) VALUES ('11111111-1111-4111-8111-111111111111', 1, 'p', 'seed', 'windows', 'ua', '1280x800', 2, 4, '[]', '[]', '', 'stopped')").run();
    return {
      db,
      executor: new AutomationV1Executor({
        db,
        automationRoot: catalogueRoot,
        dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-04-run-')),
        python: '/bin/sh',
        browserLifecycle: {
          start: async (args) => ({ browser_instance_id: args.browserInstanceId }),
          runtime: { getCdpEndpoint: async () => 'http://127.0.0.1:19999' },
          stop: async () => ({}),
        },
        spawn: () => {
          const { EventEmitter } = require('events');
          const child = new EventEmitter();
          child.pid = 99999;
          child.exitCode = null;
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          queueMicrotask(() => { child.exitCode = 0; child.emit('close', 0); });
          return child;
        },
      }),
    };
  }

  async function waitForExecutorIdle(executor, runId) {
    // The fire-and-forget executeMulti keeps a `running` Map entry until it
    // finalizes the run AND drains its dispatch loop. Its post-close
    // getRun/getTasks throw "database connection is not open", so the
    // in-memory DB must stay open until the entry is fully released.
    for (let i = 0; i < 200; i++) {
      const run = executor.queries.getRun(runId);
      const terminal = run && ['completed', 'partial', 'failed', 'cancelled', 'timed_out'].includes(run.status);
      if (terminal && !executor.running.has(runId)) return run;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`run ${runId} executor never went idle`);
  }

  it('submitRun is a public delegate: same submit entry as the gateway op', async () => {
    const { db, executor } = makeExecutor();
    const snapshot = buildSnapshot(PROJECT_ID, { catalogueRoot, requireEnabled: false });
    const run = executor.submitRun({ snapshot, profileIds: ['11111111-1111-4111-8111-111111111111'], maxParallel: 1 });
    expect(run).toBeTruthy();
    expect(run.project_id).toBe(PROJECT_ID);
    const tasks = executor.queries.getTasks(run.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].profile_id).toBe('11111111-1111-4111-8111-111111111111');
    // Teardown: the fire-and-forget executeMulti must fully release its
    // running entry BEFORE the in-memory DB closes, otherwise its post-close
    // getRun/getTasks throws "database connection is not open" (Vitest
    // unhandled rejection / possible false positive).
    const terminal = await waitForExecutorIdle(executor, run.id);
    expect(terminal.status).toBe('completed');
    db.close();
  });

  it('submitRun rejects an invalid snapshot (defense-in-depth via validateManifestSnapshot)', () => {
    const { db, executor } = makeExecutor();
    const snapshot = buildSnapshot(PROJECT_ID, { catalogueRoot, requireEnabled: false });
    const tampered = { ...snapshot, manifestSha256: 'a'.repeat(64) };
    let caught = null;
    try { executor.submitRun({ snapshot: tampered, profileIds: ['11111111-1111-4111-8111-111111111111'], maxParallel: 1 }); } catch (e) { caught = e; }
    expect(caught).toBeTruthy();
    expect(caught.code).toBe('MANIFEST_MISMATCH');
    expect(db.prepare('SELECT COUNT(*) AS c FROM automation_runs_v1').get().c).toBe(0);
    db.close();
  });
});

// --- Tick submitRun matrix ------------------------------------------------
// The tick resolves getDatabase() at tick time through its own require of
// ../db, so the production initDatabase path is exercised here (a property
// patch on the module would not be visible to the reference destructured at
// module load).
let tmpDataDir;
let db;
beforeAll(() => {
  tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-04-handoff-'));
  process.env.MULTIMANAGER_DATA_DIR = tmpDataDir;
  db = require('../../src/db').initDatabase();
});
afterAll(() => {
  try { require('../../src/db').closeDatabase(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  delete process.env.MULTIMANAGER_DATA_DIR;
});

function insertOccurrence(overrides = {}) {
  const scheduleId = uuidv4();
  const occId = uuidv4();
  const profileId = '11111111-1111-4111-8111-111111111111';
  // WMM-20261014-03: the tick now classifies pending occurrences older
  // than MISSED_GRACE_MS (60s) before the offer stage. This suite tests
  // the submit/terminal path — seed occurrences well INSIDE the grace
  // window (10s old) so classification never touches them.
  const now = new Date(Date.now() - 10_000).toISOString();
  db.prepare(`
    INSERT INTO automation_schedules_v1
      (id, user_id, project_name, profile_id, template_run_id, cron_expr, time_of_day, days_of_week, timezone, is_active, next_fire_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'UTC', 0, NULL, ?, ?)
  `).run(scheduleId, USER_ID, PROJECT_ID, profileId, uuidv4(), '09:00', '[]', now, now);
  db.prepare(`
    INSERT INTO automation_schedule_occurrences_v1
      (id, schedule_id, user_id, project_name, profile_id, template_run_id, run_id, task_ids_json, scheduled_for, planned_start_at, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'pending', ?, ?)
  `).run(occId, scheduleId, USER_ID, PROJECT_ID, profileId, uuidv4(), JSON.stringify([profileId]), now, now, now, now);
  // profiles table row for FK-free integrity of the occurrence profile.
  db.prepare("INSERT OR IGNORE INTO profiles (id, number, name, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory, extensions, tags, notes, status) VALUES (?, 1, 'p', 'seed', 'windows', 'ua', '1280x800', 2, 4, '[]', '[]', '', 'stopped')").run(profileId);
  return { scheduleId, occId, profileId };
}

function arbiterFetch() {
  const calls = { offer: 0, poll: 0, release: 0, heartbeat: 0 };
  return {
    fetch: async (url, opts = {}) => {
      const p = String(url).replace(/^https?:\/\/[^/]+/, '');
      if (p.includes('/heartbeat')) { calls.heartbeat += 1; return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
      if (p.includes('/offer')) { calls.offer += 1; return { ok: true, status: 201, json: async () => ({ offerId: uuidv4(), status: 'offered' }) }; }
      if (p.includes('/poll')) { calls.poll += 1; return { ok: true, status: 200, json: async () => ({ grantId: uuidv4(), holdUntil: new Date(Date.now() + 60_000).toISOString() }) }; }
      if (p.includes('/release')) { calls.release += 1; return { ok: true, status: 200, json: async () => ({ released: true }) }; }
      return { ok: false, status: 404, text: async () => 'not found', json: async () => ({}) };
    },
    calls,
  };
}

function tickWithExecutor(executor, overrides = {}) {
  const savedFetch = globalThis.fetch;
  const arb = arbiterFetch();
  globalThis.fetch = arb.fetch;
  const scheduler = createRuntimeScheduler({
    controlPlaneBaseUrl: 'http://cp:3101',
    runtimeAuthKey: MASTER_KEY,
    runtimeToken: MASTER_KEY,
    runtimeId: 'rt-test',
    userId: USER_ID,
    executor,
    catalogueRoot,
    pollIntervalMs: 5,
    ...overrides,
  });
  return { tick: scheduler.tick, calls: arb.calls, restore: () => { globalThis.fetch = savedFetch; } };
}

describe('tick submitRun terminal mapping (WMM-20261009-04 §4.2)', () => {
  beforeEach(() => {
    db.exec('DELETE FROM automation_schedule_occurrences_v1');
    db.exec('DELETE FROM automation_schedules_v1');
  });

  function runStatusExecutor(status, errorCode = null) {
    const runId = uuidv4();
    return {
      submitRun: vi.fn(() => ({ id: runId })),
      queries: { getRun: vi.fn(() => ({ id: runId, status, error_code: errorCode })) },
      runId,
    };
  }

  it('completed -> occurrence completed with run_id backfilled', async () => {
    const { occId } = insertOccurrence();
    const executor = runStatusExecutor('completed');
    const { tick, restore } = tickWithExecutor(executor);
    await tick();
    restore();
    const row = db.prepare('SELECT status, run_id FROM automation_schedule_occurrences_v1 WHERE id = ?').get(occId);
    expect(row.status).toBe('completed');
    expect(row.run_id).toBe(executor.runId);
  });

  it('failed -> occurrence failed with run error code (fallback EXECUTION_FAILED)', async () => {
    const { occId } = insertOccurrence();
    const executor = runStatusExecutor('failed', 'PROCESS_FAILED');
    const { tick, restore } = tickWithExecutor(executor);
    await tick();
    restore();
    const row = db.prepare('SELECT status, run_id, error_code FROM automation_schedule_occurrences_v1 WHERE id = ?').get(occId);
    expect(row.status).toBe('failed');
    expect(row.error_code).toBe('PROCESS_FAILED');
    expect(row.run_id).toBe(executor.runId);
  });

  it('cancelled -> occurrence failed RUN_CANCELLED', async () => {
    const { occId } = insertOccurrence();
    const executor = runStatusExecutor('cancelled');
    const { tick, restore } = tickWithExecutor(executor);
    await tick();
    restore();
    const row = db.prepare('SELECT status, error_code FROM automation_schedule_occurrences_v1 WHERE id = ?').get(occId);
    expect(row.status).toBe('failed');
    expect(row.error_code).toBe('RUN_CANCELLED');
  });

  it('timed_out -> occurrence failed with run code TIMED_OUT', async () => {
    const { occId } = insertOccurrence();
    const executor = runStatusExecutor('timed_out', 'TIMED_OUT');
    const { tick, restore } = tickWithExecutor(executor);
    await tick();
    restore();
    const row = db.prepare('SELECT status, error_code FROM automation_schedule_occurrences_v1 WHERE id = ?').get(occId);
    expect(row.status).toBe('failed');
    expect(row.error_code).toBe('TIMED_OUT');
  });

  it('partial -> occurrence failed PARTIAL_FAILURE', async () => {
    const { occId } = insertOccurrence();
    const executor = runStatusExecutor('partial', 'PARTIAL_FAILURE');
    const { tick, restore } = tickWithExecutor(executor);
    await tick();
    restore();
    const row = db.prepare('SELECT status, error_code FROM automation_schedule_occurrences_v1 WHERE id = ?').get(occId);
    expect(row.status).toBe('failed');
    expect(row.error_code).toBe('PARTIAL_FAILURE');
  });

  it('poll-timeout (run never terminal) -> failed EXECUTION_TIMEOUT, run untouched', async () => {
    const { occId } = insertOccurrence();
    const runId = uuidv4();
    const executor = {
      submitRun: vi.fn(() => ({ id: runId })),
      queries: { getRun: vi.fn(() => ({ id: runId, status: 'running' })) },
    };
    // terminalMarginMs: 0 -> poll window = manifest timeoutSeconds (1s in fixture).
    const { tick, restore } = tickWithExecutor(executor, { terminalMarginMs: 0 });
    await tick();
    restore();
    const row = db.prepare('SELECT status, error_code, run_id FROM automation_schedule_occurrences_v1 WHERE id = ?').get(occId);
    expect(row.status).toBe('failed');
    expect(row.error_code).toBe('EXECUTION_TIMEOUT');
    expect(row.run_id).toBe(runId);
    // The run itself is never killed by the tick (executor lifecycle).
    expect(executor.queries.getRun).toHaveBeenCalled();
  });

  it('MANIFEST_UNAVAILABLE (project gone) -> failed, grant released, tick alive', async () => {
    const { occId } = insertOccurrence();
    // Break the manifest (invalid checkout -> scan yields no valid record,
    // but the project dir still exists) so buildSnapshot raises
    // PROJECT_UNAVAILABLE, matching the tick MANIFEST_* -> failed contract.
    fs.writeFileSync(path.join(catalogueRoot, 'projects', PROJECT_ID, 'project.json'), '{ broken json');
    try {
      const executor = { submitRun: vi.fn(), queries: { getRun: vi.fn() } };
      const { tick, restore } = tickWithExecutor(executor);
      await tick();
      restore();
      const row = db.prepare('SELECT status, error_code FROM automation_schedule_occurrences_v1 WHERE id = ?').get(occId);
      expect(row.status).toBe('failed');
      expect(row.error_code).toBe('PROJECT_UNAVAILABLE');
      expect(executor.submitRun).not.toHaveBeenCalled();
    } finally {
      writeManifest();
    }
  });

  it('no catalogue env/root (WMM-20261009-04 docker-proof bug) -> failed PROJECT_NOT_FOUND, grant released', async () => {
    const { occId } = insertOccurrence();
    // Reproduce the live docker failure: the runtime container has no
    // WEBMM_CATALOGUE_ROOT env, so the tick resolves its catalogueRoot to
    // undefined and buildSnapshot falls back to <cwd>/automation (/app/
    // automation, absent) -> scan empty -> PROJECT_NOT_FOUND. The occurrence
    // must degrade to failed, not hang, and the grant must be released.
    const executor = { submitRun: vi.fn(), queries: { getRun: vi.fn() } };
    const { tick, restore } = tickWithExecutor(executor, { catalogueRoot: undefined });
    await tick();
    restore();
    const row = db.prepare('SELECT status, error_code FROM automation_schedule_occurrences_v1 WHERE id = ?').get(occId);
    expect(row.status).toBe('failed');
    expect(row.error_code).toBe('PROJECT_NOT_FOUND');
    expect(executor.submitRun).not.toHaveBeenCalled();
  });

  it('legacy runs/run_tasks tables stay empty after dispatch', async () => {
    insertOccurrence();
    const executor = runStatusExecutor('completed');
    const { tick, restore } = tickWithExecutor(executor);
    await tick();
    restore();
    // Legacy tables exist in the schema (kept untouched by this task).
    const legacyRuns = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runs'").get();
    if (legacyRuns) {
      expect(db.prepare('SELECT COUNT(*) AS c FROM runs').get().c).toBe(0);
    }
    const legacyTasks = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='run_tasks'").get();
    if (legacyTasks) {
      expect(db.prepare('SELECT COUNT(*) AS c FROM run_tasks').get().c).toBe(0);
    }
    // The v1 executor tables are the only run storage the tick uses.
    expect(db.prepare('SELECT COUNT(*) AS c FROM automation_runs_v1').get().c).toBe(0);
  });
});

// --- Tick pre-offer catalogue gate (WMM-20261010-02 §4.3) ------------------
// Fail-fast BEFORE acquireGrant: a broken occurrence must not consume slots,
// per-user limits or the hold window. 0 calls to arbiter offer/poll and 0 to
// the executor; grant_id stays empty; heartbeat cadence stays alive.
describe('tick pre-offer catalogue gate (WMM-20261010-02 §4.3)', () => {
  beforeEach(() => {
    db.exec('DELETE FROM automation_schedule_occurrences_v1');
    db.exec('DELETE FROM automation_schedules_v1');
  });

  function gateExecutor() {
    return {
      submitRun: vi.fn(),
      queries: { getRun: vi.fn() },
    };
  }

  function runStatusExecutor(status, errorCode = null) {
    const runId = uuidv4();
    return {
      submitRun: vi.fn(() => ({ id: runId })),
      queries: { getRun: vi.fn(() => ({ id: runId, status, error_code: errorCode })) },
      runId,
    };
  }

  it('unknown project_name -> occurrence failed PROJECT_NOT_FOUND, zero offer/poll, executor untouched', async () => {
    const { occId } = insertOccurrence();
    // Remove the fixture project dir: scan yields no record at all.
    removeManifest();
    try {
      const executor = gateExecutor();
      const { tick, calls, restore } = tickWithExecutor(executor);
      await tick();
      restore();
      const row = db.prepare('SELECT status, error_code, grant_id, run_id FROM automation_schedule_occurrences_v1 WHERE id = ?').get(occId);
      expect(row.status).toBe('failed');
      expect(row.error_code).toBe('PROJECT_NOT_FOUND');
      expect(row.grant_id).toBeNull();
      expect(row.run_id).toBeNull();
      expect(calls.offer).toBe(0);
      expect(calls.poll).toBe(0);
      expect(calls.release).toBe(0);
      expect(calls.heartbeat).toBe(1);
      expect(executor.submitRun).not.toHaveBeenCalled();
    } finally {
      writeManifest();
    }
  });

  it('invalid-checkout project_name -> occurrence failed PROJECT_UNAVAILABLE, zero offer/poll, executor untouched', async () => {
    const { occId } = insertOccurrence();
    // Break the manifest: dir exists (scan finds a record) but !valid.
    fs.writeFileSync(path.join(catalogueRoot, 'projects', PROJECT_ID, 'project.json'), '{ broken json');
    try {
      const executor = gateExecutor();
      const { tick, calls, restore } = tickWithExecutor(executor);
      await tick();
      restore();
      const row = db.prepare('SELECT status, error_code, grant_id, run_id FROM automation_schedule_occurrences_v1 WHERE id = ?').get(occId);
      expect(row.status).toBe('failed');
      expect(row.error_code).toBe('PROJECT_UNAVAILABLE');
      expect(row.grant_id).toBeNull();
      expect(row.run_id).toBeNull();
      expect(calls.offer).toBe(0);
      expect(calls.poll).toBe(0);
      expect(calls.release).toBe(0);
      expect(calls.heartbeat).toBe(1);
      expect(executor.submitRun).not.toHaveBeenCalled();
    } finally {
      writeManifest();
    }
  });

  it('valid project passes the gate and reaches the executor (no regression)', async () => {
    const { occId } = insertOccurrence();
    const executor = runStatusExecutor('completed');
    const { tick, calls, restore } = tickWithExecutor(executor);
    await tick();
    restore();
    const row = db.prepare('SELECT status, run_id FROM automation_schedule_occurrences_v1 WHERE id = ?').get(occId);
    expect(row.status).toBe('completed');
    expect(row.run_id).toBe(executor.runId);
    expect(executor.submitRun).toHaveBeenCalledTimes(1);
    expect(calls.offer).toBe(1);
    expect(calls.release).toBe(1);
    expect(calls.heartbeat).toBe(1);
  });
});

// --- Tick offer-gate mapping (WMM-20261010-03 §4.3) -------------------------
// The CP offer-gate rejects offers of disabled/unknown/invalid projects BEFORE
// upsert (no grant ever exists). The tick must map the rejection to occurrence
// failed with the SAME code, call no poll/release, and stay alive (heartbeat).
describe('tick offer-gate rejection mapping (WMM-20261010-03 §4.3)', () => {
  beforeEach(() => {
    db.exec('DELETE FROM automation_schedule_occurrences_v1');
    db.exec('DELETE FROM automation_schedules_v1');
  });

  function gateExecutor() {
    return {
      submitRun: vi.fn(),
      queries: { getRun: vi.fn() },
    };
  }

  // CP answers the offer with a policy-gate rejection. envelope='nested'
  // exercises { error: { code } }, 'flat' exercises { code }.
  function offerRejectionFetch(code, envelope = 'nested') {
    const calls = { offer: 0, poll: 0, release: 0, heartbeat: 0 };
    const body = envelope === 'nested'
      ? JSON.stringify({ error: { code } })
      : JSON.stringify({ code });
    return {
      fetch: async (url, opts = {}) => {
        const p = String(url).replace(/^https?:\/\/[^/]+/, '');
        if (p.includes('/heartbeat')) { calls.heartbeat += 1; return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
        if (p.includes('/offer')) {
          calls.offer += 1;
          return { ok: false, status: code === 'PROJECT_NOT_FOUND' ? 404 : 409, text: async () => body, json: async () => ({}) };
        }
        if (p.includes('/poll')) { calls.poll += 1; return { ok: true, status: 200, json: async () => ({ grantId: uuidv4(), holdUntil: new Date(Date.now() + 60_000).toISOString() }) }; }
        if (p.includes('/release')) { calls.release += 1; return { ok: true, status: 200, json: async () => ({ released: true }) }; }
        return { ok: false, status: 404, text: async () => 'not found', json: async () => ({}) };
      },
      calls,
    };
  }

  for (const [code, envelope] of [['PROJECT_NOT_ENABLED', 'nested'], ['PROJECT_NOT_FOUND', 'nested'], ['PROJECT_UNAVAILABLE', 'nested'], ['PROJECT_NOT_ENABLED', 'flat']]) {
    it(`offer rejected ${code} (${envelope} body) -> occurrence failed with the same code, zero poll/release`, async () => {
      const { occId } = insertOccurrence();
      const executor = gateExecutor();
      const savedFetch = globalThis.fetch;
      const arb = offerRejectionFetch(code, envelope);
      globalThis.fetch = arb.fetch;
      const scheduler = createRuntimeScheduler({
        controlPlaneBaseUrl: 'http://cp:3101',
        runtimeAuthKey: MASTER_KEY,
        runtimeToken: MASTER_KEY,
        runtimeId: 'rt-test',
        userId: USER_ID,
        executor,
        catalogueRoot,
        pollIntervalMs: 5,
      });
      try {
        await scheduler.tick();
      } finally {
        globalThis.fetch = savedFetch;
      }
      const row = db.prepare('SELECT status, error_code, grant_id, run_id FROM automation_schedule_occurrences_v1 WHERE id = ?').get(occId);
      expect(row.status).toBe('failed');
      expect(row.error_code).toBe(code);
      expect(row.grant_id).toBeNull();
      expect(row.run_id).toBeNull();
      expect(arb.calls.offer).toBe(1);
      expect(arb.calls.poll).toBe(0);
      expect(arb.calls.release).toBe(0);
      expect(arb.calls.heartbeat).toBe(1); // tick stayed alive
      expect(executor.submitRun).not.toHaveBeenCalled();
    });
  }

  it('non-gate offer failure still maps to dispatch_failure (no false positive)', async () => {
    const { occId } = insertOccurrence();
    const executor = gateExecutor();
    const savedFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const p = String(url).replace(/^https?:\/\/[^/]+/, '');
      if (p.includes('/heartbeat')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (p.includes('/offer')) return { ok: false, status: 500, text: async () => JSON.stringify({ error: { code: 'INTERNAL_ERROR' } }), json: async () => ({}) };
      return { ok: false, status: 404, text: async () => '', json: async () => ({}) };
    };
    const scheduler = createRuntimeScheduler({
      controlPlaneBaseUrl: 'http://cp:3101',
      runtimeAuthKey: MASTER_KEY,
      runtimeToken: MASTER_KEY,
      runtimeId: 'rt-test',
      userId: USER_ID,
      executor,
      catalogueRoot,
      pollIntervalMs: 5,
    });
    try {
      await scheduler.tick();
    } finally {
      globalThis.fetch = savedFetch;
    }
    const row = db.prepare('SELECT status, error_code FROM automation_schedule_occurrences_v1 WHERE id = ?').get(occId);
    expect(row.status).toBe('failed');
    expect(row.error_code).toBe('dispatch_failure');
  });

  it('offer body carries projectName from the occurrence row', async () => {
    insertOccurrence();
    const executor = gateExecutor();
    const savedFetch = globalThis.fetch;
    let offerBodySeen = null;
    globalThis.fetch = async (url, opts = {}) => {
      const p = String(url).replace(/^https?:\/\/[^/]+/, '');
      if (p.includes('/heartbeat')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (p.includes('/offer')) {
        offerBodySeen = JSON.parse(opts.body);
        return { ok: true, status: 201, json: async () => ({ offerId: uuidv4(), status: 'offered' }) };
      }
      if (p.includes('/poll')) return { ok: true, status: 200, json: async () => ({ grantId: uuidv4(), holdUntil: new Date(Date.now() + 60_000).toISOString() }) };
      if (p.includes('/release')) return { ok: true, status: 200, json: async () => ({ released: true }) };
      return { ok: false, status: 404, text: async () => '', json: async () => ({}) };
    };
    const scheduler = createRuntimeScheduler({
      controlPlaneBaseUrl: 'http://cp:3101',
      runtimeAuthKey: MASTER_KEY,
      runtimeToken: MASTER_KEY,
      runtimeId: 'rt-test',
      userId: USER_ID,
      executor,
      catalogueRoot,
      pollIntervalMs: 5,
    });
    try {
      await scheduler.tick();
    } finally {
      globalThis.fetch = savedFetch;
    }
    expect(offerBodySeen).not.toBeNull();
    expect(offerBodySeen.projectName).toBe(PROJECT_ID);
  });
});
