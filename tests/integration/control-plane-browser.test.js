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

const MASTER_KEY = 'browser-test-master-key-0123456789abcdef';
const PROFILE_UUID = '11111111-1111-4111-8111-111111111111';
const BOB_UUID = '22222222-2222-4222-8222-222222222222';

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

function safeDto(overrides = {}) {
  return {
    profile_id: PROFILE_UUID,
    browser_instance_id: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
    state: 'running',
    updated_at: '2026-09-23T00:00:00.000Z',
    ...overrides,
  };
}

function buildApp({ browserRequest } = {}) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/v1', createControlPlaneRouter({
    provisionerCall: async () => ({ runtimeId: 'rt-x', state: 'running' }),
    runtimeAuthKey: MASTER_KEY,
    runtimeRequest: async () => ({ status: 200, body: [] }),
    browserRequest: browserRequest || (async () => { throw unavailable(); }),
  }));
  return app;
}

function loginCookies(res) {
  return res.headers['set-cookie'][0].split(';')[0];
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-br-'));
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

describe('control-plane browser lifecycle slice', () => {
  it('issues an exact hash-only stream ticket only for the session owner running browser', async () => {
    const app = buildApp({
      browserRequest: async ({ op }) => {
        expect(op).toBe('browserStatus');
        return { status: 200, body: safeDto() };
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app)
      .post(`/api/v1/profiles/${PROFILE_UUID}/browser/stream-ticket`)
      .set('Cookie', alice.cookie)
      .set('X-CSRF-Token', alice.csrf)
      .send({});
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      browserInstanceId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      expiresAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      wsPath: '/api/v1/browser-stream',
      protocol: expect.stringMatching(/^webmm\.stream\.[A-Za-z0-9_-]{43}$/),
    });
    const row = database.prepare('SELECT * FROM cp_stream_tickets').get();
    expect(row.token_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(row)).not.toContain(res.body.protocol);
  });

  it('rejects stream tickets before upstream on missing CSRF, query, or non-empty body', async () => {
    let called = 0;
    const app = buildApp({ browserRequest: async () => { called += 1; return { status: 200, body: safeDto() }; } });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const base = `/api/v1/profiles/${PROFILE_UUID}/browser/stream-ticket`;
    expect((await request(app).post(base).set('Cookie', alice.cookie).send({})).status).toBe(403);
    expect((await request(app).post(`${base}?x=1`).set('Cookie', alice.cookie).set('X-CSRF-Token', alice.csrf).send({})).status).toBe(400);
    expect((await request(app).post(base).set('Cookie', alice.cookie).set('X-CSRF-Token', alice.csrf).send({ x: 1 })).status).toBe(400);
    expect(called).toBe(0);
  });

  it('returns BROWSER_NOT_RUNNING without creating a ticket', async () => {
    const app = buildApp({ browserRequest: async () => ({ status: 200, body: safeDto({ state: 'stopped', browser_instance_id: null }) }) });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app)
      .post(`/api/v1/profiles/${PROFILE_UUID}/browser/stream-ticket`)
      .set('Cookie', alice.cookie)
      .set('X-CSRF-Token', alice.csrf)
      .send({});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('BROWSER_NOT_RUNNING');
    expect(database.prepare('SELECT COUNT(*) AS count FROM cp_stream_tickets').get().count).toBe(0);
  });

  it('requires a valid session and performs no upstream call without one', async () => {
    let called = 0;
    const app = buildApp({ browserRequest: async () => { called += 1; return { status: 200, body: safeDto() }; } });
    const res = await request(app).get(`/api/v1/profiles/${PROFILE_UUID}/browser/status`);
    expect(res.status).toBe(401);
    expect(called).toBe(0);
  });

  it('mutations require CSRF before any upstream contact', async () => {
    let called = 0;
    const app = buildApp({ browserRequest: async () => { called += 1; return { status: 200, body: safeDto() }; } });
    const { cookie } = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).post(`/api/v1/profiles/${PROFILE_UUID}/browser/start`).set('Cookie', cookie).send({});
    expect(res.status).toBe(403);
    expect(called).toBe(0);
  });

  it('not-running registry returns RUNTIME_NOT_READY with no upstream call and no auto-ensure', async () => {
    let called = 0;
    const app = buildApp({ browserRequest: async () => { called += 1; return { status: 200, body: safeDto() }; } });
    const created = users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    registry.ensureRow(database, created.userId);
    registry.setState(database, created.userId, 'starting');
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'bob', password: 'bob-secure-pw-01' });
    const cookie = loginCookies(login);
    for (const r of [
      await request(app).get(`/api/v1/profiles/${PROFILE_UUID}/browser/status`).set('Cookie', cookie),
      await request(app).post(`/api/v1/profiles/${PROFILE_UUID}/browser/start`).set('Cookie', cookie).set('X-CSRF-Token', login.body.csrfToken).send({}),
      await request(app).post(`/api/v1/profiles/${PROFILE_UUID}/browser/stop`).set('Cookie', cookie).set('X-CSRF-Token', login.body.csrfToken).send({}),
    ]) {
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('RUNTIME_NOT_READY');
    }
    expect(called).toBe(0);
  });

  it('start/stop/status route to exactly their literal runtime method/path with derived bearer only', async () => {
    const seen = [];
    const app = buildApp({
      browserRequest: async (args) => {
        seen.push(args);
        return { status: 200, body: safeDto() };
      },
    });
    const { cookie, csrf } = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const { runtimeAliasForUser } = require('../../src/control-plane/user-ids.js');
    const { deriveRuntimeApiToken } = require('../../src/runtime-auth.js');
    const me = users.getUserByLoginNorm(database, 'alice');
    const expectedBearer = deriveRuntimeApiToken(me.user_id, MASTER_KEY);
    const expectedHost = runtimeAliasForUser(me.user_id);

    await request(app).post(`/api/v1/profiles/${PROFILE_UUID}/browser/start`).set('Cookie', cookie).set('X-CSRF-Token', csrf).send({});
    await request(app).post(`/api/v1/profiles/${PROFILE_UUID}/browser/stop`).set('Cookie', cookie).set('X-CSRF-Token', csrf).send({});
    await request(app).get(`/api/v1/profiles/${PROFILE_UUID}/browser/status`).set('Cookie', cookie);

    // Stop obtains the active instance ID first so it can revoke only that
    // instance's stream tickets/viewers after a successful lifecycle stop.
    expect(seen.map((s) => s.op)).toEqual(['browserStart', 'browserStatus', 'browserStop', 'browserStatus']);
    const { RUNTIME_BROWSER_START_TIMEOUT_MS, RUNTIME_BROWSER_STOP_TIMEOUT_MS } = require('../../src/control-plane/runtime-gateway.js');
    const expectedTimeout = { browserStart: RUNTIME_BROWSER_START_TIMEOUT_MS, browserStop: RUNTIME_BROWSER_STOP_TIMEOUT_MS, browserStatus: undefined };
    for (const s of seen) {
      expect(s.bearerToken).toBe(expectedBearer);
      expect(s.host).toBe(expectedHost);
      expect(s.profileId).toBe(PROFILE_UUID);
      // Only derived bearer/host + literal op/profileId/body/timeout shape reaches upstream.
      expect(Object.keys(s).sort()).toEqual(s.op === 'browserStatus'
        ? ['bearerToken', 'host', 'op', 'profileId'].sort()
        : ['bearerToken', 'body', 'host', 'op', 'profileId', 'timeoutMs'].sort());
      if (s.body !== undefined) expect(s.body).toEqual({});
      expect(s.timeoutMs).toBe(expectedTimeout[s.op]);
    }
  });

  it('injection via URL/query/body/header cannot alter the upstream target', async () => {
    const seen = [];
    const app = buildApp({
      browserRequest: async (args) => {
        seen.push(args);
        return { status: 200, body: safeDto() };
      },
    });
    const { cookie, csrf } = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    // Path traversal / absolute URL as profileId.
    const evil = await request(app).get('/api/v1/profiles/..%2F..%2Fetc%2Fpasswd/browser/status').set('Cookie', cookie);
    expect(evil.status).toBe(400);
    expect(evil.body.error.code).toBe('INVALID_BROWSER_INPUT');
    // Query smuggling.
    const q = await request(app).get(`/api/v1/profiles/${PROFILE_UUID}/browser/status?host=evil&path=/x`).set('Cookie', cookie);
    expect(q.status).toBe(400);
    expect(q.body.error.code).toBe('INVALID_BROWSER_INPUT');
    // Body smuggling on start.
    const b = await request(app).post(`/api/v1/profiles/${PROFILE_UUID}/browser/start`).set('Cookie', cookie).set('X-CSRF-Token', csrf)
      .set('X-Forwarded-Host', 'evil').set('Host', 'evil')
      .send({ host: 'evil', profileId: BOB_UUID, token: 'x', path: '/evil', method: 'DELETE' });
    expect(b.status).toBe(400);
    expect(b.body.error.code).toBe('INVALID_BROWSER_INPUT');
    expect(seen).toHaveLength(0);
  });

  it('maps upstream errors to stable public codes without relaying bodies', async () => {
    const cases = [
      [{ status: 404, body: { code: 'PROFILE_NOT_FOUND' } }, 404, 'PROFILE_NOT_FOUND'],
      [{ status: 409, body: { code: 'PROFILE_BUSY' } }, 409, 'PROFILE_BUSY'],
      [{ status: 409, body: { code: 'BROWSER_START_REJECTED' } }, 409, 'BROWSER_START_REJECTED'],
      [{ status: 502, body: { code: 'BROWSER_START_FAILED' } }, 503, 'BROWSER_START_FAILED'],
    ];
    for (const [body, http, code] of cases) {
      const app = buildApp({ browserRequest: async () => { throw upstreamError(body.status, body.body); } });
      const { cookie, csrf } = await createRunningUser(app, `u${http}${code}`, `pw-01-secure-${http}${code.length}`);
      const res = await request(app).post(`/api/v1/profiles/${PROFILE_UUID}/browser/start`).set('Cookie', cookie).set('X-CSRF-Token', csrf).send({});
      expect(res.status).toBe(http);
      expect(res.body).toEqual({ error: expect.objectContaining({ code }) });
    }
    // Malformed/oversized upstream => RUNTIME_UNAVAILABLE with no leak.
    const bad = buildApp({ browserRequest: async () => ({ status: 200, body: { profile_id: PROFILE_UUID, state: 'running', browser_instance_id: 'x', updated_at: 'now', cdpEndpoint: 'http://127.0.0.1:1', token: 'sekret' } }) });
    const { cookie, csrf } = await createRunningUser(bad, 'mallory', 'mallory-secure-pw-01');
    const res = await request(bad).get(`/api/v1/profiles/${PROFILE_UUID}/browser/status`).set('Cookie', cookie);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('RUNTIME_UNAVAILABLE');
    expect(JSON.stringify(res.body)).not.toContain('127.0.0.1');
    expect(JSON.stringify(res.body)).not.toContain('sekret');
  });

  it('serializer redacts internals and keeps only the safe DTO', async () => {
    const { serializeBrowserStatus } = require('../../src/control-plane/browser-serializers.js');
    expect(serializeBrowserStatus(safeDto())).toEqual(safeDto());
    expect(serializeBrowserStatus({ ...safeDto(), cdpEndpoint: 'http://127.0.0.1:1', token: 't', failure: { code: 'X', message: 'raw' } }))
      .toEqual(safeDto());
    expect(serializeBrowserStatus({ ...safeDto(), state: 'failed', browser_instance_id: null, failure: { code: 'BROWSER_START_FAILED', message: 'anything' } }))
      .toEqual({ ...safeDto(), state: 'failed', browser_instance_id: null, failure: { code: 'BROWSER_START_FAILED', message: 'Browser failed to start' } });
    expect(serializeBrowserStatus({ ...safeDto(), state: 'stopped', browser_instance_id: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa' })).toBeNull();
    expect(serializeBrowserStatus(null)).toBeNull();
  });

  it('serializer re-emits updated_at as ISO-8601 UTC', async () => {
    const { serializeBrowserStatus } = require('../../src/control-plane/browser-serializers.js');
    expect(serializeBrowserStatus({ ...safeDto(), updated_at: '2026-09-25 07:11:54' }))
      .toEqual({ ...safeDto(), updated_at: '2026-09-25T07:11:54.000Z' });
    expect(serializeBrowserStatus({ ...safeDto(), updated_at: 'not-a-time' })).toBeNull();
    expect(serializeBrowserStatus({ ...safeDto(), updated_at: '' })).toBeNull();
  });

  it('gateway uses literal browser paths and derived bearer; injection cannot change them', async () => {
    const { requestBrowserRuntime, RUNTIME_BROWSER_OPS } = require('../../src/control-plane/runtime-gateway.js');
    expect(Object.keys(RUNTIME_BROWSER_OPS).sort()).toEqual(['browserStart', 'browserStatus', 'browserStop']);
    const calls = [];
    const stub = async (args) => { calls.push(args); return { status: 200, body: { ok: true } }; };
    const bearer = 'b'.repeat(64);
    const { runtimeAliasForUser } = require('../../src/control-plane/user-ids.js');
    const me = users.getUserByLoginNorm(database, 'admin') || { user_id: '00000000-0000-4000-8000-000000000000' };
    const host = runtimeAliasForUser(me.user_id);
    await requestBrowserRuntime({ bearerToken: bearer, host, op: 'browserStart', profileId: PROFILE_UUID, body: {}, requestFn: stub });
    await requestBrowserRuntime({ bearerToken: bearer, host, op: 'browserStop', profileId: PROFILE_UUID, body: {}, requestFn: stub });
    await requestBrowserRuntime({ bearerToken: bearer, host, op: 'browserStatus', profileId: PROFILE_UUID, requestFn: stub });
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ['POST', `/api/browser-lifecycle/${PROFILE_UUID.toLowerCase()}/start`],
      ['POST', `/api/browser-lifecycle/${PROFILE_UUID.toLowerCase()}/stop`],
      ['GET', `/api/browser-lifecycle/${PROFILE_UUID.toLowerCase()}/status`],
    ]);
    await expect(requestBrowserRuntime({ bearerToken: bearer, host: 'evil-host', op: 'browserStatus', profileId: PROFILE_UUID, requestFn: stub })).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    await expect(requestBrowserRuntime({ bearerToken: bearer, host, op: 'nope', profileId: PROFILE_UUID, requestFn: stub })).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    await expect(requestBrowserRuntime({ bearerToken: bearer, host, op: 'browserStart', profileId: 'not-a-uuid', requestFn: stub })).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    await expect(requestBrowserRuntime({ bearerToken: bearer, host, op: 'browserStart', profileId: PROFILE_UUID, body: { evil: 1 }, requestFn: stub })).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
  });
});
