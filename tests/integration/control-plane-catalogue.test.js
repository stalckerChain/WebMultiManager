import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const cpDb = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');
const { createControlPlaneRouter } = require('../../src/control-plane/routes.js');

const MASTER_KEY = 'catalogue-test-master-key-0123456789abcdef';

let tmpDir;
let database;
let catalogueRoot;
let policyPath;

function manifest(projectId, overrides = {}) {
  return {
    manifestFormat: 'webmm-automation-project',
    manifestVersion: 1,
    projectId,
    displayName: `Project ${projectId}`,
    version: '1.2.3',
    entrypoint: 'main.py',
    timeoutSeconds: 120,
    ...overrides,
  };
}

function makeProject(projectId, overrides = {}) {
  const dir = path.join(catalogueRoot, 'projects', projectId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'main.py'), '# entry\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(manifest(projectId, overrides)), 'utf8');
}

function buildApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/v1', createControlPlaneRouter({
    provisionerCall: async () => { throw Object.assign(new Error('must not call provisioner'), { code: 'PROVISIONER_UNAVAILABLE' }); },
    runtimeAuthKey: MASTER_KEY,
    runtimeRequest: async () => { throw new Error('must not call runtime'); },
    catalogue: { catalogueRoot, policyPath },
  }));
  return app;
}

function loginCookies(res) {
  return res.headers['set-cookie'][0].split(';')[0];
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-cat-'));
  catalogueRoot = path.join(tmpDir, 'automation');
  policyPath = path.join(tmpDir, 'policy', 'enabled-projects.txt');
  fs.mkdirSync(path.join(catalogueRoot, 'projects'), { recursive: true });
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

async function loginAs(app, login, password, role = null) {
  if (role) {
    // create directly when needed (admin bootstrap already exists)
    try { users.createUser(database, { login, password, role }); } catch { /* exists */ }
  } else if (login !== 'admin') {
    users.createUser(database, { login, password });
  }
  const res = await request(app).post('/api/v1/auth/login').send({ login, password });
  return { cookie: loginCookies(res), csrf: res.body.csrfToken, role: res.body.user.role };
}

describe('control-plane catalogue policy (WMM-20260929-01)', () => {
  it('denies unauthenticated access and enforces admin/CSRF without runtime contact', async () => {
    makeProject('demo-1');
    const app = buildApp();
    expect((await request(app).get('/api/v1/projects')).status).toBe(401);
    expect((await request(app).get('/api/v1/operator/projects')).status).toBe(401);
    const alice = await loginAs(app, 'alice', 'alice-secure-pw-01');
    // user cannot reach operator surfaces
    expect((await request(app).get('/api/v1/operator/projects').set('Cookie', alice.cookie)).status).toBe(403);
    const denied = await request(app).put('/api/v1/operator/projects/enabled')
      .set('Cookie', alice.cookie).send({ projectIds: ['demo-1'] });
    expect([403]).toContain(denied.status);
    // admin PUT without CSRF fails before any filesystem write
    const admin = await loginAs(app, 'admin', 'supersecure-password-1');
    const noCsrf = await request(app).put('/api/v1/operator/projects/enabled')
      .set('Cookie', admin.cookie).send({ projectIds: ['demo-1'] });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.error.code).toBe('CSRF_FAILED');
  });

  it('publishes only enabled+valid projects to users; admin sees all records', async () => {
    makeProject('demo-1');
    makeProject('demo-2');
    // invalid checkout stays visible to admin only
    const badDir = path.join(catalogueRoot, 'projects', 'demo-3');
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'project.json'), '{broken', 'utf8');
    const app = buildApp();
    const admin = await loginAs(app, 'admin', 'supersecure-password-1');
    const put = await request(app).put('/api/v1/operator/projects/enabled')
      .set('Cookie', admin.cookie).set('x-csrf-token', admin.csrf)
      .send({ projectIds: ['demo-1'] });
    expect(put.status).toBe(200);
    expect(put.body.enabled).toEqual(['demo-1']);

    const alice = await loginAs(app, 'alice', 'alice-secure-pw-01');
    const pub = await request(app).get('/api/v1/projects').set('Cookie', alice.cookie);
    expect(pub.status).toBe(200);
    expect(pub.body).toHaveLength(1);
    expect(pub.body[0].projectId).toBe('demo-1');
    // redaction: no entrypoint, path, source
    expect(JSON.stringify(pub.body)).not.toContain('main.py');
    expect(JSON.stringify(pub.body)).not.toContain(tmpDir);

    const op = await request(app).get('/api/v1/operator/projects').set('Cookie', admin.cookie);
    expect(op.status).toBe(200);
    const ids = op.body.projects.map((p) => p.projectId).sort();
    expect(ids).toEqual(['demo-1', 'demo-2', 'demo-3']);
    const demo3 = op.body.projects.find((p) => p.projectId === 'demo-3');
    expect(demo3.valid).toBe(false);
    expect(demo3.project).toBe(null);
    expect(JSON.stringify(op.body)).not.toContain('main.py');
    expect(JSON.stringify(op.body)).not.toContain(tmpDir);
    expect(typeof op.body.revision).toBe('string');
  });

  it('rejects query, bad bodies, unknown/invalid projects and preserves allowlist', async () => {
    makeProject('demo-1');
    const app = buildApp();
    const admin = await loginAs(app, 'admin', 'supersecure-password-1');
    const H = { Cookie: admin.cookie, 'x-csrf-token': admin.csrf };
    expect((await request(app).get('/api/v1/projects?x=1').set('Cookie', admin.cookie)).status).toBe(400);
    expect((await request(app).put('/api/v1/operator/projects/enabled?x=1').set(H).send({ projectIds: [] })).status).toBe(400);
    for (const body of [
      { projectIds: ['demo-1', 'demo-1'] },
      { projectIds: ['BAD_ID'] },
      { projectIds: 'demo-1' },
      { projectIds: [], extra: 1 },
    ]) {
      const res = await request(app).put('/api/v1/operator/projects/enabled').set(H).send(body);
      expect([400]).toContain(res.status);
    }
    const unknown = await request(app).put('/api/v1/operator/projects/enabled').set(H).send({ projectIds: ['ghost-1'] });
    expect([400, 404]).toContain(unknown.status);
    // failed updates preserve previous allowlist (still empty here)
    const op = await request(app).get('/api/v1/operator/projects').set('Cookie', admin.cookie);
    expect(op.body.enabled).toEqual([]);
  });

  it('stale If-Match conflicts instead of silently overwriting', async () => {
    makeProject('demo-1');
    makeProject('demo-2');
    const app = buildApp();
    const admin = await loginAs(app, 'admin', 'supersecure-password-1');
    const H = { Cookie: admin.cookie, 'x-csrf-token': admin.csrf };
    const first = await request(app).put('/api/v1/operator/projects/enabled').set(H).send({ projectIds: ['demo-1'] });
    expect(first.status).toBe(200);
    const rev1 = first.body.revision;
    const stale = await request(app).put('/api/v1/operator/projects/enabled')
      .set(H).set('If-Match', 'stale-revision').send({ projectIds: ['demo-2'] });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('POLICY_CONFLICT');
    const fresh = await request(app).put('/api/v1/operator/projects/enabled')
      .set(H).set('If-Match', rev1).send({ projectIds: ['demo-2'] });
    expect(fresh.status).toBe(200);
    expect(fresh.body.enabled).toEqual(['demo-2']);
  });
});
