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
const { deriveRuntimeApiToken } = require('../../src/runtime-auth.js');
const { runtimeAliasForUser } = require('../../src/control-plane/user-ids.js');

const MASTER_KEY = 'profile-test-master-key-0123456789abcdef';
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

function runtimeRow(overrides = {}) {
  return {
    id: PROFILE_UUID,
    number: 1,
    name: 'Profile 1',
    proxy_id: null,
    fingerprint_seed: 'seed-secret',
    platform: 'windows',
    user_agent: 'Mozilla/5.0',
    screen_resolution: '1920x1080',
    hardware_cores: 4,
    hardware_memory: 8,
    extensions: JSON.stringify([]),
    tags: JSON.stringify([]),
    notes: '',
    status: 'stopped',
    pid: 999,
    timezone: 'UTC',
    email: null,
    email_password: 'email-secret',
    twitter_username: null,
    twitter_password: null,
    twitter_auth_token: null,
    twitter_email: null,
    discord_username: null,
    discord_password: null,
    discord_token: null,
    discord_email: null,
    wallet_evm_address: null,
    wallet_sol_address: null,
    wallet_password: null,
    profile_path: '/data/profiles/secret',
    created_at: '2026-09-22T00:00:00.000Z',
    updated_at: '2026-09-22T00:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-prof-'));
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

describe('control-plane profile slice', () => {
  it('forwards only fixed v1 extension operations with CSRF and safe DTOs', async () => {
    const item = { id: '11111111-1111-4111-8111-111111111111', name: 'Safe', version: '1', description: '', manifestVersion: 3, enabled: false, state: 'valid', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', path: '/secret' };
    const seen = [];
    const app = buildApp({ runtimeRequest: async (request) => { seen.push(request); return { status: request.op === 'deleteExtension' ? 204 : request.op === 'listExtensions' ? 200 : request.op === 'uploadExtension' ? 201 : 200, body: request.op === 'deleteExtension' ? null : request.op === 'listExtensions' ? [item] : item }; } });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const headers = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    expect((await request(app).get('/api/v1/extensions').set('Cookie', alice.cookie)).body[0]).not.toHaveProperty('path');
    expect((await request(app).post('/api/v1/extensions').set(headers).set('Content-Type', 'application/zip').send(Buffer.from('zip'))).status).toBe(201);
    expect((await request(app).patch(`/api/v1/extensions/${item.id}`).set(headers).send({ enabled: true })).status).toBe(200);
    expect((await request(app).delete(`/api/v1/extensions/${item.id}`).set(headers)).status).toBe(204);
    expect(seen.map((value) => value.op)).toEqual(['listExtensions', 'uploadExtension', 'updateExtension', 'deleteExtension']);
  });
  it('extension gateway rejects query/content-type/id bounds and isolates A/B runtimes', async () => {
    const seen = [];
    const app = buildApp({ runtimeRequest: async (call) => { seen.push(call); return { status: 200, body: [] }; } });
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const bob = users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    for (const u of [alice, bob]) {
      registry.ensureRow(database, u.userId);
      registry.setState(database, u.userId, 'running');
    }
    const loginA = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const headers = { Cookie: loginCookies(loginA), 'x-csrf-token': loginA.body.csrfToken };
    // Gateway bound violations are rejected with a generic error and no
    // upstream call. The pre-existing gateway map surfaces local input
    // validation as RUNTIME_UNAVAILABLE; the bound itself holds.
    for (const res of [
      await request(app).get('/api/v1/extensions?x=1').set('Cookie', headers.Cookie),
      await request(app).post('/api/v1/extensions?x=1').set(headers).set('Content-Type', 'application/zip').send(Buffer.from('zip')),
      await request(app).post('/api/v1/extensions').set(headers).set('Content-Type', 'application/json').send({}),
      await request(app).patch('/api/v1/extensions/bad%20id!!').set(headers).send({ enabled: true }),
      await request(app).delete('/api/v1/extensions/bad%20id!!').set(headers),
    ]) {
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
    }
    expect(seen).toHaveLength(0);
    // Hostile routing headers cannot steer Alice into Bob's runtime.
    const ok = await request(app).get('/api/v1/extensions')
      .set('Cookie', headers.Cookie)
      .set('X-User-Id', bob.userId)
      .set('X-Runtime-Target', 'evil');
    expect(ok.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].bearerToken).toBe(deriveRuntimeApiToken(alice.userId, MASTER_KEY));
    expect(seen[0].host).toBe(runtimeAliasForUser(alice.userId));
  });
  it('requires a valid session and performs no upstream call without one', async () => {
    let called = 0;
    const app = buildApp({ runtimeRequest: async () => { called += 1; return { status: 200, body: [] }; } });
    const res = await request(app).get('/api/v1/profiles');
    expect(res.status).toBe(401);
    expect(called).toBe(0);
  });

  it('mutations require CSRF and perform no upstream call without it', async () => {
    let called = 0;
    const app = buildApp({ runtimeRequest: async () => { called += 1; return { status: 201, body: runtimeRow() }; } });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).post('/api/v1/profiles')
      .set('Cookie', alice.cookie)
      .send({ name: 'P', platform: 'windows', timezone: 'UTC' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CSRF_FAILED');
    expect(called).toBe(0);
  });

  it('non-running registry returns RUNTIME_NOT_READY with no upstream call', async () => {
    let called = 0;
    const app = buildApp({ runtimeRequest: async () => { called += 1; return { status: 200, body: [] }; } });
    users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const cookie = loginCookies(login);
    const csrf = login.body.csrfToken;
    for (const r of [
      await request(app).get('/api/v1/profiles').set('Cookie', cookie),
      await request(app).post('/api/v1/profiles').set('Cookie', cookie).set('x-csrf-token', csrf).send({ name: 'P', platform: 'windows', timezone: 'UTC' }),
      await request(app).get('/api/v1/proxies').set('Cookie', cookie),
    ]) {
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('RUNTIME_NOT_READY');
    }
    expect(called).toBe(0);
  });

  it('list routes to the fixed per-user target with derived bearer and redacts', async () => {
    const seen = [];
    const app = buildApp({
      runtimeRequest: async (call) => {
        seen.push(call);
        return { status: 200, body: [runtimeRow()] };
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).get('/api/v1/profiles').set('Cookie', alice.cookie);
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].op).toBe('listProfiles');
    expect(seen[0].bearerToken).toBe(deriveRuntimeApiToken(alice.userId, MASTER_KEY));
    expect(seen[0].host).toBe(runtimeAliasForUser(alice.userId));
    expect(seen[0]).not.toHaveProperty('profileId');
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('email-secret');
    expect(text).not.toContain('seed-secret');
    expect(text).not.toContain('/data/profiles/secret');
    expect(res.body[0].has_email_password).toBe(true);
    expect(res.body[0].email_password).toBeUndefined();
    expect(res.body[0].tags).toEqual([]);
  });

  it('invalid UUID and unknown profile map to stable errors without leaking', async () => {
    const seen = [];
    const app = buildApp({
      runtimeRequest: async (call) => {
        seen.push(call);
        throw upstreamError(404, { error: 'not found', code: 'NOT_FOUND' });
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const bad = await request(app).get('/api/v1/profiles/not-a-uuid').set('Cookie', alice.cookie);
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_PROFILE_INPUT');
    expect(seen).toHaveLength(0);
    const missing = await request(app).get(`/api/v1/profiles/${BOB_UUID}`).set('Cookie', alice.cookie);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('PROFILE_NOT_FOUND');
    expect(seen).toHaveLength(1);
    expect(seen[0].op).toBe('getProfile');
    expect(seen[0].profileId).toBe(BOB_UUID);
  });

  it('create rejects unknown fields and empty secrets; forwards only known data', async () => {
    const seen = [];
    const app = buildApp({
      runtimeRequest: async (call) => {
        seen.push(call);
        if (call.op === 'listProfiles') return { status: 200, body: [] }; // quota: used=0
        if (call.op === 'listProxies') return { status: 200, body: [] };
        if (call.op === 'listExtensions') return { status: 200, body: [] };
        return { status: 201, body: runtimeRow({ name: call.body.name }) };
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const headers = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    for (const body of [
      { name: 'P', platform: 'windows', timezone: 'UTC', profile_path: '/evil' },
      { name: 'P', platform: 'windows', timezone: 'UTC', fingerprint_seed: 'x' },
      { name: 'P', platform: 'windows', timezone: 'UTC', email_password: '' },
      { name: 'P', platform: 'windows', timezone: 'UTC', host: 'evil', userId: 'x' },
    ]) {
      const res = await request(app).post('/api/v1/profiles').set(headers).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PROFILE_INPUT');
    }
    expect(seen).toHaveLength(0);
    const ok = await request(app).post('/api/v1/profiles').set(headers)
      .send({ name: 'P', platform: 'windows', timezone: 'UTC', email_password: 's3cret' });
    expect(ok.status).toBe(201);
    expect(ok.body.name).toBe('P');
    expect(ok.body.email_password).toBeUndefined();
    // Первым вызовом идёт quota preflight (listProfiles), createProfile — последним.
    const createCall = seen.find((call) => call.op === 'createProfile');
    expect(createCall).toBeTruthy();
    expect(createCall.body).toMatchObject({ name: 'P', email_password: 's3cret' });
  });

  it('update omits blank secrets (retain) and forwards explicit null (clear)', async () => {
    const seen = [];
    const app = buildApp({
      runtimeRequest: async (call) => {
        seen.push(call);
        if (call.op === 'listProxies') return { status: 200, body: [] };
        if (call.op === 'listExtensions') return { status: 200, body: [] };
        return { status: 200, body: runtimeRow({ notes: 'n' }) };
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const headers = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const res = await request(app).put(`/api/v1/profiles/${PROFILE_UUID}`).set(headers)
      .send({ notes: 'n', email_password: null });
    expect(res.status).toBe(200);
    const updateCall = seen.find((c) => c.op === 'updateProfile');
    expect(updateCall.body).toMatchObject({ notes: 'n', email_password: null });
    // Blank secret is handled client-side by omission; a direct '' is rejected.
    const bad = await request(app).put(`/api/v1/profiles/${PROFILE_UUID}`).set(headers)
      .send({ email_password: '' });
    expect(bad.status).toBe(400);
  });

  it('unknown proxy/extension references are rejected inside the current runtime', async () => {
    const app = buildApp({
      runtimeRequest: async (call) => {
        if (call.op === 'listProfiles') return { status: 200, body: [] }; // quota: used=0
        if (call.op === 'listProxies') {
          return { status: 200, body: [{ id: 1, type: 'http', host: 'p', port: 1, username: 'u', password: 'pw', is_active: 1 }] };
        }
        if (call.op === 'listExtensions') {
          return { status: 200, body: [{ id: 'ext-a', name: 'A', version: '1', description: '', enabled: true, path: '/ext' }] };
        }
        return { status: 201, body: runtimeRow() };
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const headers = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const badProxy = await request(app).post('/api/v1/profiles').set(headers)
      .send({ name: 'P', platform: 'windows', timezone: 'UTC', proxy_id: 999 });
    expect(badProxy.status).toBe(404);
    expect(badProxy.body.error.code).toBe('PROFILE_REFERENCE_NOT_FOUND');
    const badExt = await request(app).post('/api/v1/profiles').set(headers)
      .send({ name: 'P', platform: 'windows', timezone: 'UTC', extensions: ['nope'] });
    expect(badExt.status).toBe(404);
    expect(badExt.body.error.code).toBe('PROFILE_REFERENCE_NOT_FOUND');
    const ok = await request(app).post('/api/v1/profiles').set(headers)
      .send({ name: 'P', platform: 'windows', timezone: 'UTC', proxy_id: 1, extensions: ['ext-a'] });
    expect(ok.status).toBe(201);
  });

  it('attempted user/host/port/path injection cannot alter the upstream target', async () => {
    const seen = [];
    const app = buildApp({
      runtimeRequest: async (call) => {
        seen.push(call);
        return { status: 200, body: [runtimeRow()] };
      },
    });
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const bob = users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    for (const u of [alice, bob]) {
      registry.ensureRow(database, u.userId);
      registry.setState(database, u.userId, 'running');
    }
    const loginA = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const res = await request(app).get('/api/v1/profiles')
      .set('Cookie', loginCookies(loginA))
      .query({ userId: bob.userId, host: 'evil', port: '9999', path: '/admin' })
      .set('X-User-Id', bob.userId)
      .set('X-Runtime-Target', 'evil');
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].bearerToken).toBe(deriveRuntimeApiToken(alice.userId, MASTER_KEY));
    expect(seen[0].host).toBe(runtimeAliasForUser(alice.userId));
  });

  it('user A cannot observe B: known foreign UUID is absent in the own runtime', async () => {
    const seen = [];
    const app = buildApp({
      runtimeRequest: async (call) => {
        seen.push(call);
        throw upstreamError(404, { error: 'absent here' });
      },
    });
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const bob = users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    for (const u of [alice, bob]) {
      registry.ensureRow(database, u.userId);
      registry.setState(database, u.userId, 'running');
    }
    const loginA = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const res = await request(app).get(`/api/v1/profiles/${BOB_UUID}`).set('Cookie', loginCookies(loginA));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('PROFILE_NOT_FOUND');
    // Still routed to A's runtime only.
    expect(seen[0].bearerToken).toBe(deriveRuntimeApiToken(alice.userId, MASTER_KEY));
    expect(seen[0].host).toBe(runtimeAliasForUser(alice.userId));
  });

  it('delete maps running-profile conflict; regenerate/assign-email/batch work', async () => {
    const calls = [];
    const app = buildApp({
      runtimeRequest: async (call) => {
        calls.push(call);
        if (call.op === 'listProfiles') return { status: 200, body: [] }; // quota: used=0
        if (call.op === 'listProxies') return { status: 200, body: [] };
        if (call.op === 'listExtensions') return { status: 200, body: [] };
        if (call.op === 'deleteProfile') throw upstreamError(409, { error: 'running' });
        if (call.op === 'batchCreate') return { status: 201, body: [runtimeRow(), runtimeRow({ id: BOB_UUID })] };
        return { status: 200, body: runtimeRow() };
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const headers = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const del = await request(app).delete(`/api/v1/profiles/${PROFILE_UUID}`).set(headers);
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe('PROFILE_CONFLICT');
    const regen = await request(app).post(`/api/v1/profiles/${PROFILE_UUID}/regenerate`).set(headers).send({});
    expect(regen.status).toBe(200);
    expect(regen.body.email_password).toBeUndefined();
    const assign = await request(app).post(`/api/v1/profiles/${PROFILE_UUID}/assign-email`).set(headers).send({ email: 'a@b.co' });
    expect(assign.status).toBe(200);
    const assignBad = await request(app).post(`/api/v1/profiles/${PROFILE_UUID}/assign-email`).set(headers).send({ email: 'nope' });
    expect(assignBad.status).toBe(400);
    expect(assignBad.body.error.code).toBe('INVALID_PROFILE_INPUT');
    const batch = await request(app).post('/api/v1/profiles/batch').set(headers)
      .send({ accounts: [{ name: 'A', platform: 'linux', timezone: 'UTC' }] });
    expect(batch.status).toBe(201);
    expect(batch.body).toHaveLength(2);
    const tooMany = await request(app).post('/api/v1/profiles/batch').set(headers)
      .send({ accounts: new Array(501).fill({ name: 'A', platform: 'linux', timezone: 'UTC' }) });
    expect(tooMany.status).toBe(400);
  });

  it('email conflict on create/update keeps EMAIL_ALREADY_ASSIGNED with allowlisted details (WMM-20261013-03)', async () => {
    const conflictBody = {
      error: {
        code: 'EMAIL_ALREADY_ASSIGNED',
        message: 'Email уже назначен другому профилю',
        details: { email: 'dup@example.com', owner: { id: BOB_UUID, name: 'Owner Bob' } },
      },
    };
    const app = buildApp({
      runtimeRequest: async (call) => {
        if (call.op === 'listProfiles') return { status: 200, body: [] }; // quota: used=0
        if (call.op === 'listProxies') return { status: 200, body: [] };
        if (call.op === 'listExtensions') return { status: 200, body: [] };
        if (call.op === 'createProfile' || call.op === 'updateProfile') throw upstreamError(409, conflictBody);
        return { status: 200, body: runtimeRow() };
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const headers = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const created = await request(app).post('/api/v1/profiles').set(headers)
      .send({ name: 'P', platform: 'windows', timezone: 'UTC', email: 'dup@example.com' });
    expect(created.status).toBe(409);
    expect(created.body.error.code).toBe('EMAIL_ALREADY_ASSIGNED');
    expect(created.body.error.message).toBe('Email is already assigned to another profile');
    expect(created.body.error.details).toEqual({ email: 'dup@example.com', owner: { id: BOB_UUID, name: 'Owner Bob' } });
    const updated = await request(app).put(`/api/v1/profiles/${PROFILE_UUID}`).set(headers)
      .send({ email: 'dup@example.com' });
    expect(updated.status).toBe(409);
    expect(updated.body.error.code).toBe('EMAIL_ALREADY_ASSIGNED');
    expect(updated.body.error.details).toEqual({ email: 'dup@example.com', owner: { id: BOB_UUID, name: 'Owner Bob' } });
  });

  it('email conflict with malformed details keeps the code, drops the details field (WMM-20261013-03)', async () => {
    const app = buildApp({
      runtimeRequest: async (call) => {
        if (call.op === 'listProfiles') return { status: 200, body: [] }; // quota: used=0
        if (call.op === 'listProxies') return { status: 200, body: [] };
        if (call.op === 'listExtensions') return { status: 200, body: [] };
        if (call.op === 'createProfile') {
          throw upstreamError(409, {
            error: {
              code: 'EMAIL_ALREADY_ASSIGNED',
              message: 'dup',
              details: { email: 42, owner: { id: ['x'], name: '  ' }, secret: 'leak' },
            },
          });
        }
        return { status: 200, body: runtimeRow() };
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const headers = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const res = await request(app).post('/api/v1/profiles').set(headers)
      .send({ name: 'P', platform: 'windows', timezone: 'UTC', email: 'dup@example.com' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EMAIL_ALREADY_ASSIGNED');
    expect(res.body.error.details).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });

  it('non-email 409 stays generic PROFILE_CONFLICT (regression, WMM-20261013-03)', async () => {
    const app = buildApp({
      runtimeRequest: async (call) => {
        if (call.op === 'listProfiles') return { status: 200, body: [] }; // quota: used=0
        if (call.op === 'listProxies') return { status: 200, body: [] };
        if (call.op === 'listExtensions') return { status: 200, body: [] };
        if (call.op === 'createProfile') throw upstreamError(409, { error: { code: 'SOMETHING_ELSE', message: 'other' } });
        return { status: 200, body: runtimeRow() };
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const headers = { Cookie: alice.cookie, 'x-csrf-token': alice.csrf };
    const res = await request(app).post('/api/v1/profiles').set(headers)
      .send({ name: 'P', platform: 'windows', timezone: 'UTC' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PROFILE_CONFLICT');
    expect(res.body.error.details).toBeUndefined();
  });

  it('upstream failure exposes only RUNTIME_UNAVAILABLE with no internals', async () => {
    const app = buildApp({ runtimeRequest: async () => { throw unavailable(); } });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).get('/api/v1/profiles').set('Cookie', alice.cookie);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime service is unavailable' } });
  });

  it('proxy owner list carries the pair and extension refs stay redacted (rev3)', async () => {
    const seen = [];
    const app = buildApp({
      runtimeRequest: async (call) => {
        seen.push(call);
        if (call.op === 'listProxies') {
          return { status: 200, body: [{ id: 1, type: 'socks5', host: 'p.example', port: 1080, username: 'u', password: 'pw', proxy_rotation_url: 'https://u:pw@r/', last_ip: '1.2.3.4', is_active: 1, location: 'X' }] };
        }
        return { status: 200, body: [{ id: 'ext-a', name: 'A', version: '2', description: 'd', enabled: true, path: '/secret/path' }] };
      },
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const proxies = await request(app).get('/api/v1/proxies').set('Cookie', alice.cookie);
    expect(proxies.status).toBe(200);
    // Owner-scoped list intentionally carries the pair (rev3 §3.1), but
    // never rotation URLs, last IPs, locations or cipher fields.
    expect(proxies.body[0]).toMatchObject({ id: 1, username: 'u', password: 'pw', has_auth: true });
    expect(JSON.stringify(proxies.body)).not.toContain('1.2.3.4');
    expect(JSON.stringify(proxies.body)).not.toContain('proxy_rotation_url');
    expect(JSON.stringify(proxies.body)).not.toContain('username_enc');
    const exts = await request(app).get('/api/v1/extensions').set('Cookie', alice.cookie);
    expect(exts.status).toBe(200);
    expect(JSON.stringify(exts.body)).not.toContain('/secret/path');
    expect(seen[0].bearerToken).toBe(deriveRuntimeApiToken(alice.userId, MASTER_KEY));
  });

  it('reload restores CSRF via auth/me: login -> me -> mutation succeeds', async () => {
    const app = buildApp({
      runtimeRequest: async (call) => {
        if (call.op === 'listProfiles') return { status: 200, body: [] }; // quota: used=0
        if (call.op === 'listProxies') return { status: 200, body: [] };
        if (call.op === 'listExtensions') return { status: 200, body: [] };
        return { status: 201, body: runtimeRow({ name: call.body.name }) };
      },
    });
    const created = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    registry.ensureRow(database, created.userId);
    registry.setState(database, created.userId, 'running');
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    expect(login.status).toBe(200);
    const cookie = loginCookies(login);
    const loginCsrf = login.body.csrfToken;
    expect(loginCsrf).toBeTruthy();
    // Simulated page reload: only the cookie survives; the client refetches
    // the CSRF token through GET /api/v1/auth/me.
    const me = await request(app).get('/api/v1/auth/me').set('Cookie', cookie);
    expect(me.status).toBe(200);
    expect(me.body.user.login).toBe('alice');
    const restoredCsrf = me.body.csrfToken;
    expect(restoredCsrf).toBeTruthy();
    expect(restoredCsrf).not.toBe(loginCsrf);
    // The login-time token died with rotation...
    const stale = await request(app).post('/api/v1/profiles').set('Cookie', cookie).set('x-csrf-token', loginCsrf)
      .send({ name: 'P', platform: 'windows', timezone: 'UTC' });
    expect(stale.status).toBe(403);
    expect(stale.body.error.code).toBe('CSRF_FAILED');
    // ...while the restored token authorizes the mutation.
    const ok = await request(app).post('/api/v1/profiles').set('Cookie', cookie).set('x-csrf-token', restoredCsrf)
      .send({ name: 'P', platform: 'windows', timezone: 'UTC' });
    expect(ok.status).toBe(201);
    expect(ok.body.name).toBe('P');
  });

  it('gateway operation map stays finite and literal', async () => {
    const gw = require('../../src/control-plane/runtime-gateway.js');
    expect(Object.keys(gw.RUNTIME_PROFILE_OPS).sort()).toEqual([
      'assignEmail', 'batchCreate', 'checkProxy', 'createProfile', 'createProxy', 'deleteExtension', 'deleteProfile', 'deleteProxy',
      'getProfile', 'getProxy', 'importProxies', 'listExtensions', 'listProxies', 'listProfiles',
      'regenerate', 'updateExtension', 'updateProfile', 'updateProxy', 'uploadExtension',
    ].sort());
    expect(gw.RUNTIME_PROFILE_MAX_BODY_BYTES).toBe(64 * 1024);
    expect(gw.RUNTIME_PROFILE_BATCH_MAX_BODY_BYTES).toBe(1024 * 1024);
    expect(gw.RUNTIME_PROFILE_MAX_RESPONSE_BYTES).toBe(256 * 1024);
    await expect(gw.requestRuntime({ bearerToken: 'x'.repeat(64), host: runtimeAliasForUser('a'.repeat(32)), op: 'nope' }))
      .rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    await expect(gw.requestRuntime({ bearerToken: 'x'.repeat(64), host: 'evil.example.com', op: 'listProfiles' }))
      .rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
  });
});
