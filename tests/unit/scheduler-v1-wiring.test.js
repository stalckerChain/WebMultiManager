import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';
import crypto from 'crypto';
const { v4: uuidv4 } = require('uuid');

/**
 * WMM-20261009-03: runtime-side wiring tests.
 *  1. scheduler-arbiter-client: runtimeToken-opt (Bearer без мастер-ключа);
 *  2. scheduler-v1-integration: heartbeat-каденс тика (states + best-effort).
 */

const {
  createSchedulerArbiterClient,
  deriveRuntimeToken,
} = require('../../src/control-plane/scheduler-arbiter-client');
const { createRuntimeScheduler } = require('../../src/scheduler/scheduler-v1-integration');
const { SCHEDULER_V1_TABLES_SQL, createSchedulerV1Queries } = require('../../src/scheduler/scheduler-v1.js');
const { AutomationV1Executor } = require('../../src/services/automation-v1-executor');
const { createAutomationV1Queries } = require('../../src/db/automation-v1');
const { createBrowserLifecycleQueries } = require('../../src/db/browser-instances');
const { createTables } = require('../../src/db/schema');

const MASTER_KEY = 'integration-runtime-master-key-0123456789abcdef';
const USER_ID = 'a'.repeat(32);

// The integration resolves getDatabase() at tick time through its own
// require of ../db, so the production initDatabase path is exercised here
// (a property patch on the module would not be visible to the reference
// destructured at module load).
let tmpDataDir;
let db;
// WMM-20261009-04: catalogue fixture root (project 'proj-test').
let tmpCatalogueRoot;
beforeAll(() => {
  tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-v1-wiring-'));
  process.env.MULTIMANAGER_DATA_DIR = tmpDataDir;
  db = require('../../src/db').initDatabase();
  tmpCatalogueRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-v1-cat-'));
  const projectDir = path.join(tmpCatalogueRoot, 'projects', 'proj-test');
  fs.mkdirSync(projectDir, { recursive: true });
  const manifest = {
    projectId: 'proj-test',
    displayName: 'Test Project',
    version: '1.0.0',
    manifestFormat: 'webmm-automation-project',
    manifestVersion: 1,
    entrypoint: 'main.py',
    timeoutSeconds: 1,
  };
  const raw = JSON.stringify(manifest);
  const entry = 'print("ok")\n';
  fs.writeFileSync(path.join(projectDir, 'project.json'), raw);
  fs.writeFileSync(path.join(projectDir, 'main.py'), entry);
});
afterAll(() => {
  try { require('../../src/db').closeDatabase(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(tmpCatalogueRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  delete process.env.MULTIMANAGER_DATA_DIR;
});

function fakeFetchImpl(overrides = {}) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    const p = String(url).replace(/^https?:\/\/[^/]+/, '');
    calls.push({ path: p, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers });
    if (overrides[p]) return overrides[p](opts, calls);
    if (p.includes('/heartbeat')) {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (p.includes('/offer')) {
      return { ok: true, status: 201, json: async () => ({ offerId: uuidv4(), status: 'offered' }) };
    }
    if (p.includes('/poll')) {
      return { ok: true, status: 200, json: async () => ({ grantId: null, holdUntil: null }) };
    }
    return { ok: false, status: 404, text: async () => 'not found', json: async () => ({}) };
  };
  return { impl, calls };
}

describe('scheduler-arbiter-client runtimeToken (WMM-20261009-03)', () => {
  let savedFetch;
  beforeEach(() => { savedFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = savedFetch; });

  it('sends the provisioner API_TOKEN as Bearer without a master key', async () => {
    const { impl, calls } = fakeFetchImpl();
    globalThis.fetch = impl;
    const runtimeToken = deriveRuntimeToken(USER_ID, MASTER_KEY); // byte-identical to the container's API_TOKEN
    const client = createSchedulerArbiterClient({
      controlPlaneBaseUrl: 'http://cp:3101',
      runtimeAuthKey: undefined, // master key absent inside the runtime container
      runtimeToken,
      runtimeId: 'rt-test',
      userId: USER_ID,
    });
    await client.heartbeat('idle');
    const hb = calls.find((c) => c.path.includes('/heartbeat'));
    expect(hb).toBeTruthy();
    expect(hb.headers.authorization).toBe(`Bearer ${runtimeToken}`);
    expect(hb.headers['x-user-id']).toBe(USER_ID);
  });

  it('falls back to master-key derivation when runtimeToken is absent', async () => {
    const { impl, calls } = fakeFetchImpl();
    globalThis.fetch = impl;
    const client = createSchedulerArbiterClient({
      controlPlaneBaseUrl: 'http://cp:3101',
      runtimeAuthKey: MASTER_KEY,
      runtimeId: 'rt-test',
      userId: USER_ID,
    });
    await client.heartbeat('idle');
    const hb = calls.find((c) => c.path.includes('/heartbeat'));
    expect(hb.headers.authorization).toBe(`Bearer ${deriveRuntimeToken(USER_ID, MASTER_KEY)}`);
  });

  it('pollGrant treats 404 NO_GRANT as "no grant yet", not an error (WMM-20261009-03 bugfix)', async () => {
    globalThis.fetch = async () => ({ ok: false, status: 404, text: async () => '{"error":{"code":"NO_GRANT"}}', json: async () => ({}) });
    const client = createSchedulerArbiterClient({
      controlPlaneBaseUrl: 'http://cp:3101',
      runtimeToken: deriveRuntimeToken(USER_ID, MASTER_KEY),
      runtimeId: 'rt-test',
      userId: USER_ID,
    });
    // Must resolve null (waiting state), not throw.
    await expect(client.pollGrant('b'.repeat(8) + '-0000-4000-8000-000000000000')).resolves.toBeNull();
  });

  it('pollGrant still throws on real errors (500)', async () => {
    globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => 'boom', json: async () => ({}) });
    const client = createSchedulerArbiterClient({
      controlPlaneBaseUrl: 'http://cp:3101',
      runtimeToken: deriveRuntimeToken(USER_ID, MASTER_KEY),
      runtimeId: 'rt-test',
      userId: USER_ID,
    });
    await expect(client.pollGrant('b'.repeat(8) + '-0000-4000-8000-000000000000')).rejects.toThrow(/500/);
  });
});

describe('scheduler-v1-integration heartbeat cadence (WMM-20261009-03 §4.3)', () => {
  let savedFetch;
  beforeEach(() => {
    savedFetch = globalThis.fetch;
    // Fresh queue per test: each test controls its own occurrences.
    db.exec('DELETE FROM automation_schedule_occurrences_v1');
    db.exec('DELETE FROM automation_schedules_v1');
  });
  afterEach(() => { globalThis.fetch = savedFetch; });

  function insertDueOccurrence() {
    const scheduleId = uuidv4();
    // WMM-20261014-03: seed INSIDE the 60s grace window — the tick now
    // classifies older pending rows before the offer stage, and this
    // suite tests the offer/heartbeat path, not missed classification.
    const now = new Date(Date.now() - 10_000).toISOString();
    db.prepare(`
      INSERT INTO automation_schedules_v1
        (id, user_id, project_name, profile_id, template_run_id, cron_expr, time_of_day, days_of_week, timezone, is_active, next_fire_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'UTC', 0, NULL, ?, ?)
    `).run(scheduleId, USER_ID, 'proj-test', uuidv4(), uuidv4(), '09:00', '[]', now, now);
    const occ = {
      id: uuidv4(),
      scheduleId,
      userId: USER_ID,
      projectName: 'proj-test',
      profileId: uuidv4(),
      templateRunId: uuidv4(),
      runId: uuidv4(),
      taskIdsJson: JSON.stringify([uuidv4()]),
      scheduledFor: now,
    };
    db.prepare(`
      INSERT INTO automation_schedule_occurrences_v1
        (id, schedule_id, user_id, project_name, profile_id, template_run_id, run_id, task_ids_json, scheduled_for, planned_start_at, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(occ.id, occ.scheduleId, occ.userId, occ.projectName, occ.profileId, occ.templateRunId, occ.runId, occ.taskIdsJson, occ.scheduledFor, occ.scheduledFor, now, now);
    return occ;
  }

  function makeScheduler(token, overrides = {}) {
    return createRuntimeScheduler({
      controlPlaneBaseUrl: 'http://cp:3101',
      runtimeAuthKey: MASTER_KEY,
      runtimeToken: token,
      runtimeId: 'rt-test',
      userId: USER_ID,
      ...overrides,
    });
  }

  it('beats idle when the queue is empty', async () => {
    const { impl, calls } = fakeFetchImpl();
    globalThis.fetch = impl;
    const scheduler = makeScheduler(deriveRuntimeToken(USER_ID, MASTER_KEY));
    await scheduler.tick();
    const hb = calls.find((c) => c.path.includes('/heartbeat'));
    expect(hb).toBeTruthy();
    expect(hb.body.state).toBe('idle');
  });

  it('штампует scheduler_last_tick_at в конце успешного тика (WMM-20261216-01)', async () => {
    const { impl } = fakeFetchImpl();
    globalThis.fetch = impl;
    const { createSystemConfigQueries } = require('../../src/db');
    const kv = createSystemConfigQueries(db);
    const scheduler = makeScheduler(deriveRuntimeToken(USER_ID, MASTER_KEY));

    await scheduler.tick();
    const first = kv.get('scheduler_last_tick_at');
    expect(first).toBeTruthy();
    expect(Number.isFinite(Date.parse(first))).toBe(true);

    // Второй тик перезаписывает метку вперёд (не откатывает время назад) —
    // вход для tick_age_ms в metrics-queries.
    await new Promise((r) => setTimeout(r, 5));
    await scheduler.tick();
    const second = kv.get('scheduler_last_tick_at');
    expect(Date.parse(second)).toBeGreaterThanOrEqual(Date.parse(first));
  });

  it('beats waiting when due-pending occurrences are seen (no grant)', async () => {
    const { impl, calls } = fakeFetchImpl();
    globalThis.fetch = impl;
    insertDueOccurrence();
    const scheduler = makeScheduler(deriveRuntimeToken(USER_ID, MASTER_KEY), { pollTimeoutMs: 10 });
    await scheduler.tick();
    const hb = calls.find((c) => c.path.includes('/heartbeat'));
    expect(hb).toBeTruthy();
    expect(hb.body.state).toBe('waiting');
  });

  it('re-drives an offered occurrence once the arbiter grants it (WMM-20261009-03 stuck-offered fix)', async () => {
    const calls = [];
    // No grants on the first tick (offer only); grant appears from the second
    // tick onward — the occurrence stays `offered` between ticks and the tick
    // must re-offer (idempotent) and pick the active grant up.
    let grantIssued = false;
    let grantId = null;
    globalThis.fetch = async (url, opts = {}) => {
      const p = String(url).replace(/^https?:\/\/[^/]+/, '');
      calls.push({ path: p, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      if (p.includes('/heartbeat')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (p.includes('/offer')) return { ok: true, status: 201, json: async () => ({ offerId: 'b'.repeat(8) + '-0000-4000-8000-000000000000', status: 'offered' }) };
      if (p.includes('/poll')) {
        if (!grantIssued) return { ok: false, status: 404, text: async () => '{"error":{"code":"NO_GRANT"}}', json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ grantId, holdUntil: new Date(Date.now() + 60000).toISOString() }) };
      }
      if (p.includes('/release')) return { ok: true, status: 200, json: async () => ({ released: true }) };
      return { ok: false, status: 404, text: async () => 'not found', json: async () => ({}) };
    };
    insertDueOccurrence();
    // Executor returning a completed run immediately: the granted occurrence
    // lands in `executing` (grant picked up) then completes.
    const runId = uuidv4();
    const executor = {
      submitRun: vi.fn(() => ({ id: runId })),
      queries: { getRun: vi.fn(() => ({ id: runId, status: 'completed' })) },
    };
    const scheduler = makeScheduler(deriveRuntimeToken(USER_ID, MASTER_KEY), { pollTimeoutMs: 50, executor, catalogueRoot: tmpCatalogueRoot, pollIntervalMs: 10 });
    // Tick 1: offer, no grant -> occurrence becomes 'offered'.
    await scheduler.tick();
    let rows = db.prepare('SELECT status FROM automation_schedule_occurrences_v1').all();
    expect(rows.map((r) => r.status)).toEqual(['offered']);
    // Arbiter issues the grant between ticks.
    grantIssued = true;
    grantId = 'c'.repeat(8) + '-0000-4000-8000-000000000000';
    // Tick 2: the offered occurrence must be re-driven, granted, submitRun
    // called, run_id backfilled, and the occurrence completed.
    await scheduler.tick();
    rows = db.prepare('SELECT status, run_id FROM automation_schedule_occurrences_v1').all();
    expect(rows.map((r) => r.status)).toEqual(['completed']);
    expect(rows[0].run_id).toBe(runId);
    expect(executor.submitRun).toHaveBeenCalledTimes(1);
    expect(executor.submitRun).toHaveBeenCalledWith(expect.objectContaining({
      profileIds: expect.arrayContaining([expect.any(String)]),
      maxParallel: 1,
    }));
  });

  it('beats running after a submit, and heartbeat failure never breaks the tick', async () => {
    const calls = [];
    globalThis.fetch = async (url, opts = {}) => {
      const p = String(url).replace(/^https?:\/\/[^/]+/, '');
      calls.push({ path: p, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      if (p.includes('/heartbeat')) throw new Error('CP unreachable'); // best-effort path
      if (p.includes('/offer')) {
        return { ok: true, status: 201, json: async () => ({ offerId: uuidv4(), status: 'offered' }) };
      }
      if (p.includes('/poll')) {
        return { ok: true, status: 200, json: async () => ({ grantId: uuidv4(), holdUntil: new Date(Date.now() + 60_000).toISOString() }) };
      }
      if (p.includes('/release')) {
        return { ok: true, status: 200, json: async () => ({ released: true }) };
      }
      return { ok: false, status: 404, text: async () => 'not found', json: async () => ({}) };
    };
    insertDueOccurrence();
    // Executor returning a terminal run immediately: occurrence completes.
    const runId = uuidv4();
    const executor = {
      submitRun: vi.fn(() => ({ id: runId })),
      queries: { getRun: vi.fn(() => ({ id: runId, status: 'completed' })) },
    };
    const scheduler = makeScheduler(deriveRuntimeToken(USER_ID, MASTER_KEY), { executor, catalogueRoot: tmpCatalogueRoot, pollIntervalMs: 5 });
    // Tick must resolve even though heartbeat throws.
    await scheduler.tick();
    const hbAttempt = calls.find((c) => c.path.includes('/heartbeat'));
    expect(hbAttempt).toBeTruthy();
    expect(hbAttempt.body.state).toBe('running');
    // The grant was released after submit (finally block).
    const release = calls.find((c) => c.path.includes('/release'));
    expect(release).toBeTruthy();
    // Occurrence reached completed with run_id backfilled.
    const rows = db.prepare('SELECT status, run_id FROM automation_schedule_occurrences_v1').all();
    expect(rows.map((r) => r.status)).toEqual(['completed']);
    expect(rows[0].run_id).toBe(runId);
  });
});
