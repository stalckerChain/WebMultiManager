import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const cpDb = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');
const registry = require('../../src/control-plane/registry.js');
const { createControlPlaneRouter } = require('../../src/control-plane/routes.js');

const MASTER_KEY = 'distribute-test-master-key-0123456789ab';
const OP_ID = '11111111-1111-4111-8111-111111111111';
const OP_ID_2 = '22222222-2222-4222-8222-222222222222';

let tmpDir;
let database;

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

function previewStartBody(overrides = {}) {
  return { operation_id: OP_ID, mode: 'used', profiles_count: 3, proxy_count: 10, parallel: 5, state: 'running', ...overrides };
}

function previewStatusBody(overrides = {}) {
  return {
    operation_id: OP_ID,
    mode: 'used',
    state: 'completed',
    checked_count: 10,
    working_count: 7,
    failed_count: 3,
    profiles_count: 3,
    proxy_count: 10,
    parallel: 5,
    truncated: false,
    updated_at: '2026-10-13T00:00:00.000Z',
    working_proxy_ids: [1, 3, 5, 7, 9, 11, 13],
    ...overrides,
  };
}

function buildApp({ distributeRequest } = {}) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/v1', createControlPlaneRouter({
    provisionerCall: async () => ({ runtimeId: 'rt-x', state: 'running' }),
    runtimeAuthKey: MASTER_KEY,
    runtimeRequest: async () => { throw unavailable(); },
    distributeRequest: distributeRequest || (async () => { throw unavailable(); }),
  }));
  return app;
}

function loginCookies(res) {
  return res.headers['set-cookie'][0].split(';')[0];
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-dist-'));
  process.env.WEBMM_CP_DB_PATH = path.join(tmpDir, 'cp.db');
  process.env.WEBMM_RUNTIME_AUTH_KEY = MASTER_KEY;
  database = cpDb.initControlPlaneDb();
  users.ensureBootstrapAdmin(database, {
    WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'admin',
    WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'supersecure-password-1',
  });
});

afterEach(() => {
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

describe('control-plane distribute API (WMM-20261013-02)', () => {
  it('unauthenticated and CSRF-less mutations deny before runtime contact', async () => {
    let called = 0;
    const app = buildApp({ distributeRequest: async () => { called += 1; return { status: 200, body: previewStartBody() }; } });
    expect((await request(app).get('/api/v1/proxies/distribute/preview/active')).status).toBe(401);
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const denied = await request(app).post('/api/v1/proxies/distribute/preview')
      .set('Cookie', alice.cookie).send({ mode: 'used' });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('CSRF_FAILED');
    expect(called).toBe(0);
  });

  it('preview start -> 202 passthrough; poll/active/stop round-trip allowlist DTOs', async () => {
    const seen = [];
    const app = buildApp({
      distributeRequest: async (call) => {
        seen.push(call);
        if (call.op === 'distributePreviewStart') return { status: 202, body: previewStartBody() };
        if (call.op === 'distributePreviewActive') return { status: 200, body: previewStatusBody({ state: 'running', working_proxy_ids: [] }) };
        if (call.op === 'distributePreviewStatus') return { status: 200, body: previewStatusBody() };
        if (call.op === 'distributePreviewStop') return { status: 200, body: previewStatusBody({ state: 'stopped' }) };
        if (call.op === 'distributeApply') return { status: 200, body: { assigned_profiles: 3, used_proxies: 7 } };
        throw unavailable();
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const start = await request(app).post('/api/v1/proxies/distribute/preview').set(H).send({ mode: 'used' });
    expect(start.status).toBe(202);
    expect(start.body).toEqual({
      operation_id: OP_ID, mode: 'used', profiles_count: 3, proxy_count: 10, parallel: 5, state: 'running',
    });
    const active = await request(app).get('/api/v1/proxies/distribute/preview/active').set('Cookie', alice.cookie);
    expect(active.status).toBe(200);
    expect(active.body.state).toBe('running');
    // running-снимок без working_proxy_ids
    expect('working_proxy_ids' in active.body).toBe(false);
    const poll = await request(app).get(`/api/v1/proxies/distribute/preview/${OP_ID}`).set('Cookie', alice.cookie);
    expect(poll.status).toBe(200);
    expect(poll.body.working_proxy_ids).toEqual([1, 3, 5, 7, 9, 11, 13]);
    expect(JSON.stringify(poll.body)).not.toContain('username');
    const stop = await request(app).post(`/api/v1/proxies/distribute/preview/${OP_ID}/stop`).set(H);
    expect(stop.status).toBe(200);
    expect(stop.body.state).toBe('stopped');
    const apply = await request(app).post('/api/v1/proxies/distribute').set(H).send({ mode: 'used', working_proxy_ids: [1, 3, 5] });
    expect(apply.status).toBe(200);
    expect(apply.body).toEqual({ assigned_profiles: 3, used_proxies: 7 });
    // Никакого user-ввода в upstream: op + server-derived host только.
    for (const call of seen) {
      expect(call.host).toMatch(/^runtime-/);
      expect(call).not.toHaveProperty('userId');
    }
  });

  it('rejects malformed mode, non-UUID operationId, unknown keys and query before runtime contact', async () => {
    let called = 0;
    const app = buildApp({ distributeRequest: async () => { called += 1; return { status: 200, body: previewStartBody() }; } });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const badMode = await request(app).post('/api/v1/proxies/distribute/preview').set(H).send({ mode: 'wrong' });
    expect(badMode.status).toBe(400);
    expect(badMode.body.error.code).toBe('INVALID_PROXY_INPUT');
    const unknownKey = await request(app).post('/api/v1/proxies/distribute/preview').set(H).send({ mode: 'used', extra: 1 });
    expect(unknownKey.status).toBe(400);
    for (const id of ['not-uuid', '11111111-1111-1111-8111-111111111111', '1%20']) {
      const res = await request(app).get(`/api/v1/proxies/distribute/preview/${id}`).set('Cookie', alice.cookie);
      expect(res.status, id).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PROXY_INPUT');
    }
    const query = await request(app).get('/api/v1/proxies/distribute/preview/active?x=1').set('Cookie', alice.cookie);
    expect(query.status).toBe(400);
    const badApply = await request(app).post('/api/v1/proxies/distribute').set(H).send({ mode: 'used', working_proxy_ids: [0] });
    expect(badApply.status).toBe(400);
    // Пустой список формально валиден для zod; 400 BAD_REQUEST за пустоту
    // приходит из runtime (subset-валидация legacy). Немотивированный
    // вызов runtime без нужды в тесте не делаем.
    expect(called).toBe(0);
  });

  it('409 upstream ALREADY_RUNNING -> 409 DISTRIBUTE_ALREADY_RUNNING + operation_id top-level', async () => {
    const app = buildApp({
      distributeRequest: async () => {
        throw upstreamError(409, { error: 'busy', code: 'ALREADY_RUNNING', operation_id: OP_ID_2 });
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const res = await request(app).post('/api/v1/proxies/distribute/preview').set(H).send({ mode: 'all' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DISTRIBUTE_ALREADY_RUNNING');
    // operation_id — топ-поле: GUI-интерсептор отбрасывает details.
    expect(res.body.operation_id).toBe(OP_ID_2);
  });

  it('404 upstream -> 404 DISTRIBUTE_NOT_FOUND; other upstream -> 503', async () => {
    const app = buildApp({
      distributeRequest: async (call) => {
        if (call.op === 'distributePreviewStatus') throw upstreamError(404, { code: 'NOT_FOUND' });
        throw upstreamError(500, { error: 'boom' });
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const poll = await request(app).get(`/api/v1/proxies/distribute/preview/${OP_ID}`).set('Cookie', alice.cookie);
    expect(poll.status).toBe(404);
    expect(poll.body.error.code).toBe('DISTRIBUTE_NOT_FOUND');
    const active = await request(app).get('/api/v1/proxies/distribute/preview/active').set('Cookie', alice.cookie);
    expect(active.status).toBe(503);
    expect(active.body.error.code).toBe('RUNTIME_UNAVAILABLE');
    const apply = await request(app).post('/api/v1/proxies/distribute').set(H).send({ mode: 'used', working_proxy_ids: [1] });
    expect(apply.status).toBe(503);
  });

  it('upstream 400 -> 400 INVALID_PROXY_INPUT (apply subset validation через runtime)', async () => {
    const app = buildApp({
      distributeRequest: async () => { throw upstreamError(400, { code: 'BAD_REQUEST' }); },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const res = await request(app).post('/api/v1/proxies/distribute').set(H).send({ mode: 'used', working_proxy_ids: [999] });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_PROXY_INPUT');
  });

  it('битый upstream apply (не-объект) -> 503 (review D: fail-closed, не «успех с нулями»)', async () => {
    const app = buildApp({
      distributeRequest: async () => ({ status: 200, body: 'garbage' }),
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const res = await request(app).post('/api/v1/proxies/distribute').set(H).send({ mode: 'used', working_proxy_ids: [1] });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('RUNTIME_UNAVAILABLE');
  });

  it('409 с невалидным operation_id -> поле дропнуто (review E)', async () => {
    const app = buildApp({
      distributeRequest: async () => {
        throw upstreamError(409, { code: 'ALREADY_RUNNING', operation_id: 'not-a-uuid' });
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const res = await request(app).post('/api/v1/proxies/distribute/preview').set(H).send({ mode: 'used' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DISTRIBUTE_ALREADY_RUNNING');
    expect(res.body.operation_id).toBeUndefined();
  });

  it('malformed upstream DTO -> 503 (сериализатор не пропускает мусор)', async () => {
    const app = buildApp({
      distributeRequest: async () => ({ status: 200, body: { operation_id: 'not-a-uuid' } }),
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const res = await request(app).post('/api/v1/proxies/distribute/preview').set(H).send({ mode: 'used' });
    expect(res.status).toBe(503);
  });

  it('non-running registry returns RUNTIME_NOT_READY without runtime contact', async () => {
    let called = 0;
    const app = buildApp({ distributeRequest: async () => { called += 1; return { status: 200, body: previewStartBody() }; } });
    users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const res = await request(app).get('/api/v1/proxies/distribute/preview/active').set('Cookie', loginCookies(login));
    expect(res.status).toBe(409);
    expect(called).toBe(0);
  });
});
