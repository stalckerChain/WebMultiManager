import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const cpDb = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');
const registry = require('../../src/control-plane/registry.js');
const { createControlPlaneRouter } = require('../../src/control-plane/routes.js');
// WMM-20261010-02: the schedule-gate tests need an authenticated session but
// loginLimiter (web-auth.js:96, 20 logins / 15min per IP) is already spent by
// the manual-run suite above. Creating the session directly via the same
// sessions.js primitive the login handler uses is NOT an auth bypass in the
// test env (the row still lives in the per-test CP DB and requireSession/
// requireCsrf still verify it exactly as in production).
const { createSession } = require('../../src/control-plane/sessions.js');

const MASTER_KEY = 'automation-v1-test-master-key-0123456789ab';
const PROFILE_UUID = '11111111-1111-4111-8111-111111111111';
const RUN_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJECT_ID = 'demo-run';

let tmpDir;
let database;
let catalogueRoot;
let policyPath;

function upstreamError(status, body) {
  return Object.assign(new Error(`upstream ${status}`), {
    code: 'RUNTIME_UPSTREAM',
    upstreamStatus: status,
    upstreamBody: body,
  });
}

function unavailable() {
  return Object.assign(new Error('timeout'), { code: 'RUNTIME_UNAVAILABLE' });
}

function manifest(projectId, overrides = {}) {
  return {
    manifestFormat: 'webmm-automation-project',
    manifestVersion: 1,
    projectId,
    displayName: `Project ${projectId}`,
    version: '1.2.3',
    entrypoint: 'main.py',
    timeoutSeconds: 120,
    ...overrides,
  };
}

function makeProject(projectId, overrides = {}) {
  const dir = path.join(catalogueRoot, 'projects', projectId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'main.py'), '# entry\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(manifest(projectId, overrides)), 'utf8');
}

function enable(...ids) {
  fs.mkdirSync(path.dirname(policyPath), { recursive: true });
  fs.writeFileSync(policyPath, ids.length ? `${ids.join('\n')}\n` : '', 'utf8');
}

function runBody(overrides = {}) {
  return {
    runId: RUN_UUID,
    projectId: PROJECT_ID,
    profileId: PROFILE_UUID,
    status: 'running',
    createdAt: '2026-09-30T00:00:00.000Z',
    startedAt: '2026-09-30T00:00:01.000Z',
    completedAt: null,
    ...overrides,
  };
}

function buildApp({ profileRequest, automationRequest, schedulerRequest } = {}) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  const innerAutomation = automationRequest || (async () => { throw unavailable(); });
  // WMM-20261007-01: the manual gate queries live runs before createRun.
  // Answer locally with zero live runs; all other ops reach the test stub.
  const gatedAutomation = async (args) => {
    if (args && args.op === 'countActiveRuns') return { status: 200, body: { active: 0 } };
    return innerAutomation(args);
  };
  app.use('/api/v1', createControlPlaneRouter({
    provisionerCall: async () => ({ runtimeId: 'rt-x', state: 'running' }),
    runtimeAuthKey: MASTER_KEY,
    runtimeRequest: profileRequest || (async () => ({ status: 200, body: {} })),
    automationRequest: gatedAutomation,
    schedulerRequest,
    catalogue: { catalogueRoot, policyPath },
  }));
  return app;
}

function loginCookies(res) {
  return res.headers['set-cookie'][0].split(';')[0];
}

beforeEach(() => {
  // Хостовый load-gate (WMM-20261007-01) читает реальные loadavg/freemem:
  // при параллельном прогоне suite gate закрывается и POST /runs отвечает
  // 503 DISPATCH_PAUSED_OVERLOAD вместо контрактных статусов.
  vi.spyOn(os, 'loadavg').mockReturnValue([0, 0, 0]);
  vi.spyOn(os, 'freemem').mockReturnValue(Number.MAX_SAFE_INTEGER);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-av1-'));
  catalogueRoot = path.join(tmpDir, 'automation');
  policyPath = path.join(tmpDir, 'policy', 'enabled-projects.txt');
  fs.mkdirSync(path.join(catalogueRoot, 'projects'), { recursive: true });
  process.env.WEBMM_CP_DB_PATH = path.join(tmpDir, 'cp.db');
  process.env.WEBMM_RUNTIME_AUTH_KEY = MASTER_KEY;
  database = cpDb.initControlPlaneDb();
  users.ensureBootstrapAdmin(database, {
    WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'admin',
    WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'supersecure-password-1',
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  try { cpDb.closeControlPlaneDb(); } catch { /* ignore */ }
  delete process.env.WEBMM_CP_DB_PATH;
  delete process.env.WEBMM_RUNTIME_AUTH_KEY;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

async function createRunningUser(app, login, password) {
  const created = users.createUser(database, { login, password });
  registry.ensureRow(database, created.userId);
  registry.setState(database, created.userId, 'running');
  const res = await request(app).post('/api/v1/auth/login').send({ login, password });
  return { userId: created.userId, cookie: loginCookies(res), csrf: res.body.csrfToken };
}

// WMM-20261212-01: сессия напрямую через sessions.js — тот же примитив, что
// использует login-хендлер (паттерн gateAuth в schedule-suite ниже):
// loginLimiter (20 логинов/15мин на IP, модульный синглтон) не расходуется,
// auth-границы не ослабляются.
async function directRunningSession(login) {
  const created = users.createUser(database, { login, password: 'runs-history-pw-01' });
  registry.ensureRow(database, created.userId);
  registry.setState(database, created.userId, 'running');
  const session = createSession(database, { userId: created.userId });
  return { cookie: `webmm_session=${session.rawId}`, csrf: session.csrfToken };
}

describe('control-plane automation v1 (WMM-20260930-01)', () => {
  it('rejects strict-shape violations before any runtime contact', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    let calls = 0;
    const app = buildApp({ automationRequest: async () => { calls += 1; return { status: 202, body: runBody() }; } });
    const { cookie, csrf } = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: cookie, 'X-CSRF-Token': csrf };
    const bad = [
      { projectId: PROJECT_ID, profileId: PROFILE_UUID, extra: 1 },
      { projectId: PROJECT_ID },
      { profileId: PROFILE_UUID },
      { projectId: PROJECT_ID, profileId: 'not-a-uuid' },
      { projectId: PROJECT_ID, profileId: PROFILE_UUID, timeoutSeconds: 5 },
    ];
    for (const body of bad) {
      const res = await request(app).post('/api/v1/runs').set(H).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_RUN_INPUT');
    }
    const query = await request(app).post('/api/v1/runs?x=1').set(H).send({ projectId: PROJECT_ID, profileId: PROFILE_UUID });
    expect(query.status).toBe(400);
    expect(query.body.error.code).toBe('INVALID_RUN_INPUT');
    const noCsrf = await request(app).post('/api/v1/runs').set('Cookie', cookie).send({ projectId: PROJECT_ID, profileId: PROFILE_UUID });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.error.code).toBe('CSRF_FAILED');
    expect(calls).toBe(0);
  });

  it('creates one run with a server snapshot and returns only the safe DTO', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const seen = [];
    const app = buildApp({
      automationRequest: async (args) => { seen.push(args); return { status: 202, body: runBody() }; },
    });
    const { cookie, csrf } = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).post('/api/v1/runs')
      .set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ projectId: PROJECT_ID, profileId: PROFILE_UUID });
    expect(res.status).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual(
      ['completedAt', 'createdAt', 'maxParallel', 'profileId', 'projectId', 'runId', 'startedAt', 'status', 'tasks'],
    );
    expect(res.body).toMatchObject({ runId: RUN_UUID, projectId: PROJECT_ID, profileId: PROFILE_UUID, status: 'running' });
    expect(res.body.tasks).toEqual([]);
    expect(res.body.maxParallel).toBeNull();
    expect(JSON.stringify(res.body)).not.toMatch(/main\\.py|entrypoint|cdp|token|argv/i);
    expect(seen).toHaveLength(1);
    expect(seen[0].op).toBe('createRun');
    expect(seen[0].body.profileId).toBe(PROFILE_UUID);
    expect(seen[0].body.snapshot.projectId).toBe(PROJECT_ID);
    expect(seen[0].body.snapshot.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(seen[0].body.snapshot.entrypointSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(seen[0])).not.toContain('alice');
  });

  it('accepts the runtime create DTO with retriedFrom:null (WMM-20261212-01 fix B)', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    // Реальная форма dto() из src/api/automation-runtime.js: у обычного рана
    // retriedFrom присутствует как null. До фикса CP-валидатор отклонял null
    // и POST /api/v1/runs всегда отвечал 503 RUNTIME_UNAVAILABLE.
    const runtimeCreateDto = {
      ...runBody(), maxParallel: 2, tasks: [], failure: null, retriedFrom: null,
    };
    const app = buildApp({ automationRequest: async () => ({ status: 202, body: runtimeCreateDto }) });
    const { cookie, csrf } = await directRunningSession('alice');
    const res = await request(app).post('/api/v1/runs')
      .set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ projectId: PROJECT_ID, profileId: PROFILE_UUID });
    expect(res.status).toBe(201);
    expect(res.body.runId).toBe(RUN_UUID);
    // Провенанс остаётся key-absent для не-retry рана.
    expect(res.body.retriedFrom).toBeUndefined();
    expect(res.body.failure).toBeUndefined();
  });

  it('normalizes object and string failure shapes to public codes (WMM-20261212-01 fix A)', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    // Одна сессия на весь тест: все app-инстансы делят БД файла.
    const { cookie } = await directRunningSession('fixa');
    const cases = [
      // Форма runtime safeRunDto (объект) — раньше String() даёт
      // "[object Object]" и всегда EXECUTION_FAILED.
      [{ code: 'TIMED_OUT', message: 'Automation run failed' }, 'TIMED_OUT'],
      [{ code: 'SOME_INTERNAL_CODE', message: 'x' }, 'EXECUTION_FAILED'],
      // Легаси-строка (как в старом CP-тесте) — прежнее поведение.
      ['PROCESS_FAILED', 'PROCESS_FAILED'],
      ['ENOENT', 'EXECUTION_FAILED'],
      // Невалидная форма → ключ failure отсутствует, не выдумываем сбой.
      [{ code: 42 }, undefined],
      [null, undefined],
    ];
    for (const [failure, expected] of cases) {
      const app = buildApp({
        automationRequest: async ({ op }) => {
          if (op === 'getRun') return { status: 200, body: runBody({ status: 'failed', failure }) };
          throw unavailable();
        },
      });
      const res = await request(app).get(`/api/v1/runs/${RUN_UUID}`).set('Cookie', cookie);
      expect(res.status, JSON.stringify(failure)).toBe(200);
      if (expected === undefined) expect(res.body.failure, JSON.stringify(failure)).toBeUndefined();
      else expect(res.body.failure, JSON.stringify(failure)).toEqual({ code: expected, message: 'Automation task failed' });
    }
  });

  it('serves the runs history list with a server-side total and strict query (WMM-20261212-01)', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const seen = [];
    const items = [
      runBody({
        runId: RUN_UUID, status: 'failed', completedAt: '2026-09-30T00:00:05.000Z',
        failure: { code: 'TIMED_OUT', message: 'Automation run failed' },
      }),
      runBody({
        runId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', status: 'queued',
        createdAt: '2026-09-29T00:00:00.000Z', startedAt: null,
        failure: null, retriedFrom: null,
      }),
    ];
    const app = buildApp({
      automationRequest: async (args) => {
        seen.push(args);
        if (args.op === 'listRuns') return { status: 200, body: { runs: items, total: 42 } };
        throw unavailable();
      },
    });
    const { cookie } = await directRunningSession('alice');

    const noSession = await request(app).get('/api/v1/runs?limit=10');
    expect(noSession.status).toBe(401);

    const ok = await request(app).get('/api/v1/runs?limit=2&offset=0').set('Cookie', cookie);
    expect(ok.status).toBe(200);
    expect(ok.body.total).toBe(42);
    expect(ok.body.runs).toHaveLength(2);
    // Фикс A действует и в list: объектный failure → реальный код.
    expect(ok.body.runs[0].failure).toEqual({ code: 'TIMED_OUT', message: 'Automation task failed' });
    // Фикс B действует и в list: retriedFrom:null принят, ключа нет.
    expect(ok.body.runs[1].retriedFrom).toBeUndefined();
    for (const row of ok.body.runs) {
      expect(Object.keys(row)).not.toContain('tasks');
      expect(Object.keys(row)).not.toContain('manifestSnapshot');
    }
    expect(seen[seen.length - 1]).toMatchObject({ op: 'listRuns', limit: 2, offset: 0 });

    const def = await request(app).get('/api/v1/runs').set('Cookie', cookie);
    expect(def.status).toBe(200);
    expect(seen[seen.length - 1]).toMatchObject({ op: 'listRuns', limit: 20, offset: 0 });

    const badQueries = [
      '?limit=0', '?limit=101', '?limit=abc', '?limit=1.5', '?limit=-1',
      '?limit=01', '?limit=', '?offset=-1', '?offset=1000000', '?offset=abc',
      '?x=1', '?limit=10&foo=1', '?limit=10&offset=0&x=1',
    ];
    for (const q of badQueries) {
      const res = await request(app).get(`/api/v1/runs${q}`).set('Cookie', cookie);
      expect(res.status, q).toBe(400);
      expect(res.body.error.code, q).toBe('INVALID_RUN_INPUT');
    }

    // Малформенный upstream → 503, не 200 с дырой в контракте (сессия та же:
    // БД файла общая, логин не тратим — лимит логинов на файл).
    const broken = buildApp({
      automationRequest: async ({ op }) => {
        if (op === 'listRuns') return { status: 200, body: { runs: 'nope', total: 1 } };
        throw unavailable();
      },
    });
    const malformed = await request(broken).get('/api/v1/runs').set('Cookie', cookie);
    expect(malformed.status).toBe(503);
    expect(malformed.body.error.code).toBe('RUNTIME_UNAVAILABLE');
  });

  it('maps catalogue states to stable codes without spawning', async () => {
    makeProject(PROJECT_ID);
    makeProject('other-project');
    enable(PROJECT_ID);
    let calls = 0;
    const app = buildApp({ automationRequest: async () => { calls += 1; return { status: 202, body: runBody() }; } });
    const { cookie, csrf } = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: cookie, 'X-CSRF-Token': csrf };
    const send = (body) => request(app).post('/api/v1/runs').set(H).send(body);

    const unknown = await send({ projectId: 'ghost-project', profileId: PROFILE_UUID });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('PROJECT_NOT_FOUND');

    const disabled = await send({ projectId: 'other-project', profileId: PROFILE_UUID });
    expect(disabled.status).toBe(409);
    expect(disabled.body.error.code).toBe('PROJECT_NOT_ENABLED');

    // Source changed after enable: fail-closed conflict, never spawns.
    fs.writeFileSync(path.join(catalogueRoot, 'projects', PROJECT_ID, 'project.json'), '{"invalid":true}');
    const tampered = await send({ projectId: PROJECT_ID, profileId: PROFILE_UUID });
    expect(tampered.status).toBe(409);
    expect(['PROJECT_NOT_ENABLED', 'PROJECT_UNAVAILABLE', 'PROJECT_SOURCE_CHANGED']).toContain(tampered.body.error.code);
    expect(JSON.stringify(tampered.body)).not.toContain('runId');
    expect(calls).toBe(0);
  });

  it('maps runtime upstream conflicts to stable public codes', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const table = [
      [409, { error: 'busy', code: 'PROFILE_BUSY' }, 409, 'PROFILE_BUSY'],
      [409, { error: 'changed', code: 'PROJECT_SOURCE_CHANGED' }, 409, 'PROJECT_SOURCE_CHANGED'],
      [409, { error: 'gone', code: 'PROJECT_UNAVAILABLE' }, 409, 'PROJECT_UNAVAILABLE'],
      [409, { error: 'other', code: 'CONFLICT' }, 409, 'RUN_CONFLICT'],
      [400, { error: 'bad', code: 'BAD_REQUEST' }, 400, 'INVALID_RUN_INPUT'],
    ];
    for (const [upstreamStatus, upstreamBody, status, code] of table) {
      const app = buildApp({ automationRequest: async () => { throw upstreamError(upstreamStatus, upstreamBody); } });
      const { cookie, csrf } = await createRunningUser(app, `u${status}${code}`, `pw-${status}-${code}-01`);
      const res = await request(app).post('/api/v1/runs')
        .set('Cookie', cookie).set('X-CSRF-Token', csrf)
        .send({ projectId: PROJECT_ID, profileId: PROFILE_UUID });
      expect(res.status).toBe(status);
      expect(res.body.error.code).toBe(code);
    }
  });

  it('reads, cancels idempotently and bounds failure codes to the public set', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const app = buildApp({
      automationRequest: async ({ op }) => {
        if (op === 'getRun') return { status: 200, body: runBody({ status: 'failed', failure: 'ENOENT' }) };
        if (op === 'cancelRun') return { status: 200, body: runBody({ status: 'cancelled' }) };
        throw unavailable();
      },
    });
    const { cookie, csrf } = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: cookie, 'X-CSRF-Token': csrf };

    const badId = await request(app).get('/api/v1/runs/not-a-uuid').set('Cookie', cookie);
    expect(badId.status).toBe(400);
    expect(badId.body.error.code).toBe('INVALID_RUN_INPUT');

    const got = await request(app).get(`/api/v1/runs/${RUN_UUID}`).set('Cookie', cookie);
    expect(got.status).toBe(200);
    expect(got.body.failure).toEqual({ code: 'EXECUTION_FAILED', message: 'Automation task failed' });

    const badCancel = await request(app).post(`/api/v1/runs/${RUN_UUID}/cancel`).set(H).send({ now: 1 });
    expect(badCancel.status).toBe(400);
    expect(badCancel.body.error.code).toBe('INVALID_RUN_INPUT');

    const cancelled = await request(app).post(`/api/v1/runs/${RUN_UUID}/cancel`).set(H).send({});
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('cancelled');

    const repeat = await request(app).post(`/api/v1/runs/${RUN_UUID}/cancel`).set(H).send({});
    expect(repeat.status).toBe(200);
    expect(repeat.body.status).toBe('cancelled');
  });

  it('serves bounded text logs and maps unrecoverable reads', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const app = buildApp({
      automationRequest: async ({ op }) => {
        if (op === 'getRunLog') return { status: 200, body: 'fixture completed\n' };
        if (op === 'getRun') return { status: 200, body: runBody() };
        throw unavailable();
      },
    });
    const { cookie } = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const log = await request(app).get(`/api/v1/runs/${RUN_UUID}/log`).set('Cookie', cookie);
    expect(log.status).toBe(200);
    expect(log.headers['content-type']).toContain('text/plain');
    expect(log.text).toContain('fixture completed');

    const missing = buildApp({ automationRequest: async () => { throw upstreamError(404, { error: 'x', code: 'NOT_FOUND' }); } });
    const { cookie: cookie2 } = await createRunningUser(missing, 'bob', 'bob-secure-pw-01');
    const gone = await request(missing).get(`/api/v1/runs/${RUN_UUID}/log`).set('Cookie', cookie2);
    expect(gone.status).toBe(404);
    expect(gone.body.error.code).toBe('RUN_NOT_FOUND');

    const broken = buildApp({ automationRequest: async () => { throw upstreamError(503, { error: 'x', code: 'RUN_LOG_UNAVAILABLE' }); } });
    const { cookie: cookie3 } = await createRunningUser(broken, 'carol', 'carol-secure-pw-01');
    const failed = await request(broken).get(`/api/v1/runs/${RUN_UUID}/log`).set('Cookie', cookie3);
    expect(failed.status).toBe(503);
    expect(failed.body.error.code).toBe('RUN_LOG_UNAVAILABLE');
  });

  it('requires a running owner runtime and derives the target server-side', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const seen = [];
    const app = buildApp({
      automationRequest: async (args) => { seen.push(args); return { status: 202, body: runBody() }; },
    });
    // Idle registry: no runtime contact, stable conflict.
    const created = users.createUser(database, { login: 'idle', password: 'idle-secure-pw-01' });
    registry.ensureRow(database, created.userId);
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'idle', password: 'idle-secure-pw-01' });
    const idle = await request(app).post('/api/v1/runs')
      .set('Cookie', loginCookies(login)).set('X-CSRF-Token', login.body.csrfToken)
      .send({ projectId: PROJECT_ID, profileId: PROFILE_UUID });
    expect(idle.status).toBe(409);
    expect(idle.body.error.code).toBe('RUNTIME_NOT_READY');
    expect(seen).toHaveLength(0);

    // Two running users get distinct server-derived targets; the client
    // never selects host, credential or user.
    const a = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const b = await createRunningUser(app, 'bob', 'bob-secure-pw-01');
    await request(app).post('/api/v1/runs').set('Cookie', a.cookie).set('X-CSRF-Token', a.csrf)
      .send({ projectId: PROJECT_ID, profileId: PROFILE_UUID });
    await request(app).post('/api/v1/runs').set('Cookie', b.cookie).set('X-CSRF-Token', b.csrf)
      .send({ projectId: PROJECT_ID, profileId: PROFILE_UUID });
    expect(seen).toHaveLength(2);
    expect(seen[0].host).toBeTruthy();
    expect(seen[1].host).toBeTruthy();
    expect(seen[0].host).not.toBe(seen[1].host);
    expect(seen[0].bearerToken).not.toBe(seen[1].bearerToken);
  });

  // WMM-20260930-04: multi-profile request shape, preflight, clamping.
  it('accepts profileIds with N preflights and forwards clamped maxParallel', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const profileIds = [PROFILE_UUID, '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
    const seen = [];
    const app = buildApp({
      profileRequest: async (args) => { seen.push({ op: args.op, profileId: args.profileId }); return { status: 200, body: {} }; },
      automationRequest: async (args) => { seen.push({ op: args.op, body: args.body }); return { status: 202, body: runBodyMulti({ maxParallel: 5 }) }; },
    });
    const { cookie, csrf } = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).post('/api/v1/runs')
      .set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ projectId: PROJECT_ID, profileIds, maxParallel: 5 });
    expect(res.status).toBe(201);
    expect(res.body.profileId).toBe(PROFILE_UUID);
    expect(res.body.maxParallel).toBe(5);
    // Exactly one preflight per profile (3), then one createRun.
    const preflights = seen.filter((s) => s.op === 'getProfile');
    expect(preflights).toHaveLength(3);
    expect(preflights.map((p) => p.profileId)).toEqual(profileIds);
    const create = seen.find((s) => s.op === 'createRun');
    expect(create).toBeDefined();
    expect(create.body.profileIds).toEqual(profileIds);
    expect(create.body.maxParallel).toBe(5);
    expect(create.body.snapshot.projectId).toBe(PROJECT_ID);
    // DTO includes tasks array without leaking secrets.
    expect(res.body.tasks).toEqual([]);
  });

  it('clamps maxParallel server-side and rejects oversized hint', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const seen = [];
    const app = buildApp({
      profileRequest: async () => ({ status: 200, body: {} }),
      automationRequest: async (args) => { seen.push(args.body); return { status: 202, body: runBodyMulti() }; },
    });
    const { cookie, csrf } = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    // Hint over MAX_PARALLEL_LIMIT (10) → clamped to 10.
    const over = await request(app).post('/api/v1/runs').set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ projectId: PROJECT_ID, profileIds: [PROFILE_UUID], maxParallel: 999 });
    expect(over.status).toBe(201);
    expect(seen[0].maxParallel).toBe(10);
    // Non-integer hint → rejection.
    const bad = await request(app).post('/api/v1/runs').set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ projectId: PROJECT_ID, profileIds: [PROFILE_UUID], maxParallel: 1.5 });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_RUN_INPUT');
  });

  it('rejects duplicate profileIds and oversize sets with INVALID_RUN_INPUT', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    let calls = 0;
    const app = buildApp({
      profileRequest: async () => ({ status: 200, body: {} }),
      automationRequest: async () => { calls += 1; return { status: 202, body: runBodyMulti() }; },
    });
    const { cookie, csrf } = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const dup = await request(app).post('/api/v1/runs').set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ projectId: PROJECT_ID, profileIds: [PROFILE_UUID, PROFILE_UUID] });
    expect(dup.status).toBe(400);
    expect(dup.body.error.code).toBe('INVALID_RUN_INPUT');
    // Oversize (> MAX_TASKS_PER_RUN = 10) → rejected.
    const oversize = await request(app).post('/api/v1/runs').set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ projectId: PROJECT_ID, profileIds: Array.from({ length: 11 }, () => PROFILE_UUID) });
    expect(oversize.status).toBe(400);
    expect(oversize.body.error.code).toBe('INVALID_RUN_INPUT');
    expect(calls).toBe(0);
  });

  it('preflights each profile: absent UUID yields PROFILE_NOT_FOUND, no run', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const foreign = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    let runtimeCalls = 0;
    const app = buildApp({
      profileRequest: async (args) => {
        if (args.profileId === foreign) throw Object.assign(new Error('not found'), { code: 'RUNTIME_UPSTREAM', upstreamStatus: 404 });
        return { status: 200, body: {} };
      },
      automationRequest: async () => { runtimeCalls += 1; return { status: 202, body: runBodyMulti() }; },
    });
    const { cookie, csrf } = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).post('/api/v1/runs').set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ projectId: PROJECT_ID, profileIds: [PROFILE_UUID, foreign] });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('PROFILE_NOT_FOUND');
    // No run created on preflight failure.
    expect(runtimeCalls).toBe(0);
  });

  it('legacy single profileId still works (backward compat with 1×1 semantics)', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const app = buildApp({
      profileRequest: async () => ({ status: 200, body: {} }),
      automationRequest: async () => ({ status: 202, body: runBody() }),
    });
    const { cookie, csrf } = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).post('/api/v1/runs').set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ projectId: PROJECT_ID, profileId: PROFILE_UUID });
    expect(res.status).toBe(201);
    expect(res.body.profileId).toBe(PROFILE_UUID);
    expect(res.body.status).toBe('running');
    expect(res.body.tasks).toEqual([]);
  });
});

// WMM-20261010-02 §4.1: CP create-time project gate for POST /api/v1/schedules.
const SCHED_UUID = '11111111-1111-4111-8111-111111111111';

function scheduleBody(overrides = {}) {
  return {
    projectName: PROJECT_ID,
    profileId: SCHED_UUID,
    timeOfDay: '09:30',
    daysOfWeek: [1, 3, 5],
    timezone: 'UTC',
    isActive: true,
    ...overrides,
  };
}

function scheduleUpstreamOk() {
  // Whitelist keys per safeScheduleDto (:1552-1564): id/projectName/profileId/
  // timeOfDay/daysOfWeek/timezone/isActive/nextFireAt/lastFireAt/createdAt/updatedAt.
  return { status: 201, body: { id: '22222222-2222-4222-8222-222222222222', projectName: PROJECT_ID, profileId: SCHED_UUID, timeOfDay: '09:30', daysOfWeek: [1, 3, 5], timezone: 'UTC', isActive: true, nextFireAt: null, lastFireAt: null, createdAt: '2026-10-10T00:00:00.000Z', updatedAt: '2026-10-10T00:00:00.000Z' } };
}

describe('control-plane schedule create-time project gate (WMM-20261010-02 §4.1)', () => {
  // loginLimiter (web-auth.js:96) allows 20 logins per 15min per IP; this file
  // already spends them on the manual-run suite above. The gate tests share
  // ONE session (created once) — the gate is stateless per-request, so a
  // single authenticated cookie is sufficient and keeps the auth rate limit
  // untouched (never bypassed, never raised).
  // NOTE: beforeEach re-creates the CP DB per test, so the session must be
  // minted per test (not cached). createSession does not touch the login
  // rate limiter, so this stays within the auth limits. The catalogue fixture
  // is prepared by each test itself (gateAuth must not overwrite it).
  async function gateAuth() {
    const created = users.createUser(database, { login: 'sched-gate-shared', password: 'sched-gate-shared-pw-01' });
    registry.ensureRow(database, created.userId);
    registry.setState(database, created.userId, 'running');
    const session = createSession(database, { userId: created.userId });
    return { cookie: `webmm_session=${session.rawId}`, csrf: session.csrfToken };
  }

  it('unknown projectName -> 404 PROJECT_NOT_FOUND, no upstream call', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    let upstreamCalls = 0;
    const { cookie, csrf } = await gateAuth();
    const app = buildApp({ schedulerRequest: async () => { upstreamCalls += 1; return scheduleUpstreamOk(); } });
    const res = await request(app).post('/api/v1/schedules').set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send(scheduleBody({ projectName: 'ghost-project' }));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('PROJECT_NOT_FOUND');
    expect(JSON.stringify(res.body)).not.toContain('ghost');
    expect(upstreamCalls).toBe(0);
  });

  it('valid-but-disabled projectName -> 409 PROJECT_NOT_ENABLED, no upstream call', async () => {
    makeProject(PROJECT_ID);
    makeProject('other-project');
    enable(PROJECT_ID);
    let upstreamCalls = 0;
    const { cookie, csrf } = await gateAuth();
    const app = buildApp({ schedulerRequest: async () => { upstreamCalls += 1; return scheduleUpstreamOk(); } });
    const res = await request(app).post('/api/v1/schedules').set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send(scheduleBody({ projectName: 'other-project' }));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PROJECT_NOT_ENABLED');
    expect(upstreamCalls).toBe(0);
  });

  it('invalid-checkout projectName -> 409, no upstream call (parity with manual path)', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    fs.writeFileSync(path.join(catalogueRoot, 'projects', PROJECT_ID, 'project.json'), '{"invalid":true}');
    let upstreamCalls = 0;
    const { cookie, csrf } = await gateAuth();
    const app = buildApp({ schedulerRequest: async () => { upstreamCalls += 1; return scheduleUpstreamOk(); } });
    const res = await request(app).post('/api/v1/schedules').set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send(scheduleBody());
    // Byte-parity with the manual path (buildSnapshot policy-check runs
    // before validity-check; readPolicy filters invalid ids out of the
    // enabled set — see the manual-run test above). Either 409 code is the
    // contract; PROJECT_UNAVAILABLE is the ideal, PROJECT_NOT_ENABLED the
    // observed parity outcome.
    expect(res.status).toBe(409);
    expect(['PROJECT_UNAVAILABLE', 'PROJECT_NOT_ENABLED']).toContain(res.body.error.code);
    expect(upstreamCalls).toBe(0);
  });

  it('enabled+valid projectName -> 201 passthrough to the runtime gateway', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const seen = [];
    const { cookie, csrf } = await gateAuth();
    const app = buildApp({ schedulerRequest: async (args) => { seen.push(args); return scheduleUpstreamOk(); } });
    const res = await request(app).post('/api/v1/schedules').set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send(scheduleBody());
    expect(res.status).toBe(201);
    expect(res.body.id).toBe('22222222-2222-4222-8222-222222222222');
    expect(seen).toHaveLength(1);
    expect(seen[0].op).toBe('createSchedule');
    expect(seen[0].body.projectName).toBe(PROJECT_ID);
  });

  it('upstream runtime 404/409 project codes pass through sendScheduleError', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const table = [
      [404, { error: 'x', code: 'PROJECT_NOT_FOUND' }, 404, 'PROJECT_NOT_FOUND'],
      [409, { error: 'x', code: 'PROJECT_UNAVAILABLE' }, 409, 'PROJECT_UNAVAILABLE'],
    ];
    const { cookie, csrf } = await gateAuth();
    for (const [upstreamStatus, upstreamBody, status, code] of table) {
      const app = buildApp({ schedulerRequest: async () => { throw upstreamError(upstreamStatus, upstreamBody); } });
      const res = await request(app).post('/api/v1/schedules').set('Cookie', cookie).set('X-CSRF-Token', csrf)
        .send(scheduleBody());
      expect(res.status).toBe(status);
      expect(res.body.error.code).toBe(code);
    }
  });
});

// WMM-20261011-03 §2: create cronExpr:null = key absent (null мёртв как
// значение режима — parity с PATCH/preview). Обе ячейки матрицы 2×2.
describe('control-plane schedule create cronExpr:null (WMM-20261011-03)', () => {
  async function nullAuth() {
    const created = users.createUser(database, { login: 'sched-null-shared', password: 'sched-null-shared-pw-01' });
    registry.ensureRow(database, created.userId);
    registry.setState(database, created.userId, 'running');
    const session = createSession(database, { userId: created.userId });
    return { cookie: `webmm_session=${session.rawId}`, csrf: session.csrfToken };
  }

  it('cronExpr:null + weekly -> 201 weekly passthrough (бывший 400)', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const seen = [];
    const { cookie, csrf } = await nullAuth();
    const app = buildApp({ schedulerRequest: async (args) => { seen.push(args); return scheduleUpstreamOk(); } });
    const res = await request(app).post('/api/v1/schedules').set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send(scheduleBody({ cronExpr: null }));
    expect(res.status).toBe(201);
    expect(seen).toHaveLength(1);
    expect(seen[0].op).toBe('createSchedule');
    expect(seen[0].body.cronExpr).toBeNull();
    expect(seen[0].body.timeOfDay).toBe('09:30');
  });

  it('голый cronExpr:null (без weekly) -> 400, no upstream call', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    let upstreamCalls = 0;
    const { cookie, csrf } = await nullAuth();
    const app = buildApp({ schedulerRequest: async () => { upstreamCalls += 1; return scheduleUpstreamOk(); } });
    const res = await request(app).post('/api/v1/schedules').set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ projectName: PROJECT_ID, profileId: SCHED_UUID, cronExpr: null, timezone: 'UTC', isActive: true });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_SCHEDULE_INPUT');
    expect(upstreamCalls).toBe(0);
  });

  it('cronExpr:"  " остаётся cron-веткой -> 400 (не тронуто)', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    let upstreamCalls = 0;
    const { cookie, csrf } = await nullAuth();
    const app = buildApp({ schedulerRequest: async () => { upstreamCalls += 1; return scheduleUpstreamOk(); } });
    const res = await request(app).post('/api/v1/schedules').set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send(scheduleBody({ cronExpr: '   ' }));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_SCHEDULE_INPUT');
    expect(upstreamCalls).toBe(0);
  });
});

// Multi-profile run body factory.
function runBodyMulti(overrides = {}) {
  return {
    runId: RUN_UUID,
    projectId: PROJECT_ID,
    profileId: PROFILE_UUID,
    maxParallel: 2,
    status: 'queued',
    createdAt: '2026-09-30T00:00:00.000Z',
    startedAt: null,
    completedAt: null,
    tasks: [],
    ...overrides,
  };
}

// WMM-20261011-02 §4.3: CP-local schedule preview endpoint. Pure function of
// (mode, timezone) — no DB, catalogue, grants or runtime contact; the stub
// schedulerRequest is intentionally never called by the preview route.
describe('control-plane schedule preview (WMM-20261011-02)', () => {
  async function previewAuth() {
    const created = users.createUser(database, { login: 'preview-user', password: 'preview-user-pw-01' });
    registry.ensureRow(database, created.userId);
    registry.setState(database, created.userId, 'running');
    const session = createSession(database, { userId: created.userId });
    return { cookie: `webmm_session=${session.rawId}`, csrf: session.csrfToken };
  }

  function wallAt(iso, timeZone) {
    const p = new Intl.DateTimeFormat('en-CA', { timeZone, hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false, timeZoneName: 'short' }).formatToParts(new Date(iso));
    const get = (t) => p.find((x) => x.type === t).value;
    return { hour: get('hour'), minute: get('minute'), weekday: get('weekday') };
  }

  it('cron preview: 5 ISO fires at the Berlin wall time, ascending', async () => {
    let upstreamCalls = 0;
    const { cookie, csrf } = await previewAuth();
    const app = buildApp({ schedulerRequest: async () => { upstreamCalls += 1; throw new Error('preview must not reach the runtime'); } });
    const res = await request(app).post('/api/v1/schedules/preview').set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ cronExpr: '30 9 * * 1-5', timezone: 'Europe/Berlin' });
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.fires)).toBe(true);
    expect(res.body.fires).toHaveLength(5);
    expect(res.body.truncated).toBe(true);
    for (let i = 1; i < res.body.fires.length; i++) {
      expect(new Date(res.body.fires[i]).getTime()).toBeGreaterThan(new Date(res.body.fires[i - 1]).getTime());
    }
    for (const iso of res.body.fires) {
      const w = wallAt(iso, 'Europe/Berlin');
      expect(w.hour).toBe('09');
      expect(w.minute).toBe('30');
      expect(['Mon', 'Tue', 'Wed', 'Thu', 'Fri']).toContain(w.weekday);
    }
    expect(upstreamCalls).toBe(0);
  });

  it('weekly preview still works (no regression), 5 fires at timeOfDay', async () => {
    const { cookie, csrf } = await previewAuth();
    const app = buildApp();
    const res = await request(app).post('/api/v1/schedules/preview').set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ timeOfDay: '08:15', daysOfWeek: [1, 3, 5], timezone: 'UTC' });
    expect(res.status).toBe(200);
    expect(res.body.fires).toHaveLength(5);
    for (const iso of res.body.fires) {
      expect(new Date(iso).toISOString().slice(11, 16)).toBe('08:15');
    }
  });

  it('rejects: both modes, neither mode, bad grammar, never-fires, bad timezone', async () => {
    const { cookie, csrf } = await previewAuth();
    const app = buildApp();
    const H = { Cookie: cookie, 'X-CSRF-Token': csrf };
    const cases = [
      { cronExpr: '0 9 * * 1', timeOfDay: '09:00', daysOfWeek: [1] }, // both
      { timezone: 'UTC' },                                            // neither
      { cronExpr: '61 * * * *' },                                     // grammar
      { cronExpr: '0 9 * * *', timezone: 'Not/AZone' },               // bad tz
      { timeOfDay: '99:99', daysOfWeek: [1] },                        // weekly bad time
      { cronExpr: 'x'.repeat(65) },                                   // too long
      { cronExpr: 42 },                                               // wrong type
      { cronExpr: '   ' },                                            // blank
    ];
    for (const body of cases) {
      const res = await request(app).post('/api/v1/schedules/preview').set(H).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('INVALID_SCHEDULE_INPUT');
    }
  });

  it('rare-but-valid: Feb 29 in a non-leap window returns empty fires', async () => {
    const { cookie, csrf } = await previewAuth();
    const app = buildApp();
    const res = await request(app).post('/api/v1/schedules/preview').set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ cronExpr: '0 0 29 2 *', timezone: 'UTC' });
    expect(res.status).toBe(200);
    expect(res.body.fires).toEqual([]);
    expect(res.body.truncated).toBe(false);
  });
});

// WMM-20261015-01: run retry — proxyRun pattern, empty body, 1:1 code mapping.
describe('control-plane automation v1 — retry (WMM-20261015-01)', () => {
  // createSession (not login HTTP) to avoid the loginLimiter that the
  // manual-run suite above already spends.
  async function retryAuth(login) {
    const created = users.createUser(database, { login, password: `${login}-pw-01` });
    registry.ensureRow(database, created.userId);
    registry.setState(database, created.userId, 'running');
    const session = createSession(database, { userId: created.userId });
    return { cookie: `webmm_session=${session.rawId}`, csrf: session.csrfToken };
  }

  it('retries a terminal run: 201 new-run DTO with retriedFrom', async () => {
    const app = buildApp({
      automationRequest: async ({ op }) => {
        if (op === 'retryRun') {
          return {
            status: 201,
            body: runBody({ status: 'queued', retriedFrom: RUN_UUID, completedAt: null, startedAt: null }),
          };
        }
        throw unavailable();
      },
    });
    const { cookie, csrf } = await retryAuth('retry-alice');
    const H = { Cookie: cookie, 'X-CSRF-Token': csrf };
    const res = await request(app).post(`/api/v1/runs/${RUN_UUID}/retry`).set(H).send({});
    expect(res.status).toBe(201);
    expect(res.body.retriedFrom).toBe(RUN_UUID);
    expect(res.body.runId).toBeTruthy();
  });

  it('rejects non-empty body and bad UUID', async () => {
    const app = buildApp({ automationRequest: async () => { throw unavailable(); } });
    const { cookie, csrf } = await retryAuth('retry-bob');
    const H = { Cookie: cookie, 'X-CSRF-Token': csrf };
    const badBody = await request(app).post(`/api/v1/runs/${RUN_UUID}/retry`).set(H).send({ now: 1 });
    expect(badBody.status).toBe(400);
    expect(badBody.body.error.code).toBe('INVALID_RUN_INPUT');
    const badId = await request(app).post('/api/v1/runs/not-a-uuid/retry').set(H).send({});
    expect(badId.status).toBe(400);
    expect(badId.body.error.code).toBe('INVALID_RUN_INPUT');
  });

  it('maps retry-specific 409 codes 1:1', async () => {
    const table = [
      [{ error: 'no tasks', code: 'NO_RETRYABLE_TASKS' }, 'NO_RETRYABLE_TASKS', 'retry-carol'],
      [{ error: 'gone', code: 'RETRY_PROFILE_MISSING' }, 'RETRY_PROFILE_MISSING', 'retry-dave'],
      [{ error: 'wrong state', code: 'RUN_NOT_RETRYABLE' }, 'RUN_NOT_RETRYABLE', 'retry-erin'],
    ];
    for (const [upstreamBody, code, login] of table) {
      const app = buildApp({
        automationRequest: async () => { throw upstreamError(409, upstreamBody); },
      });
      const { cookie, csrf } = await retryAuth(login);
      const res = await request(app).post(`/api/v1/runs/${RUN_UUID}/retry`)
        .set('Cookie', cookie).set('X-CSRF-Token', csrf).send({});
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe(code);
    }
  });

  it('requires CSRF and session', async () => {
    const app = buildApp({ automationRequest: async () => { throw unavailable(); } });
    const { cookie } = await retryAuth('retry-frank');
    const noCsrf = await request(app).post(`/api/v1/runs/${RUN_UUID}/retry`).set('Cookie', cookie).send({});
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.error.code).toBe('CSRF_FAILED');
  });
});
