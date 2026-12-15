import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const cpDb = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');
const registry = require('../../src/control-plane/registry.js');
const { createControlPlaneRouter } = require('../../src/control-plane/routes.js');
const { createSession } = require('../../src/control-plane/sessions.js');

const MASTER_KEY = 'proxy-test-master-key-0123456789abcdef';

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

function buildApp({ runtimeRequest, ...routerOptions } = {}) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/v1', createControlPlaneRouter({
    provisionerCall: async () => ({ runtimeId: 'rt-x', state: 'running' }),
    runtimeAuthKey: MASTER_KEY,
    runtimeRequest: runtimeRequest || (async () => { throw unavailable(); }),
    ...routerOptions,
  }));
  return app;
}

function loginCookies(res) {
  return res.headers['set-cookie'][0].split(';')[0];
}

function proxyDto(overrides = {}) {
  return {
    id: 1, type: 'http', host: 'p.example', port: 8080,
    username: null, password: null, has_auth: false,
    is_active: true, created_at: '2026-09-26T00:00:00.000Z', updated_at: '2026-09-26T00:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-px-'));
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

describe('control-plane proxy catalogue', () => {
  it('unauthenticated reads and CSRF-less mutations deny before runtime contact', async () => {
    let called = 0;
    const app = buildApp({ runtimeRequest: async () => { called += 1; return { status: 200, body: [] }; } });
    expect((await request(app).get('/api/v1/proxies')).status).toBe(401);
    expect((await request(app).get('/api/v1/proxies/1')).status).toBe(401);
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const denied = await request(app).post('/api/v1/proxies')
      .set('Cookie', alice.cookie)
      .send({ type: 'http', host: 'h.example', port: 8080 });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('CSRF_FAILED');
    expect(called).toBe(0);
  });

  it('rejects malformed IDs, unknown keys, one-sided auth and query before runtime contact', async () => {
    let called = 0;
    const app = buildApp({ runtimeRequest: async () => { called += 1; return { status: 200, body: proxyDto() }; } });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    for (const id of ['0', '-1', '1.5', '01', '99999999999999999999', '1%20', '%2e%2e%2f1']) {
      const res = await request(app).get(`/api/v1/proxies/${id}`).set('Cookie', alice.cookie);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PROXY_INPUT');
    }
    expect((await request(app).get('/api/v1/proxies/1?x=1').set('Cookie', alice.cookie)).status).toBe(400);
    for (const body of [
      { type: 'http', host: 'h.example', port: 8080, username: 'only' },
      { type: 'http', host: 'h.example', port: 8080, username: '', password: 'x' },
      { type: 'http', host: 'h.example', port: 8080, rotation_url: 'http://x' },
      { type: 'ftp', host: 'h.example', port: 8080 },
      { type: 'http', host: 'http://h.example', port: 8080 },
    ]) {
      const res = await request(app).post('/api/v1/proxies').set(H).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PROXY_INPUT');
    }
    expect(called).toBe(0);
  });

  it('CRUD round-trips safe DTOs and maps stable errors', async () => {
    const seen = [];
    const app = buildApp({
      runtimeRequest: async (call) => {
        seen.push(call);
        if (call.op === 'listProxies') return { status: 200, body: [proxyDto()] };
        if (call.op === 'getProxy') return { status: 200, body: proxyDto({ id: call.proxyId }) };
        if (call.op === 'createProxy') return { status: 201, body: proxyDto({ id: 2, username: 'u', password: 'p', has_auth: true }) };
        if (call.op === 'updateProxy') return { status: 200, body: proxyDto({ id: call.proxyId, port: 9090 }) };
        if (call.op === 'deleteProxy') return { status: 204, body: null };
        throw unavailable();
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const list = await request(app).get('/api/v1/proxies').set('Cookie', alice.cookie);
    expect(list.status).toBe(200);
    expect(list.body[0]).toEqual(proxyDto());
    const single = await request(app).get('/api/v1/proxies/1').set('Cookie', alice.cookie);
    expect(single.status).toBe(200);
    expect(single.body.id).toBe(1);
    const created = await request(app).post('/api/v1/proxies').set(H)
      .send({ type: 'http', host: 'h.example', port: 8080, username: 'u', password: 'p' });
    expect(created.status).toBe(201);
    expect(created.body.has_auth).toBe(true);
    // Owner response carries the pair (rev3 §3.1); nothing cipher-related.
    expect(created.body.username).toBe('u');
    expect(created.body.password).toBe('p');
    expect('username_enc' in created.body).toBe(false);
    expect('proxy_rotation_url' in created.body).toBe(false);
    const updated = await request(app).put('/api/v1/proxies/1').set(H).send({ port: 9090 });
    expect(updated.status).toBe(200);
    expect(updated.body.port).toBe(9090);
    const deleted = await request(app).delete('/api/v1/proxies/1').set(H);
    expect(deleted.status).toBe(204);
    // Caller selects nothing: no user/host/port/path input reaches upstream.
    for (const call of seen) {
      expect(call.host).toMatch(/^runtime-/);
      expect(call).not.toHaveProperty('userId');
    }
    expect(seen.find((c) => c.op === 'getProxy').proxyId).toBe(1);
  });

  it('maps upstream 404/409/400 to stable codes without echo', async () => {
    const app = buildApp({
      runtimeRequest: async (call) => {
        if (call.op === 'getProxy') throw upstreamError(404, { code: 'PROXY_NOT_FOUND' });
        if (call.op === 'createProxy') throw upstreamError(409, { code: 'PROXY_DUPLICATE' });
        if (call.op === 'deleteProxy') throw upstreamError(409, { code: 'PROXY_IN_USE' });
        throw unavailable();
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    expect((await request(app).get('/api/v1/proxies/9').set('Cookie', alice.cookie)).body.error.code).toBe('PROXY_NOT_FOUND');
    const dup = await request(app).post('/api/v1/proxies').set(H).send({ type: 'http', host: 'dupe.example', port: 8080 });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('PROXY_DUPLICATE');
    expect(JSON.stringify(dup.body)).not.toContain('dupe.example');
    const inUse = await request(app).delete('/api/v1/proxies/9').set(H);
    expect(inUse.status).toBe(409);
    expect(inUse.body.error.code).toBe('PROXY_IN_USE');
  });

  it('two users stay isolated through their own runtime targets', async () => {
    const seen = [];
    const app = buildApp({
      runtimeRequest: async (call) => {
        seen.push(call);
        return { status: 200, body: [proxyDto({ id: call.host.length })] };
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const bob = await createRunningUser(app, 'bob', 'bob-secure-pw-02');
    const a = await request(app).get('/api/v1/proxies').set('Cookie', alice.cookie);
    const b = await request(app).get('/api/v1/proxies').set('Cookie', bob.cookie);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(seen[0].host).not.toBe(seen[1].host);
  });

  it('same numeric id in two runtimes never yields foreign rows', async () => {
    // Both runtimes AUTOINCREMENT from 1; the control plane routes strictly
    // by session, so each user only ever sees their own row content — even
    // for an identical numeric id. The stub distinguishes owners by the
    // server-derived per-user runtime alias, exactly like the real gateway.
    const seenHosts = [];
    const app = buildApp({
      runtimeRequest: async (call) => {
        if (call.op === 'getProxy') {
          seenHosts.push(call.host);
          const first = seenHosts[0];
          const mine = call.host === first;
          const tag = mine ? 'alice' : 'bob';
          return { status: 200, body: proxyDto({ id: 1, host: `${tag}-proxy.example`, username: `${tag}-u`, password: `${tag}-p`, has_auth: true }) };
        }
        throw unavailable();
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const bob = await createRunningUser(app, 'bob', 'bob-secure-pw-02');
    const a = await request(app).get('/api/v1/proxies/1').set('Cookie', alice.cookie);
    const b = await request(app).get('/api/v1/proxies/1').set('Cookie', bob.cookie);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(seenHosts[0]).not.toBe(seenHosts[1]);
    expect(a.body.username).toBe('alice-u');
    expect(a.body.password).toBe('alice-p');
    expect(b.body.username).toBe('bob-u');
    expect(b.body.password).toBe('bob-p');
    expect(a.body.host).not.toBe(b.body.host);
  });

  it('non-running registry returns RUNTIME_NOT_READY without runtime contact', async () => {
    let called = 0;
    const app = buildApp({ runtimeRequest: async () => { called += 1; return { status: 200, body: [] }; } });
    users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const cookie = loginCookies(login);
    expect((await request(app).get('/api/v1/proxies/1').set('Cookie', cookie)).status).toBe(409);
    expect(called).toBe(0);
  });
});

// WMM-20261207-03: check/import через CP поверх литерального gateway-allowlist
// на /api/internal/proxy-ops. Паттерны — CRUD-блок выше: session+CSRF до
// любого runtime-контакта, строгая валидация, allowlist-сериализация,
// стабильные коды ошибок без echo.
describe('control-plane proxy check/import', () => {
  it('check denies unauthenticated/CSRF-less calls before runtime contact', async () => {
    let called = 0;
    const app = buildApp({ runtimeRequest: async () => { called += 1; return { status: 200, body: { ok: true, ip: '1.1.1.1', timezone: null, error: null } }; } });
    expect((await request(app).post('/api/v1/proxies/1/check')).status).toBe(401);
    expect((await request(app).post('/api/v1/proxies/import').send({ text: 'h:8080' })).status).toBe(401);
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const noCsrf = await request(app).post('/api/v1/proxies/1/check').set('Cookie', alice.cookie);
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.error.code).toBe('CSRF_FAILED');
    const importNoCsrf = await request(app).post('/api/v1/proxies/import')
      .set('Cookie', alice.cookie).send({ text: 'h.example.com:8080' });
    expect(importNoCsrf.status).toBe(403);
    expect(called).toBe(0);
  });

  it('check validates id/query before runtime contact and forwards the op', async () => {
    const seen = [];
    const app = buildApp({
      runtimeRequest: async (call) => {
        seen.push(call);
        if (call.op === 'checkProxy') return { status: 200, body: { ok: true, ip: '1.2.3.4', timezone: 'UTC', error: null } };
        throw unavailable();
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    for (const id of ['0', '-1', '1.5', '01', '99999999999999999999']) {
      const res = await request(app).post(`/api/v1/proxies/${id}/check`).set(H);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PROXY_INPUT');
    }
    expect((await request(app).post('/api/v1/proxies/1/check?x=1').set(H)).status).toBe(400);
    expect(seen.length).toBe(0);

    const ok = await request(app).post('/api/v1/proxies/7/check').set(H);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true, ip: '1.2.3.4', timezone: 'UTC', error: null });
    expect(seen[0].op).toBe('checkProxy');
    expect(seen[0].proxyId).toBe(7);
    expect(seen[0].timeoutMs).toBe(45000);
  });

  it('check serializes allowlist only (no credentials/last_ip/rotation)', async () => {
    const app = buildApp({
      runtimeRequest: async (call) => {
        if (call.op === 'checkProxy') {
          return {
            status: 200,
            body: {
              ok: true, ip: '1.2.3.4', timezone: 'UTC', error: null,
              username: 'leak-u', password: 'leak-p', last_ip: '9.9.9.9',
              location: 'DE(Germany)', proxy_rotation_url: 'http://leak.example/r',
            },
          };
        }
        throw unavailable();
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).post('/api/v1/proxies/1/check')
      .set('Cookie', alice.cookie).set('x-csrf-token', alice.csrf);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['error', 'ip', 'ok', 'timezone']);
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('leak-u');
    expect(raw).not.toContain('leak-p');
    expect(raw).not.toContain('9.9.9.9');
    expect(raw).not.toContain('leak.example');
  });

  it('check maps upstream 404/400/502/timeout to stable codes', async () => {
    const app = buildApp({
      runtimeRequest: async (call) => {
        if (call.op === 'checkProxy') {
          if (call.proxyId === 404) throw upstreamError(404, { code: 'PROXY_NOT_FOUND' });
          if (call.proxyId === 400) throw upstreamError(400, { code: 'INVALID_PROXY_INPUT' });
          if (call.proxyId === 502) throw upstreamError(502, { code: 'PROXY_ROTATION_FAILED' });
          throw unavailable();
        }
        throw unavailable();
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const nf = await request(app).post('/api/v1/proxies/404/check').set(H);
    expect(nf.status).toBe(404);
    expect(nf.body.error.code).toBe('PROXY_NOT_FOUND');
    const bad = await request(app).post('/api/v1/proxies/400/check').set(H);
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_PROXY_INPUT');
    // Ротация/транспорт — 502, а не 503 (E2E-контракт TASK.md §8).
    const rot = await request(app).post('/api/v1/proxies/502/check').set(H);
    expect(rot.status).toBe(502);
    expect(rot.body.error.code).toBe('PROXY_CHECK_FAILED');
    const timeout = await request(app).post('/api/v1/proxies/9/check').set(H);
    expect(timeout.status).toBe(503);
    expect(timeout.body.error.code).toBe('RUNTIME_UNAVAILABLE');
  });

  it('dead proxy stays 200 ok:false (not an error status)', async () => {
    const app = buildApp({
      runtimeRequest: async () => ({ status: 200, body: { ok: false, ip: null, timezone: null, error: 'Proxy connection failed' } }),
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).post('/api/v1/proxies/1/check')
      .set('Cookie', alice.cookie).set('x-csrf-token', alice.csrf);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: false, ip: null, timezone: null, error: 'Proxy connection failed' });
  });

  it('import validates strictly, forwards the op and returns counters only', async () => {
    const seen = [];
    const app = buildApp({
      runtimeRequest: async (call) => {
        seen.push(call);
        if (call.op === 'importProxies') return { status: 201, body: { count: 2, duplicate_count: 1, proxies: [{ username: 'leak' }] } };
        throw unavailable();
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };

    for (const body of [
      {},
      { text: '' },
      { text: 'a'.repeat(100001) },
      { text: 'h:8080', mode: 'all' },
      { text: 42 },
      ['h:8080'],
    ]) {
      const res = await request(app).post('/api/v1/proxies/import').set(H).send(body);
      expect(res.status, JSON.stringify(body).slice(0, 40)).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PROXY_INPUT');
    }
    expect((await request(app).post('/api/v1/proxies/import?x=1').set(H).send({ text: 'h:8080' })).status).toBe(400);
    expect(seen.length).toBe(0);

    const ok = await request(app).post('/api/v1/proxies/import').set(H)
      .send({ text: 'a.example.com:8080\nb.example.com:8080' });
    expect(ok.status).toBe(201);
    expect(ok.body).toEqual({ count: 2, duplicate_count: 1 });
    // Никаких строк/credentials из upstream в ответе.
    expect(JSON.stringify(ok.body)).not.toContain('leak');
    expect(JSON.stringify(ok.body)).not.toContain('a.example.com');
    expect(seen[0].op).toBe('importProxies');
    expect(seen[0].timeoutMs).toBe(15000);
    expect(seen[0].body).toEqual({ text: 'a.example.com:8080\nb.example.com:8080' });
  });

  it('malformed upstream check/import serializations become RUNTIME_UNAVAILABLE', async () => {
    const app = buildApp({
      runtimeRequest: async (call) => {
        if (call.op === 'checkProxy') return { status: 200, body: { ok: 'yes' } };
        if (call.op === 'importProxies') return { status: 201, body: { count: -1, duplicate_count: 0 } };
        throw unavailable();
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const badCheck = await request(app).post('/api/v1/proxies/1/check').set(H);
    expect(badCheck.status).toBe(503);
    expect(badCheck.body.error.code).toBe('RUNTIME_UNAVAILABLE');
    const badImport = await request(app).post('/api/v1/proxies/import').set(H).send({ text: 'h:8080' });
    expect(badImport.status).toBe(503);
    expect(badImport.body.error.code).toBe('RUNTIME_UNAVAILABLE');
  });

  it('non-running registry denies check/import without runtime contact', async () => {
    let called = 0;
    const app = buildApp({ runtimeRequest: async () => { called += 1; return { status: 200, body: {} }; } });
    users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const H = { Cookie: loginCookies(login), 'x-csrf-token': login.body.csrfToken };
    expect((await request(app).post('/api/v1/proxies/1/check').set(H)).status).toBe(409);
    expect((await request(app).post('/api/v1/proxies/import').set(H).send({ text: 'h:8080' })).status).toBe(409);
    expect(called).toBe(0);
  });
});

// WMM-20261214-01: export text/JSON через CP поверх существующего
// listProxies — ни одного нового gateway-op/runtime-роута. Паттерны —
// CRUD-блок выше: session до runtime-контакта, запрет query, allowlist-
// тело, attachment + no-store, audit только {format, result} без
// credentials и тела ответа.
// loginLimiter (web-auth.js:96) — 20 логинов/15мин на IP, модульный
// синглтон: файл выше израсходовал почти весь бюджет. Сессия создаётся
// тем же примитивом, что и login-хендлер (задокументированный паттерн
// control-plane-automation-v1.test.js): requireSession всё ещё проверяет
// её как в production, auth-граница не ослабляется. Общий хелпер для
// export- и check-selected-блоков (WMM-20261215-01).
function exportSession(login = 'alice') {
  const created = users.createUser(database, { login, password: `${login}-secure-pw-01` });
  registry.ensureRow(database, created.userId);
  registry.setState(database, created.userId, 'running');
  const session = createSession(database, { userId: created.userId });
  return { cookie: `webmm_session=${session.rawId}`, csrf: session.csrfToken };
}

describe('control-plane proxy export', () => {
  it('denies unauthenticated and query-carrying export before runtime contact', async () => {
    let called = 0;
    const app = buildApp({ runtimeRequest: async () => { called += 1; return { status: 200, body: [] }; } });
    expect((await request(app).get('/api/v1/proxies/export/text')).status).toBe(401);
    expect((await request(app).get('/api/v1/proxies/export/json')).status).toBe(401);
    const alice = exportSession();
    for (const exportPath of ['/api/v1/proxies/export/text', '/api/v1/proxies/export/json']) {
      const res = await request(app).get(`${exportPath}?x=1`).set('Cookie', alice.cookie);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PROXY_INPUT');
    }
    // Оба негатива отсекаются до profileRequest.
    expect(called).toBe(0);
  });

  it('text export returns attachment text/plain without rotation/last_ip', async () => {
    const seen = [];
    const app = buildApp({
      runtimeRequest: async (call) => {
        seen.push(call);
        if (call.op === 'listProxies') {
          return {
            status: 200,
            body: [
              proxyDto({ id: 1, username: 'u1', password: 'p1', has_auth: true }),
              proxyDto({ id: 2, type: 'socks5', host: 'plain.example', port: 1080 }),
            ],
          };
        }
        throw unavailable();
      },
    });
    const alice = exportSession();
    const res = await request(app).get('/api/v1/proxies/export/text').set('Cookie', alice.cookie);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="webmm-proxies-\d{4}-\d{2}-\d{2}\.txt"$/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toBe('http://u1:p1@p.example:8080\nsocks5://plain.example:1080\n');
    expect(res.text).not.toContain('rotation');
    expect(res.text).not.toContain('last_ip');
    // Ровно один upstream-вызов — уже существующий listProxies.
    expect(seen).toHaveLength(1);
    expect(seen[0].op).toBe('listProxies');
  });

  it('json export returns exactly six keys per record and strips extras', async () => {
    const app = buildApp({
      runtimeRequest: async (call) => {
        if (call.op === 'listProxies') {
          return {
            status: 200,
            body: [proxyDto({
              id: 7, username: 'audit-u', password: 'audit-p', has_auth: true,
              last_ip: '9.9.9.9', location: 'DE(Germany)',
              proxy_rotation_url: 'http://leak.example/r',
            })],
          };
        }
        throw unavailable();
      },
    });
    const alice = exportSession();
    const res = await request(app).get('/api/v1/proxies/export/json').set('Cookie', alice.cookie);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="webmm-proxies-\d{4}-\d{2}-\d{2}\.json"$/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body).toHaveLength(1);
    expect(Object.keys(res.body[0])).toEqual(['type', 'host', 'port', 'username', 'password', 'is_active']);
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('9.9.9.9');
    expect(raw).not.toContain('leak.example');
    expect(raw).not.toContain('rotation');
    expect(raw).not.toContain('location');
    expect(raw).not.toContain('"id"');
  });

  it('empty catalogue exports as 200 with empty body / []', async () => {
    const app = buildApp({
      runtimeRequest: async (call) => {
        if (call.op === 'listProxies') return { status: 200, body: [] };
        throw unavailable();
      },
    });
    const alice = exportSession();
    const text = await request(app).get('/api/v1/proxies/export/text').set('Cookie', alice.cookie);
    expect(text.status).toBe(200);
    expect(text.text).toBe('');
    expect(text.headers['content-disposition']).toMatch(/\.txt"$/);
    const json = await request(app).get('/api/v1/proxies/export/json').set('Cookie', alice.cookie);
    expect(json.status).toBe(200);
    expect(json.body).toEqual([]);
    expect(json.headers['content-disposition']).toMatch(/\.json"$/);
  });

  it('malformed upstream and non-running registry map to stable codes', async () => {
    let called = 0;
    const app = buildApp({
      runtimeRequest: async (call) => {
        called += 1;
        if (call.op === 'listProxies') return { status: 200, body: { items: [] } };
        throw unavailable();
      },
    });
    const alice = exportSession();
    for (const exportPath of ['/api/v1/proxies/export/text', '/api/v1/proxies/export/json']) {
      const bad = await request(app).get(exportPath).set('Cookie', alice.cookie);
      expect(bad.status).toBe(503);
      expect(bad.body.error.code).toBe('RUNTIME_UNAVAILABLE');
    }
    // Незапущенный runtime — 409 до любого runtime-контакта (сессия снова
    // напрямую: лимит логинов не расходуется).
    const bob = users.createUser(database, { login: 'bob', password: 'bob-secure-pw-02' });
    const bobSession = createSession(database, { userId: bob.userId });
    const before = called;
    const notReady = await request(app).get('/api/v1/proxies/export/text').set('Cookie', `webmm_session=${bobSession.rawId}`);
    expect(notReady.status).toBe(409);
    expect(notReady.body.error.code).toBe('RUNTIME_NOT_READY');
    expect(called).toBe(before);
  });

  it('audit records proxy_export with format only — no credentials or body', async () => {
    const { logger } = require('../../src/logger');
    const app = buildApp({
      runtimeRequest: async (call) => {
        if (call.op === 'listProxies') {
          return { status: 200, body: [proxyDto({ username: 'audit-u', password: 'audit-p', has_auth: true })] };
        }
        throw unavailable();
      },
    });
    const alice = exportSession();
    const original = logger.info;
    const records = [];
    logger.info = function spy(obj, ...rest) {
      if (obj && obj.audit === 'proxy_export') records.push(obj);
      return original.call(this, obj, ...rest);
    };
    try {
      const ok = await request(app).get('/api/v1/proxies/export/text').set('Cookie', alice.cookie);
      expect(ok.status).toBe(200);
      const denied = await request(app).get('/api/v1/proxies/export/json?x=1').set('Cookie', alice.cookie);
      expect(denied.status).toBe(400);
    } finally {
      logger.info = original;
    }
    expect(records).toHaveLength(2);
    expect(records[0].result).toBe('ok');
    expect(records[0].gateway).toEqual({ format: 'text' });
    expect(records[1].result).toBe('invalid_input');
    expect(records[1].gateway).toEqual({ format: 'json' });
    const raw = JSON.stringify(records);
    expect(raw).not.toContain('audit-u');
    expect(raw).not.toContain('audit-p');
    expect(raw).not.toContain('p.example');
  });
});

// WMM-20261215-01: «Check selected» — CP fan-out на существующий gateway-op
// checkProxy (никаких новых op/runtime-роутов). Паттерны check/import/export
// блоков: негативы до profileContext и до любого runtime-контакта, allowlist-
// ответ, per-id ошибки не валят батч, инфраструктурный сбой — fail-closed 503,
// audit только со счётчиками.
describe('control-plane proxy check-selected', () => {
  const CHECK_PATH = '/api/v1/proxies/check-selected';

  function checkBody(overrides = {}) {
    return { ok: true, ip: '203.0.113.7', timezone: 'Europe/Berlin', ...overrides };
  }

  it('denies unauthenticated/CSRF-less/query/invalid bodies before runtime contact', async () => {
    let called = 0;
    const app = buildApp({ runtimeRequest: async () => { called += 1; return { status: 200, body: checkBody() }; } });
    expect((await request(app).post(CHECK_PATH).send({ proxy_ids: [1] })).status).toBe(401);
    const alice = exportSession();
    const noCsrf = await request(app).post(CHECK_PATH).set('Cookie', alice.cookie).send({ proxy_ids: [1] });
    expect(noCsrf.status).toBe(403);
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const query = await request(app).post(`${CHECK_PATH}?x=1`).set(H).send({ proxy_ids: [1] });
    expect(query.status).toBe(400);
    expect(query.body.error.code).toBe('INVALID_PROXY_INPUT');
    for (const body of [
      {},
      { proxy_ids: [] },
      { proxy_ids: Array.from({ length: 1001 }, (_, i) => i + 1) },
      { proxy_ids: [0] },
      { proxy_ids: [-1] },
      { proxy_ids: [1.5] },
      { proxy_ids: ['1'] },
      { proxy_ids: [2147483648] },
      { proxy_ids: [1], extra: true },
      { proxy_ids: [1], pad: 'x'.repeat(70000) },
    ]) {
      const res = await request(app).post(CHECK_PATH).set(H).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PROXY_INPUT');
    }
    // Все негативы отсекаются до profileRequest (FR1: до runtime-контакта).
    expect(called).toBe(0);
  });

  it('fans out to checkProxy and returns exact allowlist payload in input order', async () => {
    const seen = [];
    const app = buildApp({
      runtimeRequest: async (call) => {
        seen.push(call);
        if (call.op === 'checkProxy') {
          return {
            status: 200,
            body: checkBody({ extra: 'strip-me', last_ip: '9.9.9.9', proxy_rotation_url: 'http://leak.example/r' }),
          };
        }
        throw unavailable();
      },
    });
    const alice = exportSession();
    const res = await request(app).post(CHECK_PATH).set({ Cookie: alice.cookie, 'x-csrf-token': alice.csrf })
      .send({ proxy_ids: [3, 1, 2] });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(['results', 'selected_count', 'checked_count', 'ok_count', 'failed_count', 'truncated']);
    expect(res.body).toEqual({
      results: [3, 1, 2].map((id) => ({ id, ok: true, ip: '203.0.113.7', timezone: 'Europe/Berlin', error: null })),
      selected_count: 3,
      checked_count: 3,
      ok_count: 3,
      failed_count: 0,
      truncated: false,
    });
    // Уже существующий checkProxy, по одному вызову на id, с тем же таймаутом.
    expect(seen).toHaveLength(3);
    expect(seen.map((c) => c.proxyId).sort((a, b) => a - b)).toEqual([1, 2, 3]);
    for (const call of seen) {
      expect(call.op).toBe('checkProxy');
      expect(call.timeoutMs).toBe(45000);
      expect(call.host).toMatch(/^runtime-/);
    }
    // Allowlist: никаких last_ip/rotation/extra из upstream.
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('strip-me');
    expect(raw).not.toContain('9.9.9.9');
    expect(raw).not.toContain('leak.example');
  });

  it('deduplicates ids preserving first-occurrence order', async () => {
    const seen = [];
    const app = buildApp({
      runtimeRequest: async (call) => {
        seen.push(call.proxyId);
        return { status: 200, body: checkBody() };
      },
    });
    const alice = exportSession();
    const res = await request(app).post(CHECK_PATH).set({ Cookie: alice.cookie, 'x-csrf-token': alice.csrf })
      .send({ proxy_ids: [2, 2, 1, 2, 1] });
    expect(res.status).toBe(200);
    expect(res.body.selected_count).toBe(2);
    expect(res.body.results.map((r) => r.id)).toEqual([2, 1]);
    expect(seen.sort((a, b) => a - b)).toEqual([1, 2]);
  });

  it('maps per-id 404/502 into results without failing the batch', async () => {
    const app = buildApp({
      runtimeRequest: async (call) => {
        if (call.proxyId === 4) throw upstreamError(404, { code: 'PROXY_NOT_FOUND' });
        if (call.proxyId === 5) throw upstreamError(502, { code: 'PROXY_ROTATION_FAILED' });
        return { status: 200, body: checkBody() };
      },
    });
    const alice = exportSession();
    const res = await request(app).post(CHECK_PATH).set({ Cookie: alice.cookie, 'x-csrf-token': alice.csrf })
      .send({ proxy_ids: [4, 5, 6] });
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      { id: 4, ok: false, ip: null, timezone: null, error: 'PROXY_NOT_FOUND' },
      { id: 5, ok: false, ip: null, timezone: null, error: 'PROXY_ROTATION_FAILED' },
      { id: 6, ok: true, ip: '203.0.113.7', timezone: 'Europe/Berlin', error: null },
    ]);
    expect(res.body.checked_count).toBe(3);
    expect(res.body.ok_count).toBe(1);
    expect(res.body.failed_count).toBe(2);
    expect(res.body.truncated).toBe(false);
  });

  it('malformed body and transport failures fail closed with 503', async () => {
    const app = buildApp({
      runtimeRequest: async (call) => {
        if (call.proxyId === 1) return { status: 200, body: { ok: 'yes' } }; // malformed
        throw unavailable();
      },
    });
    const alice = exportSession();
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const malformed = await request(app).post(CHECK_PATH).set(H).send({ proxy_ids: [1] });
    expect(malformed.status).toBe(503);
    expect(malformed.body.error.code).toBe('RUNTIME_UNAVAILABLE');
    const transport = await request(app).post(CHECK_PATH).set(H).send({ proxy_ids: [2] });
    expect(transport.status).toBe(503);
    expect(transport.body.error.code).toBe('RUNTIME_UNAVAILABLE');
  });

  it('non-running registry returns RUNTIME_NOT_READY without runtime contact', async () => {
    let called = 0;
    const app = buildApp({ runtimeRequest: async () => { called += 1; return { status: 200, body: checkBody() }; } });
    const carol = users.createUser(database, { login: 'carol', password: 'carol-secure-pw-01' });
    const session = createSession(database, { userId: carol.userId });
    const res = await request(app).post(CHECK_PATH)
      .set({ Cookie: `webmm_session=${session.rawId}`, 'x-csrf-token': session.csrfToken })
      .send({ proxy_ids: [1] });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RUNTIME_NOT_READY');
    expect(called).toBe(0);
  });

  it('runs at most checkSelectedParallel probes concurrently', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const app = buildApp({
      checkSelectedParallel: 2,
      runtimeRequest: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return { status: 200, body: checkBody() };
      },
    });
    const alice = exportSession();
    const res = await request(app).post(CHECK_PATH).set({ Cookie: alice.cookie, 'x-csrf-token': alice.csrf })
      .send({ proxy_ids: [1, 2, 3, 4, 5, 6] });
    expect(res.status).toBe(200);
    expect(res.body.checked_count).toBe(6);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(2);
  });

  it('deadline exhaustion returns truncated tail without dispatching the rest', async () => {
    let called = 0;
    const app = buildApp({
      checkSelectedBudgetMs: 0,
      runtimeRequest: async () => { called += 1; return { status: 200, body: checkBody() }; },
    });
    const alice = exportSession();
    const res = await request(app).post(CHECK_PATH).set({ Cookie: alice.cookie, 'x-csrf-token': alice.csrf })
      .send({ proxy_ids: [1, 2, 3] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      results: [],
      selected_count: 3,
      checked_count: 0,
      ok_count: 0,
      failed_count: 0,
      truncated: true,
    });
    expect(called).toBe(0);
  });

  it('audit records proxy_check_selected with counters only — no ids or probes', async () => {
    const { logger } = require('../../src/logger');
    const app = buildApp({
      runtimeRequest: async () => ({ status: 200, body: checkBody({ ip: '198.51.100.9' }) }),
    });
    const alice = exportSession();
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const original = logger.info;
    const records = [];
    logger.info = function spy(obj, ...rest) {
      if (obj && obj.audit === 'proxy_check_selected') records.push(obj);
      return original.call(this, obj, ...rest);
    };
    try {
      const ok = await request(app).post(CHECK_PATH).set(H).send({ proxy_ids: [7, 8] });
      expect(ok.status).toBe(200);
      const denied = await request(app).post(CHECK_PATH).set(H).send({ proxy_ids: [] });
      expect(denied.status).toBe(400);
    } finally {
      logger.info = original;
    }
    expect(records).toHaveLength(2);
    expect(records[0].result).toBe('ok');
    expect(records[0].gateway).toEqual({ selected: 2, checked: 2, ok: 2, failed: 0, truncated: false });
    expect(Object.keys(records[0].gateway)).not.toContain('ids');
    expect(records[1].result).toBe('invalid_input');
    const raw = JSON.stringify(records);
    // Только счётчики: никаких ip/timezone/идентификаторов строк.
    expect(raw).not.toContain('198.51.100.9');
    expect(raw).not.toContain('Europe/Berlin');
    expect(raw).not.toContain('proxy_ids');
  });
});
