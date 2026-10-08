import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';
const { v4: uuidv4 } = require('uuid');

/**
 * WMM-20261009-02: dispatch-status endpoints (self isolation + admin liveness).
 */

const cpDb = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');
const arbiter = require('../../src/control-plane/scheduler-arbiter.js');
const { createControlPlaneRouter } = require('../../src/control-plane/routes.js');

let tmpDir;
let database;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createControlPlaneRouter({ provisionerCall: async () => ({}) }));
  return app;
}

function loginCookies(res) {
  return res.headers['set-cookie'][0].split(';')[0];
}

async function login(app, loginName, password) {
  const res = await request(app).post('/api/v1/auth/login').send({ login: loginName, password });
  expect(res.status).toBe(200);
  return { cookie: loginCookies(res), csrf: res.body.csrfToken };
}

function addOfferGrant(userId, profileId = 'prof-1') {
  const offerId = uuidv4();
  database.prepare(
    'INSERT INTO cp_schedule_offers (offer_id, user_id, run_id, profile_id, task_ids_json, planned_at, status) ' +
    "VALUES (?, ?, ?, ?, ?, ?, 'offered')"
  ).run(offerId, userId, uuidv4(), profileId, JSON.stringify([uuidv4()]), new Date().toISOString());
  const grantId = uuidv4();
  database.prepare(
    'INSERT INTO cp_dispatch_grants (grant_id, user_id, offer_id, issued_at, hold_until, released_at, state) ' +
    "VALUES (?, ?, ?, ?, ?, NULL, 'active')"
  ).run(grantId, userId, offerId, new Date().toISOString(), new Date(Date.now() + 900000).toISOString());
  return { offerId, grantId };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-cp-dispatch-'));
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

describe('dispatch-status endpoints (WMM-20261009-02)', () => {
  it('self sees only own grants/heartbeat/slots, never чужое', async () => {
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const bob = users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    const { grantId } = addOfferGrant(alice.userId, 'prof-A');
    addOfferGrant(bob.userId, 'prof-B');
    arbiter.recordHeartbeat(database, alice.userId, 'running');

    const app = buildApp();
    const a = await login(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).get('/api/v1/dispatch/status').set('Cookie', a.cookie).expect(200);
    expect(res.body.grants).toHaveLength(1);
    expect(res.body.grants[0]).toMatchObject({ grantId, profileId: 'prof-A' });
    expect(typeof res.body.grants[0].holdUntil).toBe('string');
    expect(res.body.heartbeat).toMatchObject({ state: 'running', alive: true });
    expect(res.body.slots).toEqual({ used: 2, max: expect.any(Number) });
    expect(typeof res.body.paused).toBe('boolean');
    expect(res.body.limits).toMatchObject({ manualLimit: 1, scheduledLimit: 1 });
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/bob|prof-B|password|secret|socket|\/var\/|\/run\/|\.sock/i);
  });

  it('heartbeat is null without beats; grants empty without grants', async () => {
    users.createUser(database, { login: 'carol', password: 'carol-secure-pw-01' });
    const app = buildApp();
    const c = await login(app, 'carol', 'carol-secure-pw-01');
    const res = await request(app).get('/api/v1/dispatch/status').set('Cookie', c.cookie).expect(200);
    expect(res.body.grants).toEqual([]);
    expect(res.body.heartbeat).toBeNull();
  });

  it('admin sees runners liveness; non-admin gets 403', async () => {
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    arbiter.recordHeartbeat(database, alice.userId, 'waiting');
    addOfferGrant(alice.userId);

    const app = buildApp();
    const adm = await login(app, 'admin', 'supersecure-password-1');
    const adminRes = await request(app).get('/api/v1/operator/dispatch').set('Cookie', adm.cookie).expect(200);
    expect(typeof adminRes.body.maxConcurrentRuntimes).toBe('number');
    expect(Array.isArray(adminRes.body.runners)).toBe(true);
    const ra = adminRes.body.runners.find((r) => r.login === 'alice');
    expect(ra).toMatchObject({ state: 'waiting', alive: true, activeGrants: 1 });
    expect(JSON.stringify(adminRes.body)).not.toMatch(/password|secret|socket|\/var\/|\/run\/|\.sock/i);

    const a = await login(app, 'alice', 'alice-secure-pw-01');
    await request(app).get('/api/v1/operator/dispatch').set('Cookie', a.cookie).expect(403);
  });

  it('status requires a session', async () => {
    const app = buildApp();
    await request(app).get('/api/v1/dispatch/status').expect(401);
  });
});
