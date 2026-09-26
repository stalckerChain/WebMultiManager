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

function buildApp({ runtimeRequest } = {}) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/v1', createControlPlaneRouter({
    provisionerCall: async () => ({ runtimeId: 'rt-x', state: 'running' }),
    runtimeAuthKey: MASTER_KEY,
    runtimeRequest: runtimeRequest || (async () => { throw unavailable(); }),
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
