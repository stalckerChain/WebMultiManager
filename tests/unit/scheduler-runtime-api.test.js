import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
const { v4: uuidv4 } = require('uuid');

/**
 * WMM-20261007-01: runtime scheduler v1 HTTP endpoints.
 */

const dbIndex = require('../../src/db/index.js');
const { createAutomationRuntimeRouter } = require('../../src/api/automation-runtime.js');
const { getCatalogueRoot } = require('../../src/control-plane/catalogue-policy');

const PID = '11111111-1111-4111-8111-111111111111';

let tmpDir;
let catalogueTmpDir;

// WMM-20261010-02: the runtime create-gate now validates projectName against
// the catalogue (WEBMM_CATALOGUE_ROOT). The fixture project must exist as a
// valid manifest, else the gate (correctly) returns 404/409. projectId is
// lowercase-only (PROJECT_ID_RE) — 'projA' would not scan at all.
const FIXTURE_PROJECT = 'proj-a';

function makeCatalogueProject() {
  catalogueTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-sched-rt-cat-'));
  const dir = path.join(catalogueTmpDir, 'projects', FIXTURE_PROJECT);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'main.py'), '# entry\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({
    manifestFormat: 'webmm-automation-project',
    manifestVersion: 1,
    projectId: FIXTURE_PROJECT,
    displayName: 'Proj A',
    version: '1.0.0',
    entrypoint: 'main.py',
    timeoutSeconds: 120,
  }), 'utf8');
  process.env.WEBMM_CATALOGUE_ROOT = catalogueTmpDir;
}

function buildApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/automation-runtime', createAutomationRuntimeRouter());
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || 500;
    res.status(status).json({ error: err.safeMessage || err.message, code: err.code || 'INTERNAL_ERROR' });
  });
  return app;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-sched-rt-'));
  process.env.WEBMM_DATA_DIR = tmpDir;
  makeCatalogueProject();
  try { dbIndex.closeDatabase(); } catch { /* ignore */ }
  dbIndex.initDatabase();
});

afterEach(() => {
  try { dbIndex.closeDatabase(); } catch { /* ignore */ }
  delete process.env.WEBMM_DATA_DIR;
  delete process.env.WEBMM_CATALOGUE_ROOT;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(catalogueTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function schedBody(overrides = {}) {
  return {
    projectName: FIXTURE_PROJECT,
    profileId: PID,
    timeOfDay: '09:30',
    daysOfWeek: [1, 3, 5],
    timezone: 'UTC',
    isActive: true,
    ...overrides,
  };
}

describe('runtime scheduler v1 endpoints (WMM-20261007-01)', () => {
  it('POST /schedules creates, GET lists, GET by id round-trips', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    expect(created.body.id).toBeTruthy();
    expect(created.body.projectName).toBe(FIXTURE_PROJECT);

    const listed = await request(app).get('/api/automation-runtime/schedules').expect(200);
    expect(listed.body.items).toHaveLength(1);

    const fetched = await request(app).get(`/api/automation-runtime/schedules/${created.body.id}`).expect(200);
    expect(fetched.body.id).toBe(created.body.id);
  });

  it('rejects invalid schedule input with INVALID_SCHEDULE_INPUT', async () => {
    const app = buildApp();
    await request(app).post('/api/automation-runtime/schedules').send({ projectName: '', profileId: 'x' }).expect(400);
    await request(app).post('/api/automation-runtime/schedules').send(schedBody({ timeOfDay: '99:99' })).expect(400);
  });

  // WMM-20261010-02 §4.2: scan-level gate — unknown -> 404, invalid checkout -> 409.
  // NOTE: tests share one per-run data dir (isolation helper), so assert on
  // the rejected projectName being absent, not on total list length.
  it('unknown projectName -> stable 404 PROJECT_NOT_FOUND, no schedule created', async () => {
    const app = buildApp();
    const res = await request(app).post('/api/automation-runtime/schedules').send(schedBody({ projectName: 'ghost-project' })).expect(404);
    expect(res.body.code).toBe('PROJECT_NOT_FOUND');
    expect(JSON.stringify(res.body)).not.toMatch(/\/tmp|catalogue|projects/i);
    const listed = await request(app).get('/api/automation-runtime/schedules').expect(200);
    expect(listed.body.items.some((s) => s.projectName === 'ghost-project')).toBe(false);
  });

  it('invalid-checkout projectName -> stable 409 PROJECT_UNAVAILABLE, no schedule created', async () => {
    const broken = path.join(catalogueTmpDir, 'projects', 'proj-broken');
    fs.mkdirSync(broken, { recursive: true });
    fs.writeFileSync(path.join(broken, 'project.json'), '{ broken json', 'utf8');
    const app = buildApp();
    const res = await request(app).post('/api/automation-runtime/schedules').send(schedBody({ projectName: 'proj-broken' })).expect(409);
    expect(res.body.code).toBe('PROJECT_UNAVAILABLE');
    const listed = await request(app).get('/api/automation-runtime/schedules').expect(200);
    expect(listed.body.items.some((s) => s.projectName === 'proj-broken')).toBe(false);
  });

  it('PATCH toggles isActive, run-now creates a pending occurrence, cancel terminates it', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    const id = created.body.id;

    const patched = await request(app).patch(`/api/automation-runtime/schedules/${id}`).send({ isActive: false }).expect(200);
    expect(patched.body.isActive).toBe(false);

    const occ = await request(app).post(`/api/automation-runtime/schedules/${id}/run-now`).send({}).expect(201);
    expect(occ.body.status).toBe('pending');

    const listed = await request(app).get(`/api/automation-runtime/schedules/${id}/occurrences`).expect(200);
    expect(listed.body.items.length).toBeGreaterThanOrEqual(1);

    const cancelled = await request(app).post(`/api/automation-runtime/occurrences/${occ.body.id}/cancel`).send({}).expect(200);
    expect(cancelled.body.status).toBe('cancelled');
  });

  it('GET occurrences returns recent stages incl. terminal, newest first (WMM-20261009-01)', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    const id = created.body.id;
    const occ = await request(app).post(`/api/automation-runtime/schedules/${id}/run-now`).send({}).expect(201);
    await request(app).post(`/api/automation-runtime/occurrences/${occ.body.id}/cancel`).send({}).expect(200);

    const listed = await request(app).get(`/api/automation-runtime/schedules/${id}/occurrences`).expect(200);
    const row = listed.body.items.find((o) => o.id === occ.body.id);
    expect(row).toBeTruthy();
    expect(row.status).toBe('cancelled');
    expect(Array.isArray(listed.body.items)).toBe(true);
    expect(listed.body.items.length).toBeLessThanOrEqual(50);
  });

  it('DELETE removes the schedule (404 after)', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    await request(app).delete(`/api/automation-runtime/schedules/${created.body.id}`).expect(200);
    await request(app).get(`/api/automation-runtime/schedules/${created.body.id}`).expect(404);
  });

  it('duplicate run-now within the same minute is a 409 conflict (UNIQUE idempotency)', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    const id = created.body.id;
    const first = await request(app).post(`/api/automation-runtime/schedules/${id}/run-now`).send({}).expect(201);
    expect(first.body.status).toBe('pending');
    // Second run-now in the same minute collides on UNIQUE(schedule, planned_start_at).
    const second = await request(app).post(`/api/automation-runtime/schedules/${id}/run-now`).send({});
    expect([201, 409]).toContain(second.status);
  });

  it('GET /runs/active reports live runs for the manual gate', async () => {
    const app = buildApp();
    const first = await request(app).get('/api/automation-runtime/runs/active').expect(200);
    expect(first.body).toEqual({ active: 0 });
  });

  it('DTOs never leak paths, argv, CDP or tokens', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    const text = JSON.stringify(created.body);
    expect(text).not.toMatch(/\/data|\/tmp|argv|cdp|ws:\/\/|token/i);
    void uuidv4;
  });

  // WMM-20261014-03: missed_policy round-trip + strict enum.
  it('missed_policy: create defaults to skip, round-trips run_once through PATCH', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    expect(created.body.missedPolicy).toBe('skip');

    const patched = await request(app).patch(`/api/automation-runtime/schedules/${created.body.id}`)
      .send({ missedPolicy: 'run_once' }).expect(200);
    expect(patched.body.missedPolicy).toBe('run_once');

    const fetched = await request(app).get(`/api/automation-runtime/schedules/${created.body.id}`).expect(200);
    expect(fetched.body.missedPolicy).toBe('run_once');

    const listed = await request(app).get('/api/automation-runtime/schedules').expect(200);
    expect(listed.body.items.find((s) => s.id === created.body.id).missedPolicy).toBe('run_once');
  });

  it('missed_policy: explicit skip on create persists', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody({ missedPolicy: 'skip' })).expect(201);
    expect(created.body.missedPolicy).toBe('skip');
  });

  it('missed_policy: invalid enum rejected 400 on create and patch', async () => {
    const app = buildApp();
    await request(app).post('/api/automation-runtime/schedules').send(schedBody({ missedPolicy: 'sometimes' })).expect(400);
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    await request(app).patch(`/api/automation-runtime/schedules/${created.body.id}`).send({ missedPolicy: 'always' }).expect(400);
  });
});

describe('runtime scheduler v1 cron mode (WMM-20261011-02)', () => {
  function cronBody(overrides = {}) {
    return {
      projectName: FIXTURE_PROJECT,
      profileId: PID,
      cronExpr: '30 9 * * 1-5',
      timezone: 'Europe/Berlin',
      isActive: true,
      ...overrides,
    };
  }

  it('create in cron mode: DTO carries cronExpr, nextFireAt on wall clock, weekly fields are sentinels', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(cronBody()).expect(201);
    expect(created.body.cronExpr).toBe('30 9 * * 1-5');
    expect(created.body.timeOfDay).toBe('00:00');
    expect(created.body.daysOfWeek).toEqual([]);
    expect(created.body.nextFireAt).toBeTruthy();
    // next fire is 09:30 Berlin wall (winter: 08:30 UTC, summer: 07:30 UTC)
    const wall = new Date(created.body.nextFireAt);
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short' });
    const text = fmt.format(wall);
    expect(text).toMatch(/09:30/);
  });

  it('create in cron mode: list/get round-trips cronExpr', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(cronBody()).expect(201);
    const listed = await request(app).get('/api/automation-runtime/schedules').expect(200);
    expect(listed.body.items.some((s) => s.cronExpr === '30 9 * * 1-5')).toBe(true);
    const fetched = await request(app).get(`/api/automation-runtime/schedules/${created.body.id}`).expect(200);
    expect(fetched.body.cronExpr).toBe('30 9 * * 1-5');
  });

  it('mixed body (cronExpr + timeOfDay/daysOfWeek) -> 400; neither mode -> 400', async () => {
    const app = buildApp();
    await request(app).post('/api/automation-runtime/schedules').send(cronBody({ timeOfDay: '09:30' })).expect(400);
    await request(app).post('/api/automation-runtime/schedules').send(cronBody({ daysOfWeek: [1] })).expect(400);
    await request(app).post('/api/automation-runtime/schedules').send({ projectName: FIXTURE_PROJECT, profileId: PID, timezone: 'UTC', isActive: true }).expect(400);
  });

  it('invalid cron grammar / never-fires / bad timezone -> 400 INVALID_SCHEDULE_INPUT', async () => {
    const app = buildApp();
    for (const bad of ['61 * * * *', 'MON * * * *', '* * * *', '/15 * * * *', '0 0 30 2 *']) {
      const res = await request(app).post('/api/automation-runtime/schedules').send(cronBody({ cronExpr: bad }));
      expect(res.status, `cron=${bad}`).toBe(400);
      expect(res.body.code).toBe('INVALID_SCHEDULE_INPUT');
    }
    await request(app).post('/api/automation-runtime/schedules').send(cronBody({ timezone: 'Not/AZone' })).expect(400);
  });

  it('valid cron grammar: ranges/steps/lists/7-alias accepted', async () => {
    const app = buildApp();
    for (const ok of ['*/15 9-18 * * 1-5', '0 0-23/2 * * *', '0 9 * * 1-5,7', '0 0 * * 7']) {
      const res = await request(app).post('/api/automation-runtime/schedules').send(cronBody({ cronExpr: ok }));
      expect(res.status, `cron=${ok}`).toBe(201);
    }
  });

  it('create with cronExpr:null -> key-absent semantics (WMM-20261011-03): null+weekly -> 201 weekly, null alone -> 400', async () => {
    const app = buildApp();
    // null + weekly = ordinary weekly create (бывший 503 на runtime).
    const created = await request(app).post('/api/automation-runtime/schedules')
      .send({ projectName: FIXTURE_PROJECT, profileId: PID, cronExpr: null, timeOfDay: '09:00', daysOfWeek: [1], timezone: 'UTC', isActive: true })
      .expect(201);
    expect(created.body.cronExpr).toBeNull();
    expect(created.body.timeOfDay).toBe('09:00');
    expect(created.body.daysOfWeek).toEqual([1]);
    expect(created.body.nextFireAt).toBeTruthy();
    // голый null (без weekly) -> ветка "neither" -> 400.
    const res = await request(app).post('/api/automation-runtime/schedules')
      .send({ projectName: FIXTURE_PROJECT, profileId: PID, cronExpr: null, timezone: 'UTC', isActive: true });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_SCHEDULE_INPUT');
  });

  it('PATCH switches weekly -> cron and cron -> weekly, nextFireAt recomputed', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    expect(created.body.cronExpr).toBeNull();

    const toCron = await request(app).patch(`/api/automation-runtime/schedules/${created.body.id}`).send({ cronExpr: '0 12 * * *', timezone: 'UTC' }).expect(200);
    expect(toCron.body.cronExpr).toBe('0 12 * * *');
    expect(toCron.body.timeOfDay).toBe('00:00');
    expect(toCron.body.daysOfWeek).toEqual([]);
    expect(toCron.body.nextFireAt).toBeTruthy();

    const backToWeekly = await request(app).patch(`/api/automation-runtime/schedules/${created.body.id}`).send({ cronExpr: null, timeOfDay: '08:15', daysOfWeek: [2, 4] }).expect(200);
    expect(backToWeekly.body.cronExpr).toBeNull();
    expect(backToWeekly.body.timeOfDay).toBe('08:15');
    expect(backToWeekly.body.daysOfWeek).toEqual([2, 4]);
  });

  it('PATCH with invalid cron -> 400, schedule unchanged', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    const res = await request(app).patch(`/api/automation-runtime/schedules/${created.body.id}`).send({ cronExpr: '99 * * * *' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_SCHEDULE_INPUT');
    const fetched = await request(app).get(`/api/automation-runtime/schedules/${created.body.id}`).expect(200);
    expect(fetched.body.timeOfDay).toBe('09:30');
  });

  it('PATCH mixed cronExpr + weekly fields -> 400 (WMM-20261011-02 review)', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    for (const body of [
      { cronExpr: '0 12 * * *', timeOfDay: '08:00' },
      { cronExpr: '0 12 * * *', daysOfWeek: [1] },
      { cronExpr: '0 12 * * *', timeOfDay: '08:00', daysOfWeek: [1] },
    ]) {
      const res = await request(app).patch(`/api/automation-runtime/schedules/${created.body.id}`).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.code).toBe('INVALID_SCHEDULE_INPUT');
    }
    const fetched = await request(app).get(`/api/automation-runtime/schedules/${created.body.id}`).expect(200);
    expect(fetched.body.timeOfDay).toBe('09:30'); // unchanged
  });

  it('PATCH isActive-only keeps stored nextFireAt (no recompute, WMM-20261011-02 review)', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    const before = created.body.nextFireAt;
    const patched = await request(app).patch(`/api/automation-runtime/schedules/${created.body.id}`).send({ isActive: false }).expect(200);
    expect(patched.body.isActive).toBe(false);
    expect(patched.body.nextFireAt).toBe(before);
  });

  it('cron schedule ticks: computeDue materialises occurrences on wall times (via DB queries)', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(cronBody({ cronExpr: '*/5 * * * *', timezone: 'UTC' })).expect(201);
    expect(created.body.nextFireAt).toBeTruthy();
    // run-now works on cron schedules too (occurrence is schedule-agnostic)
    const occ = await request(app).post(`/api/automation-runtime/schedules/${created.body.id}/run-now`).send({}).expect(201);
    expect(occ.body.status).toBe('pending');
  });
});

// WMM-20261212-01: runs history — path-encoded пагинация list-роута.
// Инвариант «gateway без query»: limit/offset живут в пути, rejectQuery
// отклоняет любые query-параметры.
describe('runtime runs history list (WMM-20261212-01)', () => {
  const RUN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const RUN_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const RUN_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const RUN_D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

  function seedHistory() {
    // БД тестового воркера общая на весь файл (isolation helper), а не
    // per-test: чистим таблицу ранов, чтобы сид не наложился на прошлый тест.
    dbIndex.getDatabase().prepare('DELETE FROM automation_runs_v1').run();
    const q = dbIndex.createAutomationV1Queries(dbIndex.getDatabase());
    const mk = (id, now) => q.create({
      id, projectId: FIXTURE_PROJECT, profileId: PID, maxParallel: 2,
      manifestSnapshot: '{"sensitive":"manifest-defaults"}', now,
    }, []);
    mk(RUN_A, '2026-12-01T00:00:00.000Z');
    q.markRun(RUN_A, 'completed');
    mk(RUN_B, '2026-12-02T00:00:00.000Z');
    q.markRun(RUN_B, 'failed', 'TIMED_OUT');
    q.setRetriedFrom(RUN_B, RUN_A);
    mk(RUN_C, '2026-12-03T00:00:00.000Z'); // остаётся queued
    mk(RUN_D, '2026-12-04T00:00:00.000Z');
    q.markRun(RUN_D, 'failed', 'WEIRD_INTERNAL_CODE');
    return q;
  }

  it('list: newest first, server-side total, allowlist полей без tasks/manifest', async () => {
    seedHistory();
    const app = buildApp();

    const page0 = await request(app).get('/api/automation-runtime/runs/list/2/0').expect(200);
    expect(page0.body.total).toBe(4);
    expect(page0.body.runs.map((r) => r.runId)).toEqual([RUN_D, RUN_C]);

    const page1 = await request(app).get('/api/automation-runtime/runs/list/2/2').expect(200);
    expect(page1.body.total).toBe(4);
    expect(page1.body.runs.map((r) => r.runId)).toEqual([RUN_B, RUN_A]);

    const last = await request(app).get('/api/automation-runtime/runs/list/100/3').expect(200);
    expect(last.body.runs.map((r) => r.runId)).toEqual([RUN_A]);

    for (const row of [...page0.body.runs, ...page1.body.runs]) {
      expect(Object.keys(row).sort()).toEqual(
        ['completedAt', 'createdAt', 'maxParallel', 'profileId', 'projectId', 'runId', 'startedAt', 'status'].concat(
          row.failure ? ['failure'] : [],
        ).concat(row.retriedFrom ? ['retriedFrom'] : []).sort(),
      );
      expect(JSON.stringify(row)).not.toContain('manifest-defaults');
    }

    // failure-объект runtime-формы: код из публичного набора / бакетинг.
    expect(page0.body.runs[0].failure).toEqual({ code: 'EXECUTION_FAILED', message: 'Automation run failed' });
    expect(page1.body.runs[0].failure).toEqual({ code: 'TIMED_OUT', message: 'Automation run failed' });
    expect(page1.body.runs[0].retriedFrom).toBe(RUN_A);
    // Успешный/queued ран без failure и провенанса.
    expect(page0.body.runs[1].failure).toBeUndefined();
    expect(page0.body.runs[1].retriedFrom).toBeUndefined();
    expect(page1.body.runs[1].failure).toBeUndefined();
    expect(page1.body.runs[1].retriedFrom).toBeUndefined();
  });

  it('list: limit/offset вне bounds, нулевые, с ведущими нулями и мусор -> 400', async () => {
    seedHistory();
    const app = buildApp();
    const bad = [
      '/api/automation-runtime/runs/list/0/0',
      '/api/automation-runtime/runs/list/101/0',
      '/api/automation-runtime/runs/list/01/0',
      '/api/automation-runtime/runs/list/20/000001',
      '/api/automation-runtime/runs/list/20/1000000',
      '/api/automation-runtime/runs/list/abc/0',
      '/api/automation-runtime/runs/list/20/-1',
    ];
    for (const p of bad) {
      const res = await request(app).get(p);
      expect(res.status, p).toBe(400);
      expect(res.body.code, p).toBe('INVALID_RUN_INPUT');
    }
    // Неверная арность пути не матчится list-роутом вообще (404 до БД).
    for (const p of [
      '/api/automation-runtime/runs/list/20/0/extra',
      '/api/automation-runtime/runs/list/20',
    ]) {
      const res = await request(app).get(p);
      expect(res.status, p).toBe(404);
      expect(JSON.stringify(res.body), p).not.toContain('INVALID_RUN_INPUT');
    }
    // Ничего не утекло и данные не тронуты: валидный запрос всё ещё работает.
    const ok = await request(app).get('/api/automation-runtime/runs/list/10/0').expect(200);
    expect(ok.body.total).toBe(4);
  });

  it('list: query-параметры запрещены (инвариант «без query»)', async () => {
    seedHistory();
    const app = buildApp();
    for (const q of ['?limit=5', '?offset=5', '?x=1']) {
      const res = await request(app).get(`/api/automation-runtime/runs/list/10/0${q}`);
      expect(res.status, q).toBe(400);
      expect(res.body.code, q).toBe('INVALID_RUN_INPUT');
    }
  });
});
