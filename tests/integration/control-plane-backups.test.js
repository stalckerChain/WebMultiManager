import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

const cpDb = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');
const registry = require('../../src/control-plane/registry.js');
const { createControlPlaneRouter } = require('../../src/control-plane/routes.js');

const MASTER_KEY = 'backup-test-master-key-0123456789abcdef';

let tmpDir;
let database;
let cpBackupDir;

function unavailable() {
  return Object.assign(new Error('timeout'), { code: 'RUNTIME_UNAVAILABLE' });
}

function upstreamError(status, body = null) {
  return Object.assign(new Error(`upstream ${status}`), {
    code: 'RUNTIME_UPSTREAM',
    upstreamStatus: status,
    upstreamBody: body,
  });
}

// In-memory fake runtime for the user contour.
function makeRuntimeStore() {
  const files = new Map();
  files.set('app_20261014_101010.db', Buffer.from('runtime-backup-bytes'));
  return {
    files,
    async call(call) {
      if (call.op === 'listBackups') {
        return {
          status: 200,
          body: [...files.entries()].map(([filename, buf]) => ({
            filename,
            size: buf.length,
            created_at: '2026-10-14T10:10:10.000Z',
            integrity: 'ok',
          })),
        };
      }
      if (call.op === 'downloadBackup') {
        const buf = files.get(call.filename);
        if (!buf) throw upstreamError(404);
        return { status: 200, body: buf };
      }
      throw unavailable();
    },
  };
}

function buildApp({ backupRequest, cpBackupDir: dir } = {}) {
  if (dir) process.env.WEBMM_CP_DB_PATH = path.join(tmpDir, 'cp.db');
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/v1', createControlPlaneRouter({
    provisionerCall: async () => ({ runtimeId: 'rt-x', state: 'running' }),
    runtimeAuthKey: MASTER_KEY,
    backupRequest: backupRequest || (async () => { throw unavailable(); }),
  }));
  return app;
}

function loginCookies(res) {
  return res.headers['set-cookie'][0].split(';')[0];
}

function writeCpBackup(name, content) {
  fs.writeFileSync(path.join(cpBackupDir, name), content);
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-bk-'));
  process.env.WEBMM_CP_DB_PATH = path.join(tmpDir, 'cp.db');
  process.env.WEBMM_RUNTIME_AUTH_KEY = MASTER_KEY;
  cpBackupDir = path.join(tmpDir, 'backups');
  fs.mkdirSync(cpBackupDir, { recursive: true });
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

async function loginAdmin(app) {
  const res = await request(app).post('/api/v1/auth/login').send({ login: 'admin', password: 'supersecure-password-1' });
  return { cookie: loginCookies(res), csrf: res.body.csrfToken };
}

describe('control-plane backup export (WMM-20261014-06)', () => {
  it('401 without session on all four endpoints; no runtime contact', async () => {
    let called = 0;
    const runtime = makeRuntimeStore();
    const app = buildApp({
      backupRequest: async (c) => { called += 1; return runtime.call(c); },
      cpBackupDir,
    });
    for (const p of [
      '/api/v1/backups',
      '/api/v1/backups/app_20261014_101010.db',
      '/api/v1/operator/backups',
      '/api/v1/operator/backups/app_20261014_101010.db',
    ]) {
      expect((await request(app).get(p)).status, p).toBe(401);
    }
    expect(called).toBe(0);
  });

  it('403 for non-admin on operator endpoints; user endpoints stay 200', async () => {
    const runtime = makeRuntimeStore();
    const app = buildApp({
      backupRequest: async (c) => runtime.call(c),
      cpBackupDir,
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    expect((await request(app).get('/api/v1/operator/backups').set('Cookie', alice.cookie)).status).toBe(403);
    expect((await request(app).get('/api/v1/operator/backups/app_20261014_101010.db').set('Cookie', alice.cookie)).status).toBe(403);
    const own = await request(app).get('/api/v1/backups').set('Cookie', alice.cookie);
    expect(own.status).toBe(200);
    expect(own.body).toHaveLength(1);
    expect(own.body[0]).toEqual({
      filename: 'app_20261014_101010.db',
      size: 20,
      created_at: '2026-10-14T10:10:10.000Z',
      integrity: 'ok',
    });
  });

  it('user download relays byte-for-byte with attachment headers; 404 indistinguishable', async () => {
    const runtime = makeRuntimeStore();
    const app = buildApp({
      backupRequest: async (c) => runtime.call(c),
      cpBackupDir,
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).get('/api/v1/backups/app_20261014_101010.db')
      .set('Cookie', alice.cookie)
      .buffer(true)
      .parse((r, cb) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/x-sqlite3');
    expect(res.headers['content-disposition']).toBe('attachment; filename="app_20261014_101010.db"');
    expect(crypto.createHash('sha256').update(res.body).digest('hex'))
      .toBe(crypto.createHash('sha256').update(Buffer.from('runtime-backup-bytes')).digest('hex'));

    const missing = await request(app).get('/api/v1/backups/app_20991231_235959.db').set('Cookie', alice.cookie);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('BACKUP_NOT_FOUND');
    // No filesystem path or reason leaks.
    expect(JSON.stringify(missing.body)).not.toContain(tmpDir);
    expect(JSON.stringify(missing.body)).not.toContain('backups');
  });

  it('invalid filename and query strings are 400 before runtime contact', async () => {
    let called = 0;
    const runtime = makeRuntimeStore();
    const app = buildApp({
      backupRequest: async (c) => { called += 1; return runtime.call(c); },
      cpBackupDir,
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    for (const p of [
      '/api/v1/backups/../../etc/passwd',
      '/api/v1/backups/notes.txt',
      '/api/v1/backups/app_20261014_101010.db%00.txt',
      '/api/v1/backups?x=1',
      '/api/v1/backups/app_20261014_101010.db?download=1',
    ]) {
      const res = await request(app).get(p).set('Cookie', alice.cookie);
      // Express default 404 for path-trick forms; our 400 for query strings.
      expect([400, 404], p).toContain(res.status);
    }
    // The single valid list call from earlier tests aside, hostile names
    // never produced a gateway call.
    expect(called).toBe(0);
  });

  it('runtime not running: 409 before any gateway contact', async () => {
    let called = 0;
    const app = buildApp({
      backupRequest: async () => { called += 1; throw unavailable(); },
      cpBackupDir,
    });
    const created = users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    registry.ensureRow(database, created.userId);
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'bob', password: 'bob-secure-pw-01' });
    const cookie = loginCookies(login);
    for (const p of ['/api/v1/backups', '/api/v1/backups/app_20261014_101010.db']) {
      const res = await request(app).get(p).set('Cookie', cookie);
      expect(res.status, p).toBe(409);
      expect(res.body.error.code, p).toBe('RUNTIME_NOT_READY');
    }
    expect(called).toBe(0);
  });

  it('malformed upstream list -> 503 RUNTIME_UNAVAILABLE', async () => {
    const app = buildApp({
      backupRequest: async () => ({ status: 200, body: { not: 'array' } }),
      cpBackupDir,
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).get('/api/v1/backups').set('Cookie', alice.cookie);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('RUNTIME_UNAVAILABLE');
  });

  it('gateway unreachable -> 503 RUNTIME_UNAVAILABLE', async () => {
    const app = buildApp({
      backupRequest: async () => { throw unavailable(); },
      cpBackupDir,
    });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).get('/api/v1/backups').set('Cookie', alice.cookie);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('RUNTIME_UNAVAILABLE');
  });

  it('admin endpoints read the CP-local directory: list, download, symlink 404', async () => {
    writeCpBackup('app_20261014_101010.db', 'cp-backup-bytes');
    fs.writeFileSync(path.join(cpBackupDir, 'app_20261014_101010.sidecar.json'), JSON.stringify({ created_at: '2026-10-14T10:10:10.000Z', integrity: 'ok' }));
    fs.writeFileSync(path.join(tmpDir, 'secret.db'), 'secret');
    fs.symlinkSync(path.join(tmpDir, 'secret.db'), path.join(cpBackupDir, 'app_20261014_101012.db'));
    const app = buildApp({ cpBackupDir });
    const admin = await loginAdmin(app);

    const list = await request(app).get('/api/v1/operator/backups').set('Cookie', admin.cookie);
    expect(list.status).toBe(200);
    expect(list.body).toEqual([{
      filename: 'app_20261014_101010.db',
      size: 15,
      created_at: '2026-10-14T10:10:10.000Z',
      integrity: 'ok',
    }]);
    // The symlink entry is not listed and not downloadable.
    expect(list.body.some((b) => b.filename === 'app_20261014_101012.db')).toBe(false);

    const dl = await request(app).get('/api/v1/operator/backups/app_20261014_101010.db')
      .set('Cookie', admin.cookie)
      .buffer(true)
      .parse((r, cb) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(dl.status).toBe(200);
    expect(dl.headers['content-disposition']).toBe('attachment; filename="app_20261014_101010.db"');
    expect(dl.body.toString()).toBe('cp-backup-bytes');

    const escaped = await request(app).get('/api/v1/operator/backups/app_20261014_101012.db').set('Cookie', admin.cookie);
    expect(escaped.status).toBe(404);
    expect(escaped.body.error.code).toBe('BACKUP_NOT_FOUND');
    expect(JSON.stringify(escaped.body)).not.toContain('secret');
    expect(JSON.stringify(escaped.body)).not.toContain(tmpDir);

    const missing = await request(app).get('/api/v1/operator/backups/app_20991231_235959.db').set('Cookie', admin.cookie);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('BACKUP_NOT_FOUND');
  });

  it('admin list on a missing CP directory answers empty, not 500', async () => {
    fs.rmSync(cpBackupDir, { recursive: true, force: true });
    const app = buildApp({ cpBackupDir });
    const admin = await loginAdmin(app);
    const list = await request(app).get('/api/v1/operator/backups').set('Cookie', admin.cookie);
    expect(list.status).toBe(200);
    expect(list.body).toEqual([]);
  });

  it('admin endpoints reject query strings with 400', async () => {
    writeCpBackup('app_20261014_101010.db', 'x');
    const app = buildApp({ cpBackupDir });
    const admin = await loginAdmin(app);
    expect((await request(app).get('/api/v1/operator/backups?x=1').set('Cookie', admin.cookie)).status).toBe(400);
    expect((await request(app).get('/api/v1/operator/backups/app_20261014_101010.db?x=1').set('Cookie', admin.cookie)).status).toBe(400);
  });

  it('no CSRF needed on GET (safe method), and no mutation method exists', async () => {
    const app = buildApp({ cpBackupDir });
    const admin = await loginAdmin(app);
    // GET without CSRF header succeeds.
    expect((await request(app).get('/api/v1/operator/backups').set('Cookie', admin.cookie)).status).toBe(200);
    // Mutations match no route (Express default 404).
    expect((await request(app).post('/api/v1/backups')).status).toBe(404);
    expect((await request(app).delete('/api/v1/backups/app_20261014_101010.db')).status).toBe(404);
    expect((await request(app).post('/api/v1/operator/backups')).status).toBe(404);
  });
});
