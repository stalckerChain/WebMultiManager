import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * WMM-20261014-03 §7 step 5: tick-path coverage for missed classification.
 *
 * The tick resolves getDatabase() through its own require of ../db, so the
 * production initDatabase path is exercised here. Deterministic fixture:
 * one inactive schedule + pending occurrences seeded directly at chosen
 * planned_start_at ages; the tick classifies them BEFORE the offer stage.
 *
 * Matrix:
 *  - skip policy: 3h idle, daily schedule → N skipped, 0 offered, second
 *    tick is a no-op (idempotent).
 *  - run_once policy: exactly 1 oldest stays pending → offered; rest skipped.
 *  - fresh occurrence (within grace) is never classified.
 *  - kept occurrence goes through the ordinary offer path (grant→run).
 */

const { createRuntimeScheduler } = require('../../src/scheduler/scheduler-v1-integration');
const { v4: uuidv4 } = require('uuid');

const MASTER_KEY = 'wmm-20261014-03-master-key-0123456789abcdef';
const USER_ID = 'a'.repeat(32);
const PROJECT_ID = 'proj-missed';

let catalogueRoot;
let tmpDataDir;
let db;

function writeManifest() {
  const projectDir = path.join(catalogueRoot, 'projects', PROJECT_ID);
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'project.json'), JSON.stringify({
    projectId: PROJECT_ID, displayName: 'Missed Test', version: '1.0.0',
    manifestFormat: 'webmm-automation-project', manifestVersion: 1,
    entrypoint: 'main.py', timeoutSeconds: 1,
  }));
  fs.writeFileSync(path.join(projectDir, 'main.py'), 'print("ok")\n');
}

beforeAll(() => {
  catalogueRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-03-cat-'));
  writeManifest();
});

afterAll(() => {
  try { fs.rmSync(catalogueRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

function initDb() {
  tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-03-tick-'));
  process.env.MULTIMANAGER_DATA_DIR = tmpDataDir;
  db = require('../../src/db').initDatabase();
}

function closeDb() {
  try { require('../../src/db').closeDatabase(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  delete process.env.MULTIMANAGER_DATA_DIR;
}

/**
 * Seed one schedule (inactive, so the tick never regenerates it) plus
 * `ages` pending occurrences whose planned_start_at is ageSeconds old.
 * Returns the occurrence ids in planned order (oldest first).
 */
function seedSchedule(policy, ages) {
  const scheduleId = uuidv4();
  const profileId = '11111111-1111-4111-8111-111111111111';
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO automation_schedules_v1
      (id, user_id, project_name, profile_id, template_run_id, cron_expr, time_of_day, days_of_week, timezone, is_active, missed_policy, next_fire_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, NULL, '09:00', '[1]', 'UTC', 0, ?, NULL, ?, ?)
  `).run(scheduleId, USER_ID, PROJECT_ID, profileId, uuidv4(), policy, now, now);
  db.prepare("INSERT OR IGNORE INTO profiles (id, number, name, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory, extensions, tags, notes, status) VALUES (?, 1, 'p', 'seed', 'windows', 'ua', '1280x800', 2, 4, '[]', '[]', '', 'stopped')").run(profileId);
  const ids = [];
  for (const ageSeconds of ages) {
    const planned = new Date(Date.now() - ageSeconds * 1000).toISOString();
    const occId = uuidv4();
    db.prepare(`
      INSERT INTO automation_schedule_occurrences_v1
        (id, schedule_id, user_id, project_name, profile_id, template_run_id, run_id, task_ids_json, scheduled_for, planned_start_at, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'pending', ?, ?)
    `).run(occId, scheduleId, USER_ID, PROJECT_ID, profileId, uuidv4(), JSON.stringify([profileId]), planned, planned, now, now);
    ids.push({ occId, planned });
  }
  return { scheduleId, profileId, ids };
}

function arbiterFetch() {
  const calls = { offer: 0, poll: 0, release: 0, heartbeat: 0 };
  return {
    fetch: async (url) => {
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

function tickWith(executor) {
  const savedFetch = globalThis.fetch;
  const arb = arbiterFetch();
  globalThis.fetch = arb.fetch;
  const scheduler = createRuntimeScheduler({
    controlPlaneBaseUrl: 'http://cp:3101',
    runtimeAuthKey: MASTER_KEY,
    runtimeToken: MASTER_KEY,
    runtimeId: 'rt-missed',
    userId: USER_ID,
    executor,
    catalogueRoot,
    pollIntervalMs: 5,
  });
  return { tick: scheduler.tick, calls: arb.calls, restore: () => { globalThis.fetch = savedFetch; } };
}

describe('tick missed classification (WMM-20261014-03)', () => {
  beforeAll(() => { initDb(); });
  afterAll(() => { closeDb(); });
  beforeEach(() => {
    db.exec('DELETE FROM automation_schedule_occurrences_v1');
    db.exec('DELETE FROM automation_schedules_v1');
  });

  const completedExecutor = () => {
    const runId = uuidv4();
    return {
      submitRun: vi.fn(() => ({ id: runId })),
      queries: { getRun: vi.fn(() => ({ id: runId, status: 'completed' })) },
      runId,
    };
  };

  it('skip policy: 3h-idle daily schedule → all pending skipped, none offered', async () => {
    // Daily 09:00 schedule idle for 3 hours → 3 overdue occurrences
    // (2h, 3h, 4h old — all past the 60s grace).
    const { ids } = seedSchedule('skip', [120, 180, 240]);
    const { tick, calls, restore } = tickWith(completedExecutor());
    await tick();
    restore();
    for (const { occId } of ids) {
      expect(db.prepare('SELECT status FROM automation_schedule_occurrences_v1 WHERE id = ?').get(occId).status).toBe('skipped');
    }
    // No occurrence was offered — classification happened before offer.
    expect(calls.offer).toBe(0);
    // Counters reconcile: 3 skipped, 0 pending.
    const counts = db.prepare('SELECT status, COUNT(*) AS c FROM automation_schedule_occurrences_v1 GROUP BY status').all();
    const byStatus = Object.fromEntries(counts.map((r) => [r.status, r.c]));
    expect(byStatus).toEqual({ skipped: 3 });
  });

  it('skip policy: second tick is a no-op (idempotent)', async () => {
    seedSchedule('skip', [120, 180, 240]);
    const { tick, restore } = tickWith(completedExecutor());
    await tick();
    await tick();
    restore();
    const counts = db.prepare('SELECT status, COUNT(*) AS c FROM automation_schedule_occurrences_v1 GROUP BY status').all();
    expect(Object.fromEntries(counts.map((r) => [r.status, r.c]))).toEqual({ skipped: 3 });
  });

  it('run_once policy: exactly the oldest stays pending and is offered, rest skipped', async () => {
    // Three overdue occurrences; run_once keeps only the oldest (240s old).
    const { ids } = seedSchedule('run_once', [120, 180, 240]);
    const executor = completedExecutor();
    const { tick, calls, restore } = tickWith(executor);
    await tick();
    restore();
    // Seeded youngest-first: ids[0]=120s, ids[1]=180s, ids[2]=240s.
    // The OLDEST overdue (240s) is kept → offer → grant → run → completed.
    const kept = ids[2];
    expect(db.prepare('SELECT status FROM automation_schedule_occurrences_v1 WHERE id = ?').get(kept.occId).status).toBe('completed'); // went through offer → grant → run → completed
    for (const { occId } of ids.slice(0, 2)) {
      expect(db.prepare('SELECT status FROM automation_schedule_occurrences_v1 WHERE id = ?').get(occId).status).toBe('skipped');
    }
    // Exactly one offer went out (the kept occurrence), one run completed.
    expect(calls.offer).toBe(1);
    expect(executor.submitRun).toHaveBeenCalledTimes(1);
    expect(executor.queries.getRun).toHaveBeenCalled();
  });

  it('run_once with nothing fresh: single overdue is kept and executed', async () => {
    const { ids } = seedSchedule('run_once', [90]);
    const executor = completedExecutor();
    const { tick, calls, restore } = tickWith(executor);
    await tick();
    restore();
    expect(db.prepare('SELECT status FROM automation_schedule_occurrences_v1 WHERE id = ?').get(ids[0].occId).status).toBe('completed');
    expect(calls.offer).toBe(1);
  });

  it('occurrence within grace (30s old) is never classified', async () => {
    const { ids } = seedSchedule('skip', [30]);
    const executor = completedExecutor();
    const { tick, calls, restore } = tickWith(executor);
    await tick();
    restore();
    // Still pending → offered → granted → executed via the normal path.
    expect(db.prepare('SELECT status FROM automation_schedule_occurrences_v1 WHERE id = ?').get(ids[0].occId).status).toBe('completed');
    expect(calls.offer).toBe(1);
  });

  it('mixed ages: fresh stays offered, overdue classified per policy (skip)', async () => {
    const { ids } = seedSchedule('skip', [30, 120, 240]);
    const { tick, calls, restore } = tickWith(completedExecutor());
    await tick();
    restore();
    // Fresh (30s) goes through offer; both overdue ones are skipped.
    expect(db.prepare('SELECT status FROM automation_schedule_occurrences_v1 WHERE id = ?').get(ids[0].occId).status).toBe('completed');
    expect(db.prepare('SELECT status FROM automation_schedule_occurrences_v1 WHERE id = ?').get(ids[1].occId).status).toBe('skipped');
    expect(db.prepare('SELECT status FROM automation_schedule_occurrences_v1 WHERE id = ?').get(ids[2].occId).status).toBe('skipped');
    expect(calls.offer).toBe(1);
  });

  it('skipped occurrences are visible to getByStatus (read-back for slice-3 buttons)', async () => {
    seedSchedule('skip', [120, 180]);
    const { tick, restore } = tickWith(completedExecutor());
    await tick();
    restore();
    const { createSchedulerV1Queries } = require('../../src/scheduler/scheduler-v1');
    const sq = createSchedulerV1Queries(db);
    const skipped = sq.getByStatus('skipped');
    expect(skipped.length).toBe(2);
    for (const row of skipped) expect(row.status).toBe('skipped');
  });
});
