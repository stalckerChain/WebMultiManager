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
const { reconcileOnBoot } = require('../../src/control-plane/reconcile.js');

let tmpDir;
let database;

function buildApp(provisionerCall) {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createControlPlaneRouter({ provisionerCall }));
  return app;
}

function loginCookies(res) {
  const raw = res.headers['set-cookie'][0].split(';')[0];
  return raw;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-cp-'));
  process.env.WEBMM_CP_DB_PATH = path.join(tmpDir, 'cp.db');
  database = cpDb.initControlPlaneDb();
  users.ensureBootstrapAdmin(database, {
    WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'admin',
    WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'supersecure-password-1',
  });
});

afterEach(() => {
  try { cpDb.closeControlPlaneDb(); } catch { /* ignore */ }
  delete process.env.WEBMM_CP_DB_PATH;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('control-plane registry and my-runtime API', () => {
  it('registry enforces unique userId and serializes concurrent ensure', async () => {
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    let calls = 0;
    const provisionerCall = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { runtimeId: 'rt-x', state: 'starting' };
    };
    const app = buildApp(provisionerCall);
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const cookie = loginCookies(login);
    const csrf = login.body.csrfToken;
    const [r1, r2] = await Promise.all([
      request(app).post('/api/v1/runtime/ensure').set('Cookie', cookie).set('x-csrf-token', csrf).send({}),
      request(app).post('/api/v1/runtime/ensure').set('Cookie', cookie).set('x-csrf-token', csrf).send({}),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    // Serialized per user: generation bumped twice, one row only.
    const rows = database.prepare('SELECT * FROM cp_runtime_registry WHERE user_id = ?').all(alice.userId);
    expect(rows).toHaveLength(1);
    expect(rows[0].generation).toBeGreaterThanOrEqual(2);
    expect(calls).toBe(2);
  });

  it('runtime responses expose only public state (no Docker fields)', async () => {
    users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const provisionerCall = async () => ({ runtimeId: 'rt-secret', state: 'running', containerId: 'deadbeef', labels: { a: 1 }, ports: [1] });
    const app = buildApp(provisionerCall);
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const cookie = loginCookies(login);
    const res = await request(app).get('/api/v1/runtime').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['state']);
    expect(['absent', 'starting', 'running', 'stopping', 'failed']).toContain(res.body.state);
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('deadbeef');
    expect(raw).not.toContain('containerId');
  });

  it('ownership derives from session: userId fields/headers cannot escape isolation', async () => {
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    const seen = [];
    const provisionerCall = async (method, params) => {
      seen.push({ method, params });
      return { runtimeId: 'rt-x', state: 'starting' };
    };
    const app = buildApp(provisionerCall);
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const cookie = loginCookies(login);
    const csrf = login.body.csrfToken;
    const bobRow = users.getUserByLoginNorm(database, 'bob');
    await request(app).post('/api/v1/runtime/ensure').set('Cookie', cookie).set('x-csrf-token', csrf)
      .set('x-user-id', bobRow.user_id).send({ userId: bobRow.user_id, user_id: bobRow.user_id });
    await request(app).get('/api/v1/runtime').set('Cookie', cookie).query({ userId: bobRow.user_id });
    for (const call of seen) {
      expect(call.params.userId).toBe(alice.userId);
    }
    expect(seen.length).toBeGreaterThan(0);
  });

  it('failed ensure records error code; provisioner outage maps to PROVISIONER_UNAVAILABLE', async () => {
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const failing = async () => {
      const err = new Error('down');
      err.code = 'PROVISIONER_UNAVAILABLE';
      throw err;
    };
    const app = buildApp(failing);
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const cookie = loginCookies(login);
    const res = await request(app).post('/api/v1/runtime/ensure').set('Cookie', cookie).set('x-csrf-token', login.body.csrfToken).send({});
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('PROVISIONER_UNAVAILABLE');
    const entry = registry.getEntry(database, alice.userId);
    expect(entry.state).toBe('failed');
    expect(entry.last_error_code).toBe('PROVISIONER_UNAVAILABLE');
  });

  it('reboot scenario: Docker-resurrected running runtime is recorded as truth, never recreated', async () => {
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const names = require('../../src/control-plane/user-ids.js').deriveResourceNames(alice.userId);
    registry.ensureRow(database, alice.userId);
    registry.setState(database, alice.userId, 'running');
    const generationBefore = registry.getEntry(database, alice.userId).generation;
    // Boot order (WMM-20261015-03): Docker revives the container (restart:
    // unless-stopped) BEFORE the control plane boots. reconcileOnBoot must
    // record running = running and invoke NO mutating provisioner call.
    const calls = [];
    const out = await reconcileOnBoot({
      database,
      provisionerCall: async (method) => {
        calls.push(method);
        return {
          runtimes: [{
            userId: alice.userId,
            runtimeId: names.runtimeId,
            state: 'running',
            containerId: 'resurrected-id',
          }],
        };
      },
      listEntries: registry.listEntries,
      setState: registry.setState,
    });
    expect(out.provisionerAvailable).toBe(true);
    expect(out.updated).toBe(0); // state already truthful → no setState at all
    // Only the read-only reconcileRuntimes probe; no ensure/remove/recreate.
    expect(calls).toEqual(['reconcileRuntimes']);
    const entry = registry.getEntry(database, alice.userId);
    expect(entry.state).toBe('running');
    expect(entry.runtime_id).toBe(names.runtimeId);
    expect(entry.generation).toBe(generationBefore);
    // Row identity preserved: same single registry row, no duplicates.
    expect(registry.listEntries(database).filter((r) => r.user_id === alice.userId)).toHaveLength(1);
  });

  it('remove is idempotent at registry level and reconcile never duplicates', async () => {
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    registry.ensureRow(database, alice.userId);
    registry.setState(database, alice.userId, 'running');
    // Docker reports nothing → reconcile marks absent, keeps one row.
    const out = await reconcileOnBoot({
      database,
      provisionerCall: async () => ({ runtimes: [] }),
      listEntries: registry.listEntries,
      setState: registry.setState,
    });
    expect(out.provisionerAvailable).toBe(true);
    expect(registry.getEntry(database, alice.userId).state).toBe('absent');
    // Orphan docker runtime without registry row → diagnostic only.
    const out2 = await reconcileOnBoot({
      database,
      provisionerCall: async () => ({ runtimes: [{ userId: 'c'.repeat(32), runtimeId: 'rt-x', state: 'running' }] }),
      listEntries: registry.listEntries,
      setState: registry.setState,
    });
    expect(out2.orphans).toHaveLength(1);
    expect(registry.getEntry(database, 'c'.repeat(32))).toBeNull();
    // Registry still has exactly one row for alice.
    expect(registry.listEntries(database).filter((r) => r.user_id === alice.userId)).toHaveLength(1);
  });

  it('disabled user loses runtime access; stop is ownership-scoped', async () => {
    users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const provisionerCall = async () => ({ runtimeId: 'rt-x', state: 'stopping' });
    const app = buildApp(provisionerCall);
    const admin = await request(app).post('/api/v1/auth/login').send({ login: 'admin', password: 'supersecure-password-1' });
    const adminCookie = loginCookies(admin);
    const aliceLogin = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const aliceCookie = loginCookies(aliceLogin);
    const aliceCsrf = aliceLogin.body.csrfToken;
    await request(app).post('/api/v1/operator/users').set('Cookie', adminCookie).set('x-csrf-token', admin.body.csrfToken).send({ action: 'disable', login: 'alice' });
    // Session revoked immediately.
    expect((await request(app).get('/api/v1/auth/me').set('Cookie', aliceCookie)).status).toBe(401);
    // Stale CSRF + revoked session cannot ensure.
    expect((await request(app).post('/api/v1/runtime/ensure').set('Cookie', aliceCookie).set('x-csrf-token', aliceCsrf).send({})).status).toBe(401);
  });
});
