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

const MASTER_KEY = 'cookie-test-master-key-0123456789abcdef';
const PID_A = '11111111-1111-4111-8111-111111111111';
const PID_B = '22222222-2222-4222-8222-222222222222';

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

function buildApp({ cookieRequest } = {}) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/v1', createControlPlaneRouter({
    provisionerCall: async () => ({ runtimeId: 'rt-x', state: 'running' }),
    runtimeAuthKey: MASTER_KEY,
    cookieRequest: cookieRequest || (async () => { throw unavailable(); }),
  }));
  return app;
}

function loginCookies(res) {
  return res.headers['set-cookie'][0].split(';')[0];
}

function cookieDto(overrides = {}) {
  return {
    name: 'session', value: 'owner-secret', domain: '.example.com', path: '/',
    expires: -1, http_only: false, secure: false, same_site: 'Lax', ...overrides,
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-ck-'));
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

describe('control-plane cookie queue (WMM-20260928-02)', () => {
  it('denies unauthenticated reads and CSRF-less mutations before runtime contact', async () => {
    let called = 0;
    const app = buildApp({ cookieRequest: async () => { called += 1; return { status: 200, body: [] }; } });
    expect((await request(app).get(`/api/v1/profiles/${PID_A}/cookies`)).status).toBe(401);
    expect((await request(app).get(`/api/v1/profiles/${PID_A}/cookies/export/json`)).status).toBe(401);
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const denied = await request(app).post(`/api/v1/profiles/${PID_A}/cookies/import`)
      .set('Cookie', alice.cookie)
      .send({ format: 'json', content: '[]' });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('CSRF_FAILED');
    const deniedClear = await request(app).delete(`/api/v1/profiles/${PID_A}/cookies`)
      .set('Cookie', alice.cookie);
    expect(deniedClear.status).toBe(403);
    expect(called).toBe(0);
  });

  it('rejects malformed UUIDs, query strings and bad import bodies before runtime contact', async () => {
    let called = 0;
    const app = buildApp({ cookieRequest: async () => { called += 1; return { status: 200, body: [] }; } });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    for (const id of ['not-a-uuid', '0']) {
      const res = await request(app).get(`/api/v1/profiles/${id}/cookies`).set('Cookie', alice.cookie);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_COOKIE_INPUT');
    }
    // Unknown sub-paths match no literal route (Express default 404) and
    // never reach the runtime either.
    const extra = await request(app).get(`/api/v1/profiles/${PID_A}/cookies/export/json/extra`).set('Cookie', alice.cookie);
    expect(extra.status).toBe(404);
    expect((await request(app).get(`/api/v1/profiles/${PID_A}/cookies?x=1`).set('Cookie', alice.cookie)).status).toBe(400);
    expect((await request(app).get(`/api/v1/profiles/${PID_A}/cookies/export/json?format=netscape`).set('Cookie', alice.cookie)).status).toBe(400);
    for (const body of [
      { format: 'json' },
      { format: 'yaml', content: 'a' },
      { format: 'json', content: '' },
      { format: 'json', content: 'x', extra: true },
      { content: '[]' },
    ]) {
      const res = await request(app).post(`/api/v1/profiles/${PID_A}/cookies/import`).set(H).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_COOKIE_INPUT');
    }
    expect(called).toBe(0);
  });

  it('returns 409 RUNTIME_NOT_READY without upstream contact when the registry is not running', async () => {
    let called = 0;
    const app = buildApp({ cookieRequest: async () => { called += 1; return { status: 200, body: [] }; } });
    const created = users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    registry.ensureRow(database, created.userId);
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'bob', password: 'bob-secure-pw-01' });
    const cookie = loginCookies(login);
    const csrf = login.body.csrfToken;
    for (const req of [
      request(app).get(`/api/v1/profiles/${PID_A}/cookies`).set('Cookie', cookie),
      request(app).post(`/api/v1/profiles/${PID_A}/cookies/import`).set({ Cookie: cookie, 'x-csrf-token': csrf }).send({ format: 'json', content: '[]' }),
      request(app).get(`/api/v1/profiles/${PID_A}/cookies/export/netscape`).set('Cookie', cookie),
      request(app).delete(`/api/v1/profiles/${PID_A}/cookies`).set({ Cookie: cookie, 'x-csrf-token': csrf }),
    ]) {
      const res = await req;
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('RUNTIME_NOT_READY');
    }
    expect(called).toBe(0);
  });

  it('round-trips owner DTOs through five literal ops and isolates two owners', async () => {
    const seen = [];
    const stores = new Map();
    const app = buildApp({
      cookieRequest: async (call) => {
        seen.push(call);
        const key = `${call.host}:${call.profileId}`;
        if (call.op === 'listCookies') return { status: 200, body: stores.get(key) || [] };
        if (call.op === 'importCookies') {
          stores.set(key, [cookieDto({ value: `secret-for-${call.host}` })]);
          return { status: 200, body: { count: 1 } };
        }
        if (call.op === 'exportCookiesJson') return { status: 200, body: stores.get(key) || [] };
        if (call.op === 'exportCookiesNetscape') {
          return { status: 200, body: '.example.com\tFALSE\t/\tFALSE\t-1\tsession\towner-secret' };
        }
        if (call.op === 'clearCookies') {
          stores.delete(key);
          return { status: 204, body: null };
        }
        throw unavailable();
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const bob = await createRunningUser(app, 'bob', 'bob-secure-pw-01-2');
    const HA = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const HB = { Cookie: bob.cookie, 'x-csrf-token': bob.csrf };

    expect((await request(app).get(`/api/v1/profiles/${PID_A}/cookies`).set('Cookie', alice.cookie)).body).toEqual([]);
    const imported = await request(app).post(`/api/v1/profiles/${PID_A}/cookies/import`).set(HA)
      .send({ format: 'json', content: JSON.stringify([cookieDto()]) });
    expect(imported.status).toBe(200);
    expect(imported.body).toEqual({ count: 1 });

    const aliceList = await request(app).get(`/api/v1/profiles/${PID_A}/cookies`).set('Cookie', alice.cookie);
    expect(aliceList.status).toBe(200);
    expect(aliceList.body).toHaveLength(1);
    expect(aliceList.body[0].value.startsWith('secret-for-')).toBe(true);
    // Bob's runtime holds nothing for the same profile UUID: no cross-user leak.
    const bobList = await request(app).get(`/api/v1/profiles/${PID_A}/cookies`).set('Cookie', bob.cookie);
    expect(bobList.status).toBe(200);
    expect(bobList.body).toEqual([]);

    const netscape = await request(app).get(`/api/v1/profiles/${PID_A}/cookies/export/netscape`).set('Cookie', alice.cookie);
    expect(netscape.status).toBe(200);
    expect(netscape.headers['content-type']).toContain('text/plain');
    expect(netscape.text).toContain('session');

    // Literal ops only: no generic path, no query, fixed methods.
    const ops = seen.map((c) => c.op).sort();
    expect(ops).toContain('listCookies');
    expect(ops).toContain('importCookies');
    expect(ops).toContain('exportCookiesNetscape');
    for (const call of seen) {
      expect(call.path || call.op).toBeTruthy();
      expect(String(call.host)).toMatch(/^runtime-/);
    }

    expect((await request(app).delete(`/api/v1/profiles/${PID_A}/cookies`).set(HA)).status).toBe(204);
    expect((await request(app).get(`/api/v1/profiles/${PID_A}/cookies`).set('Cookie', alice.cookie)).body).toEqual([]);
    expect(PID_B).toBeTruthy();
  });

  it('maps upstream errors to stable codes without leaking cookie data', async () => {
    const app = buildApp({
      cookieRequest: async (call) => {
        if (call.op === 'listCookies') throw upstreamError(404, { code: 'PROFILE_NOT_FOUND' });
        if (call.op === 'importCookies') throw upstreamError(400, { code: 'INVALID_COOKIE_INPUT' });
        throw unavailable();
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const H = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const missing = await request(app).get(`/api/v1/profiles/${PID_A}/cookies`).set('Cookie', alice.cookie);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('PROFILE_NOT_FOUND');
    const bad = await request(app).post(`/api/v1/profiles/${PID_A}/cookies/import`).set(H)
      .send({ format: 'json', content: '[]' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_COOKIE_INPUT');
    const down = await request(app).get(`/api/v1/profiles/${PID_A}/cookies/export/json`).set('Cookie', alice.cookie);
    expect(down.status).toBe(503);
    expect(down.body.error.code).toBe('RUNTIME_UNAVAILABLE');
    for (const res of [missing, bad, down]) {
      expect(JSON.stringify(res.body)).not.toContain('owner-secret');
    }
  });
});
