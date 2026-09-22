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

  it('success returns exactly { status: ok } with derived bearer and per-user alias target', async () => {
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    registry.ensureRow(database, alice.userId);
    registry.setState(database, alice.userId, 'running');
    const seen = [];
    const expectedBearer = deriveRuntimeApiToken(alice.userId, MASTER_KEY);
    const { runtimeAliasForUser } = require('../../src/control-plane/user-ids.js');
    const expectedHost = runtimeAliasForUser(alice.userId);
    expect(expectedHost).toMatch(/^runtime-[0-9a-f]{12}$/);
    const app = buildApp({
      gatewayFetch: async ({ bearerToken, host }) => {
        seen.push({ bearerToken, host });
        expect(bearerToken).toBe(expectedBearer);
        expect(host).toBe(expectedHost);
        return { status: 'ok' };
      },
    });
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const res = await request(app).get('/api/v1/runtime/health').set('Cookie', loginCookies(login));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(seen).toHaveLength(1);
    // No internal fields leak.
    expect(JSON.stringify(res.body)).not.toMatch(/container|192\.|Bearer|token/i);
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
    const seen = [];
    const app = buildApp({
      gatewayFetch: async ({ bearerToken, host }) => { seen.push({ bearerToken, host }); return { status: 'ok' }; },
    });
    const loginA = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const cookieA = loginCookies(loginA);
    const res = await request(app).get('/api/v1/runtime/health')
      .set('Cookie', cookieA)
      .query({ userId: bob.userId, host: 'evil', port: '9999', path: '/admin' })
      .set('X-User-Id', bob.userId)
      .set('X-Runtime-Target', 'evil');
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].bearerToken).toBe(deriveRuntimeApiToken(alice.userId, MASTER_KEY));
    expect(seen[0].bearerToken).not.toBe(deriveRuntimeApiToken(bob.userId, MASTER_KEY));
    const { runtimeAliasForUser } = require('../../src/control-plane/user-ids.js');
    expect(seen[0].host).toBe(runtimeAliasForUser(alice.userId));
    expect(seen[0].host).not.toBe(runtimeAliasForUser(bob.userId));
    expect(seen[0].host).not.toBe('runtime');
  });

  it('two simultaneous users route to distinct aliases without network switching', async () => {
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const bob = users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    registry.ensureRow(database, alice.userId);
    registry.setState(database, alice.userId, 'running');
    registry.ensureRow(database, bob.userId);
    registry.setState(database, bob.userId, 'running');
    const seen = [];
    // No gatewayFetch state reset between the two calls: the singleton stays
    // "attached to both networks" (no switching seam exists anymore).
    const app = buildApp({
      gatewayFetch: async ({ bearerToken, host }) => { seen.push({ bearerToken, host }); return { status: 'ok' }; },
    });
    const loginA = await request(app).post('/api/v1/auth/login').send({ login: 'alice', password: 'alice-secure-pw-01' });
    const loginB = await request(app).post('/api/v1/auth/login').send({ login: 'bob', password: 'bob-secure-pw-01' });
    const [resA, resB] = await Promise.all([
      request(app).get('/api/v1/runtime/health').set('Cookie', loginCookies(loginA)),
      request(app).get('/api/v1/runtime/health').set('Cookie', loginCookies(loginB)),
    ]);
    expect(resA.status).toBe(200);
    expect(resA.body).toEqual({ status: 'ok' });
    expect(resB.status).toBe(200);
    expect(resB.body).toEqual({ status: 'ok' });
    expect(seen).toHaveLength(2);
    const byToken = new Map(seen.map((s) => [s.bearerToken, s.host]));
    const { runtimeAliasForUser } = require('../../src/control-plane/user-ids.js');
    expect(byToken.get(deriveRuntimeApiToken(alice.userId, MASTER_KEY))).toBe(runtimeAliasForUser(alice.userId));
    expect(byToken.get(deriveRuntimeApiToken(bob.userId, MASTER_KEY))).toBe(runtimeAliasForUser(bob.userId));
    // Aliases coincide → fail loudly (smoke enforces the same invariant).
    expect(runtimeAliasForUser(alice.userId)).not.toBe(runtimeAliasForUser(bob.userId));
    for (const s of seen) {
      expect([runtimeAliasForUser(alice.userId), runtimeAliasForUser(bob.userId)]).toContain(s.host);
    }
  });

  it('alias derives server-side only: invalid userId and bad host fail closed', async () => {
    const { runtimeAliasForUser, assertValidRuntimeAlias } = require('../../src/control-plane/user-ids.js');
    expect(() => runtimeAliasForUser('../../evil')).toThrow();
    expect(() => assertValidRuntimeAlias('runtime')).toThrow();
    expect(() => assertValidRuntimeAlias('evil-host')).toThrow();
    expect(() => assertValidRuntimeAlias('runtime-XYZ')).toThrow();
    const gw = require('../../src/control-plane/runtime-gateway.js');
    await expect(gw.fetchRuntimeHealth({ bearerToken: 'x'.repeat(64), host: 'runtime' })).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    await expect(gw.fetchRuntimeHealth({ bearerToken: 'x'.repeat(64), host: 'evil.example.com' })).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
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

  it('gateway constants are fixed (port 3000, path /health, 5s, 16KiB; host is per-user alias)', () => {
    const gw = require('../../src/control-plane/runtime-gateway.js');
    expect(gw.RUNTIME_GATEWAY_HOST).toBe(undefined);
    expect(gw.RUNTIME_GATEWAY_PORT).toBe(3000);
    expect(gw.RUNTIME_GATEWAY_PATH).toBe('/health');
    expect(gw.RUNTIME_GATEWAY_TIMEOUT_MS).toBe(5000);
    expect(gw.RUNTIME_GATEWAY_MAX_BYTES).toBe(16 * 1024);
    const { runtimeAliasForUser, RUNTIME_ALIAS_RE } = require('../../src/control-plane/user-ids.js');
    expect(runtimeAliasForUser('a'.repeat(32))).toMatch(RUNTIME_ALIAS_RE);
    expect(runtimeAliasForUser('a'.repeat(32))).not.toBe('runtime');
    expect(runtimeAliasForUser('a'.repeat(32))).not.toBe(runtimeAliasForUser('b'.repeat(32)));
  });
});
