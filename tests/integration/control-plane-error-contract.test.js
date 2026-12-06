import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * WMM-20261011-04: control-plane error contract unification.
 *
 * Covers:
 * 1. INVALID_USER_INPUT (was generic INVALID_INPUT) at the four HTTP points:
 *    PATCH /auth/me (nothing to update), operator enable (userId required),
 *    operator PATCH user (nothing to update), setLimits (nothing to update
 *    through the operator PATCH catch list).
 * 2. sendRunError / sendScheduleError fallback: unknown LOCAL code -> 500
 *    INTERNAL_ERROR (both senders); unknown UPSTREAM code (RUNTIME_UPSTREAM)
 *    stays 503 RUNTIME_UNAVAILABLE.
 * 3. Catalogue-consistency spot-check: codes in the CP fallback map still
 *    answer with their declared status/message.
 */
const cpDb = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');
const registry = require('../../src/control-plane/registry.js');
const { createControlPlaneRouter } = require('../../src/control-plane/routes.js');
const { createSession } = require('../../src/control-plane/sessions.js');

const MASTER_KEY = 'error-contract-test-master-key-0123456789ab';
const PROFILE_UUID = '11111111-1111-4111-8111-111111111111';
const SCHED_UUID = '22222222-2222-4222-8222-222222222222';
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
  return {
    status: 201,
    body: {
      id: '33333333-3333-4333-8333-333333333333',
      projectName: PROJECT_ID,
      profileId: SCHED_UUID,
      timeOfDay: '09:30',
      daysOfWeek: [1, 3, 5],
      timezone: 'UTC',
      isActive: true,
      nextFireAt: null,
      lastFireAt: null,
      createdAt: '2026-10-10T00:00:00.000Z',
      updatedAt: '2026-10-10T00:00:00.000Z',
    },
  };
}

function runBody(overrides = {}) {
  return {
    runId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    projectId: PROJECT_ID,
    profileId: PROFILE_UUID,
    status: 'running',
    createdAt: '2026-09-30T00:00:00.000Z',
    startedAt: '2026-09-30T00:00:01.000Z',
    completedAt: null,
    ...overrides,
  };
}

function buildApp({ automationRequest, schedulerRequest } = {}) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  const gatedAutomation = async (args) => {
    if (args && args.op === 'countActiveRuns') return { status: 200, body: { active: 0 } };
    if (automationRequest) return automationRequest(args);
    return { status: 202, body: runBody() };
  };
  app.use('/api/v1', createControlPlaneRouter({
    provisionerCall: async () => ({ runtimeId: 'rt-x', state: 'running' }),
    runtimeAuthKey: MASTER_KEY,
    runtimeRequest: async () => ({ status: 200, body: {} }),
    automationRequest: gatedAutomation,
    schedulerRequest: schedulerRequest || (async () => scheduleUpstreamOk()),
    catalogue: { catalogueRoot, policyPath },
  }));
  return app;
}

function loginCookies(res) {
  return res.headers['set-cookie'][0].split(';')[0];
}

async function sessionFor(login, password) {
  const created = users.createUser(database, { login, password });
  registry.ensureRow(database, created.userId);
  registry.setState(database, created.userId, 'running');
  const session = createSession(database, { userId: created.userId });
  return { userId: created.userId, cookie: `webmm_session=${session.rawId}`, csrf: session.csrfToken };
}

beforeEach(() => {
  // Хостовый load-gate (WMM-20261007-01) читает реальные loadavg/freemem:
  // при параллельном прогоне suite gate закрывается и POST /runs отвечает
  // 503 DISPATCH_PAUSED_OVERLOAD вместо контрактных статусов/кодов.
  vi.spyOn(os, 'loadavg').mockReturnValue([0, 0, 0]);
  vi.spyOn(os, 'freemem').mockReturnValue(Number.MAX_SAFE_INTEGER);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-ec-'));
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

describe('WMM-20261011-04: INVALID_USER_INPUT at the four HTTP points', () => {
  it('PATCH /auth/me with {} -> 400 INVALID_USER_INPUT', async () => {
    const app = buildApp();
    const { cookie, csrf } = await sessionFor('alice', 'alice-secure-pw-01');
    const res = await request(app).patch('/api/v1/auth/me')
      .set('Cookie', cookie).set('X-CSRF-Token', csrf).send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toEqual({ code: 'INVALID_USER_INPUT', message: 'Nothing to update' });
  });

  it('operator enable without userId -> 400 INVALID_USER_INPUT', async () => {
    const app = buildApp();
    const admin = await request(app).post('/api/v1/auth/login')
      .send({ login: 'admin', password: 'supersecure-password-1' });
    const res = await request(app).post('/api/v1/operator/users')
      .set('Cookie', loginCookies(admin)).set('x-csrf-token', admin.body.csrfToken)
      .send({ action: 'enable' });
    expect(res.status).toBe(400);
    expect(res.body.error).toEqual({ code: 'INVALID_USER_INPUT', message: 'userId is required' });
  });

  it('operator PATCH user with {} -> 400 INVALID_USER_INPUT', async () => {
    const app = buildApp();
    const admin = await request(app).post('/api/v1/auth/login')
      .send({ login: 'admin', password: 'supersecure-password-1' });
    const bob = users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    const res = await request(app).patch(`/api/v1/operator/users/${bob.userId}`)
      .set('Cookie', loginCookies(admin)).set('x-csrf-token', admin.body.csrfToken).send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toEqual({ code: 'INVALID_USER_INPUT', message: 'Nothing to update' });
  });

  it('setLimits without limits -> throws INVALID_USER_INPUT (domain layer)', () => {
    // The operator PATCH route only calls setLimits when at least one limit
    // is defined, so the 400 path through the :2046 catch list is defense in
    // depth; the domain error itself is covered here.
    const bob = users.createUser(database, { login: 'nolimits', password: 'nolimits-secure-pw-01' });
    let thrown;
    try {
      users.setLimits(database, { userId: bob.userId });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeTruthy();
    expect(thrown.code).toBe('INVALID_USER_INPUT');
    expect(thrown.message).toBe('Nothing to update');
  });
});

describe('WMM-20261011-04: unknown local code -> 500 INTERNAL_ERROR (both senders)', () => {
  it('sendRunError: synthetic unknown local code -> 500 INTERNAL_ERROR', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const app = buildApp({
      automationRequest: async () => {
        throw Object.assign(new Error('server bug'), { code: 'SOME_UNKNOWN_LOCAL_CODE' });
      },
    });
    const { cookie, csrf } = await sessionFor('runbot', 'runbot-secure-pw-01');
    const res = await request(app).post('/api/v1/runs')
      .set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ projectId: PROJECT_ID, profileId: PROFILE_UUID });
    expect(res.status).toBe(500);
    expect(res.body.error).toEqual({ code: 'INTERNAL_ERROR', message: 'Internal error' });
  });

  it('sendScheduleError: synthetic unknown local code -> 500 INTERNAL_ERROR', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const app = buildApp({
      schedulerRequest: async () => {
        throw Object.assign(new Error('server bug'), { code: 'SOME_UNKNOWN_LOCAL_CODE' });
      },
    });
    const { cookie, csrf } = await sessionFor('schedbot', 'schedbot-secure-pw-01');
    const res = await request(app).post('/api/v1/schedules')
      .set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send(scheduleBody());
    expect(res.status).toBe(500);
    expect(res.body.error).toEqual({ code: 'INTERNAL_ERROR', message: 'Internal error' });
  });

  it('RUNTIME_UNAVAILABLE (explicit local code) stays 503 with its message', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const app = buildApp({
      automationRequest: async () => {
        throw Object.assign(new Error('timeout'), { code: 'RUNTIME_UNAVAILABLE' });
      },
    });
    const { cookie, csrf } = await sessionFor('genuine503', 'genuine503-pw-01');
    const res = await request(app).post('/api/v1/runs')
      .set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ projectId: PROJECT_ID, profileId: PROFILE_UUID });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('RUNTIME_UNAVAILABLE');
    expect(res.body.error.message).toBe('Runtime service is unavailable');
  });

  it('unknown UPSTREAM code (RUNTIME_UPSTREAM, unhandled status) stays 503', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const app = buildApp({
      automationRequest: async () => {
        throw upstreamError(502, { error: 'weird', code: 'UNKNOWN_UPSTREAM' });
      },
    });
    const { cookie, csrf } = await sessionFor('upstreambot', 'upstreambot-pw-01');
    const res = await request(app).post('/api/v1/runs')
      .set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ projectId: PROJECT_ID, profileId: PROFILE_UUID });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('RUNTIME_UNAVAILABLE');
  });

  it('unknown UPSTREAM code through sendScheduleError stays 503', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const app = buildApp({
      schedulerRequest: async () => {
        throw upstreamError(502, { error: 'weird', code: 'UNKNOWN_UPSTREAM' });
      },
    });
    const { cookie, csrf } = await sessionFor('upschedbot', 'upschedbot-pw-01');
    const res = await request(app).post('/api/v1/schedules')
      .set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send(scheduleBody());
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('RUNTIME_UNAVAILABLE');
  });
});

describe('WMM-20261011-04: genuine paths unchanged (map spot-check)', () => {
  it('known map codes answer with declared status/message', async () => {
    makeProject(PROJECT_ID);
    enable(PROJECT_ID);
    const cases = [
      ['INVALID_RUN_INPUT', 400, 'Invalid run input'],
      ['PROJECT_NOT_FOUND', 404, 'Project not found'],
      ['PROFILE_BUSY', 409, 'Profile is busy'],
      ['RUN_NOT_FOUND', 404, 'Run not found'],
      ['RUN_LOG_UNAVAILABLE', 503, 'Run log is unavailable'],
    ];
    for (const [code, status, message] of cases) {
      const app = buildApp({
        automationRequest: async () => {
          throw Object.assign(new Error('mapped'), { code });
        },
      });
      const { cookie, csrf } = await sessionFor(`map-${code}`, `map-${code}-pw-01`);
      const res = await request(app).post('/api/v1/runs')
        .set('Cookie', cookie).set('X-CSRF-Token', csrf)
        .send({ projectId: PROJECT_ID, profileId: PROFILE_UUID });
      expect(res.status, code).toBe(status);
      expect(res.body.error, code).toEqual({ code, message });
    }
  });
});

// WMM-20261013-02: новые коды distribute-среза в каталоге ошибок CP.
// 409 несёт operation_id топ-полем (GUI не читает details); 404 и 400
// маппятся в стабильные коды; прочее — fallback 503.
describe('WMM-20261013-02: distribute error codes in the CP catalogue', () => {
  const OP_ID = '11111111-1111-4111-8111-111111111111';

  function buildDistributeApp(upstream) {
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/v1', createControlPlaneRouter({
      provisionerCall: async () => ({ runtimeId: 'rt-x', state: 'running' }),
      runtimeAuthKey: MASTER_KEY,
      runtimeRequest: async () => ({ status: 200, body: {} }),
      distributeRequest: async () => {
        if (typeof upstream === 'function') return upstream();
        throw upstream;
      },
    }));
    return app;
  }

  it('ALREADY_RUNNING (409) -> 409 DISTRIBUTE_ALREADY_RUNNING + top-level operation_id', async () => {
    const app = buildDistributeApp(() => { throw upstreamError(409, { code: 'ALREADY_RUNNING', operation_id: OP_ID }); });
    const { cookie, csrf } = await sessionFor('dist-busy', 'dist-busy-pw-01');
    const res = await request(app).post('/api/v1/proxies/distribute/preview')
      .set('Cookie', cookie).set('X-CSRF-Token', csrf).send({ mode: 'used' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DISTRIBUTE_ALREADY_RUNNING');
    expect(res.body.operation_id).toBe(OP_ID);
  });

  it('NOT_FOUND/NO_DATA (404) -> 404 DISTRIBUTE_NOT_FOUND', async () => {
    for (const code of ['NOT_FOUND', 'NO_DATA']) {
      const app = buildDistributeApp(() => { throw upstreamError(404, { code }); });
      const { cookie } = await sessionFor(`dist-nf-${code}`, `dist-nf-${code}-pw-01`);
      const res = await request(app).get(`/api/v1/proxies/distribute/preview/${OP_ID}`).set('Cookie', cookie);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('DISTRIBUTE_NOT_FOUND');
    }
  });

  it('BAD_REQUEST (400) -> 400 INVALID_PROXY_INPUT', async () => {
    const app = buildDistributeApp(() => { throw upstreamError(400, { code: 'BAD_REQUEST' }); });
    const { cookie, csrf } = await sessionFor('dist-400', 'dist-400-pw-01');
    const res = await request(app).post('/api/v1/proxies/distribute')
      .set('Cookie', cookie).set('X-CSRF-Token', csrf).send({ mode: 'used', working_proxy_ids: [1] });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_PROXY_INPUT');
  });

  it('неизвестный upstream (500) -> 503 RUNTIME_UNAVAILABLE (fallback)', async () => {
    const app = buildDistributeApp(() => { throw upstreamError(500, { error: 'boom' }); });
    const { cookie, csrf } = await sessionFor('dist-500', 'dist-500-pw-01');
    const res = await request(app).post('/api/v1/proxies/distribute/preview')
      .set('Cookie', cookie).set('X-CSRF-Token', csrf).send({ mode: 'used' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('RUNTIME_UNAVAILABLE');
  });
});

// WMM-20261013-03: код EMAIL_ALREADY_ASSIGNED в каталоге ошибок CP.
// Маппинг целиком покрыт в control-plane-profiles.test.js; здесь — сторож
// каталога: код и allowlist-details доезжают через gateway, кривые details
// не проходят (поле дропается, код цел).
describe('WMM-20261013-03: EMAIL_ALREADY_ASSIGNED in the CP catalogue', () => {
  const OWNER_ID = '22222222-2222-4222-8222-222222222222';

  function buildProfileApp(upstreamBody) {
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/v1', createControlPlaneRouter({
      provisionerCall: async () => ({ runtimeId: 'rt-x', state: 'running' }),
      runtimeAuthKey: MASTER_KEY,
      runtimeRequest: async (call) => {
        if (call.op === 'listProfiles') return { status: 200, body: [] }; // quota: used=0
        if (call.op === 'createProfile') throw upstreamError(409, upstreamBody);
        return { status: 200, body: {} };
      },
    }));
    return app;
  }

  it('409 + валидные details -> 409 EMAIL_ALREADY_ASSIGNED с allowlist-details', async () => {
    const app = buildProfileApp({
      error: {
        code: 'EMAIL_ALREADY_ASSIGNED',
        message: 'dup',
        details: { email: 'dup@example.com', owner: { id: OWNER_ID, name: 'Owner Bob' } },
      },
    });
    const { cookie, csrf } = await sessionFor('email-ok', 'email-ok-pw-01');
    const res = await request(app).post('/api/v1/profiles')
      .set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ name: 'P', platform: 'windows', timezone: 'UTC', email: 'dup@example.com' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EMAIL_ALREADY_ASSIGNED');
    expect(res.body.error.details).toEqual({ email: 'dup@example.com', owner: { id: OWNER_ID, name: 'Owner Bob' } });
  });

  it('409 + кривые details -> код цел, поле details дропнуто', async () => {
    const app = buildProfileApp({
      error: {
        code: 'EMAIL_ALREADY_ASSIGNED',
        message: 'dup',
        details: { email: 42, owner: { id: ['x'], name: '  ' }, secret: 'leak' },
      },
    });
    const { cookie, csrf } = await sessionFor('email-bad', 'email-bad-pw-01');
    const res = await request(app).post('/api/v1/profiles')
      .set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .send({ name: 'P', platform: 'windows', timezone: 'UTC', email: 'dup@example.com' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EMAIL_ALREADY_ASSIGNED');
    expect(res.body.error.details).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });
});
