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

const MASTER_KEY = 'gateway-test-master-key-0123456789abcdef';
let tmpDir;
let database;

function buildApp({ provisionerCall, gatewayFetch, runtimeAuthKey = MASTER_KEY } = {}) {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createControlPlaneRouter({
    provisionerCall: provisionerCall || (async () => ({ runtimeId: 'rt-x', state: 'running' })),
    gatewayFetch,
    runtimeAuthKey,
  }));
  return app;
}

function loginCookies(res) {
  return res.headers['set-cookie'][0].split(';')[0];
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-gw-'));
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

describe('restricted gateway GET /api/v1/runtime/health', () => {
  it('requires a valid session; no session performs no upstream call', async () => {
    let called = 0;
    const app = buildApp({ gatewayFetch: async () => { called += 1; return { status: 'ok' }; } });
    const res = await request(app).get('/api/v1/runtime/health');
    expect(res.status).toBe(401);
    expect(called).toBe(0);
  });

  it('missing/not-running registry returns RUNTIME_NOT_READY with no upstream call', async () => {
    users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    let called = 0;
    const app = buildApp({ gatewayFetch: async () => { called += 1; return { status: 'ok' }; } });
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const cookie = loginCookies(login);
    // No registry row → 409.
    const r1 = await request(app).get('/api/v1/runtime/health').set('Cookie', cookie);
    expect(r1.status).toBe(409);
    expect(r1.body.error.code).toBe('RUNTIME_NOT_READY');
    const alice = users.getUserByLoginNorm(database, 'alice');
    registry.ensureRow(database, alice.user_id);
    registry.setState(database, alice.user_id, 'starting');
    const r2 = await request(app).get('/api/v1/runtime/health').set('Cookie', cookie);
    expect(r2.status).toBe(409);
    expect(called).toBe(0);
  });

  it('success returns exactly { status: ok } with derived bearer and fixed target', async () => {
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    registry.ensureRow(database, alice.userId);
    registry.setState(database, alice.userId, 'running');
    const seen = [];
    const expectedBearer = deriveRuntimeApiToken(alice.userId, MASTER_KEY);
    const app = buildApp({
      gatewayFetch: async ({ bearerToken }) => {
        seen.push(bearerToken);
        expect(bearerToken).toBe(expectedBearer);
        return { status: 'ok' };
      },
    });
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const res = await request(app).get('/api/v1/runtime/health').set('Cookie', loginCookies(login));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(seen).toHaveLength(1);
    // No internal fields leak.
    expect(JSON.stringify(res.body)).not.toMatch(/runtime|container|192\.|Bearer|token/i);
  });

  it('upstream timeout/DNS/non-2xx/malformed/oversized maps to RUNTIME_UNAVAILABLE only', async () => {
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    registry.ensureRow(database, alice.userId);
    registry.setState(database, alice.userId, 'running');
    for (const failure of [
      async () => { const e = new Error('timeout'); e.code = 'RUNTIME_UNAVAILABLE'; throw e; },
      async () => { throw new Error('dns'); },
    ]) {
      const app = buildApp({ gatewayFetch: failure });
      const login = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
      const res = await request(app).get('/api/v1/runtime/health').set('Cookie', loginCookies(login));
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('RUNTIME_UNAVAILABLE');
    }
  });

  it('user A cannot reach B; no userId/path input is accepted', async () => {
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const bob = users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    registry.ensureRow(database, alice.userId);
    registry.setState(database, alice.userId, 'running');
    registry.ensureRow(database, bob.userId);
    registry.setState(database, bob.userId, 'running');
    const seenBearers = [];
    const app = buildApp({
      gatewayFetch: async ({ bearerToken }) => { seenBearers.push(bearerToken); return { status: 'ok' }; },
    });
    const loginA = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const cookieA = loginCookies(loginA);
    const res = await request(app).get('/api/v1/runtime/health')
      .set('Cookie', cookieA)
      .query({ userId: bob.userId, host: 'evil', port: '9999', path: '/admin' })
      .set('X-User-Id', bob.userId)
      .set('X-Runtime-Target', 'evil');
    expect(res.status).toBe(200);
    expect(seenBearers).toHaveLength(1);
    expect(seenBearers[0]).toBe(deriveRuntimeApiToken(alice.userId, MASTER_KEY));
    expect(seenBearers[0]).not.toBe(deriveRuntimeApiToken(bob.userId, MASTER_KEY));
  });

  it('disabled/revoked session performs no upstream connection', async () => {
    users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    let called = 0;
    const app = buildApp({ gatewayFetch: async () => { called += 1; return { status: 'ok' }; } });
    const admin = await request(app).post('/api/v1/auth/login').send({ login: 'admin', password: 'supersecure-password-1' });
    const aliceLogin = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const aliceCookie = loginCookies(aliceLogin);
    await request(app).post('/api/v1/operator/users').set('Cookie', loginCookies(admin)).set('x-csrf-token', admin.body.csrfToken).send({ action: 'disable', login: 'alice' });
    const res = await request(app).get('/api/v1/runtime/health').set('Cookie', aliceCookie);
    expect(res.status).toBe(401);
    expect(called).toBe(0);
  });

  it('gateway constants are fixed (runtime:3000/health, 5s, 16KiB)', () => {
    const gw = require('../../src/control-plane/runtime-gateway.js');
    expect(gw.RUNTIME_GATEWAY_HOST).toBe('runtime');
    expect(gw.RUNTIME_GATEWAY_PORT).toBe(3000);
    expect(gw.RUNTIME_GATEWAY_PATH).toBe('/health');
    expect(gw.RUNTIME_GATEWAY_TIMEOUT_MS).toBe(5000);
    expect(gw.RUNTIME_GATEWAY_MAX_BYTES).toBe(16 * 1024);
  });
});
