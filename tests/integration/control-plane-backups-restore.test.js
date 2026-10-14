import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';

const cpDb = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');
const registry = require('../../src/control-plane/registry.js');
const { createControlPlaneRouter } = require('../../src/control-plane/routes.js');

const MASTER_KEY = 'backup-restore-test-master-key-012345';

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

function makeRuntimeDb(filePath) {
  const db = new Database(filePath);
  db.exec('CREATE TABLE profiles (id TEXT PRIMARY KEY, name TEXT)');
  db.prepare('INSERT INTO profiles (id, name) VALUES (?, ?)').run('p-1', 'restored-profile');
  db.close();
  return fs.readFileSync(filePath);
}

// In-memory fake runtime: restore-stage validates and answers 201;
// listBackups answers with restore_pending mirroring a marker flag.
function makeRuntimeStore() {
  const state = { staged: false };
  return {
    state,
    async call(call) {
      if (call.op === 'restoreStageBackup') {
        const buf = call.body;
        if (!Buffer.isBuffer(buf) || buf.length === 0) throw upstreamError(400);
        // Runtime-side validation of the uploaded bytes.
        const tmp = path.join(os.tmpdir(), `rt-stage-${process.pid}-${Date.now()}.db`);
        try {
          fs.writeFileSync(tmp, buf);
          const check = new Database(tmp, { readonly: true });
          const integrity = check.prepare('PRAGMA integrity_check').pluck().get();
          const tables = check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
          check.close();
          if (integrity !== 'ok' || !tables.includes('profiles')) throw upstreamError(400);
        } catch (err) {
          if (err.code === 'RUNTIME_UPSTREAM') throw err;
          throw upstreamError(400);
        } finally {
          try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        }
        state.staged = true;
        return { status: 201, body: { staged: 'staged-20261014_101010.db', restore_pending: true, size: buf.length } };
      }
      if (call.op === 'listBackups') {
        return {
          status: 200,
          body: [{
            filename: 'app_20261014_101010.db',
            size: 20,
            created_at: '2026-10-14T10:10:10.000Z',
            integrity: 'ok',
            restore_pending: state.staged,
            pending_filename: state.staged ? 'staged-20261014_101010.db' : null,
          }],
        };
      }
      throw unavailable();
    },
  };
}

function buildApp({ backupRequest } = {}) {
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

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-bkr-'));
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

describe('control-plane backup restore-stage (WMM-20261014-07)', () => {
  it('401 без сессии на restore-stage — без контакта с runtime', async () => {
    let called = 0;
    const runtime = makeRuntimeStore();
    const app = buildApp({ backupRequest: async (c) => { called += 1; return runtime.call(c); } });
    for (const p of ['/api/v1/backups/restore-stage', '/api/v1/operator/backups/restore-stage']) {
      const res = await request(app).post(p)
        .set('Content-Type', 'application/x-sqlite3')
        .send(Buffer.from('x'));
      expect(res.status, p).toBe(401);
    }
    expect(called).toBe(0);
  });

  it('403 не-админ на operator restore-stage', async () => {
    const runtime = makeRuntimeStore();
    const app = buildApp({ backupRequest: async (c) => runtime.call(c) });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).post('/api/v1/operator/backups/restore-stage')
      .set('Cookie', alice.cookie)
      .set('X-CSRF-Token', alice.csrf)
      .set('Content-Type', 'application/x-sqlite3')
      .send(Buffer.from('x'));
    expect(res.status).toBe(403);
  });

  it('runtime not running: 409 до контакта с gateway', async () => {
    let called = 0;
    const app = buildApp({ backupRequest: async () => { called += 1; throw unavailable(); } });
    const created = users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    registry.ensureRow(database, created.userId);
    const login = await request(app).post('/api/v1/auth/login').send({ login: 'bob', password: 'bob-secure-pw-01' });
    const res = await request(app).post('/api/v1/backups/restore-stage')
      .set('Cookie', loginCookies(login))
      .set('X-CSRF-Token', login.body.csrfToken)
      .set('Content-Type', 'application/x-sqlite3')
      .send(Buffer.from('x'));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RUNTIME_NOT_READY');
    expect(called).toBe(0);
  });

  it('403 без CSRF на POST restore-stage', async () => {
    const runtime = makeRuntimeStore();
    const app = buildApp({ backupRequest: async (c) => runtime.call(c) });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).post('/api/v1/backups/restore-stage')
      .set('Cookie', alice.cookie)
      .set('Content-Type', 'application/x-sqlite3')
      .send(Buffer.from('x'));
    expect(res.status).toBe(403);
  });

  it('400 чужой content-type — до gateway', async () => {
    let called = 0;
    const runtime = makeRuntimeStore();
    const app = buildApp({ backupRequest: async (c) => { called += 1; return runtime.call(c); } });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).post('/api/v1/backups/restore-stage')
      .set('Cookie', alice.cookie)
      .set('X-CSRF-Token', alice.csrf)
      .set('Content-Type', 'application/zip')
      .send(Buffer.from('x'));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_RESTORE_INPUT');
    expect(called).toBe(0);
  });

  it('201 валидный бэкап через user-контур — staged + restore_pending', async () => {
    const runtime = makeRuntimeStore();
    const app = buildApp({ backupRequest: async (c) => runtime.call(c) });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const valid = makeRuntimeDb(path.join(tmpDir, 'runtime.db'));
    const res = await request(app).post('/api/v1/backups/restore-stage')
      .set('Cookie', alice.cookie)
      .set('X-CSRF-Token', alice.csrf)
      .set('Content-Type', 'application/x-sqlite3')
      .send(valid);
    expect(res.status).toBe(201);
    expect(res.body.restore_pending).toBe(true);
    expect(res.body.staged).toBe('staged-20261014_101010.db');
  });

  it('400 битый бэкап через user-контур — upstream 400 маппится', async () => {
    const runtime = makeRuntimeStore();
    const app = buildApp({ backupRequest: async (c) => runtime.call(c) });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).post('/api/v1/backups/restore-stage')
      .set('Cookie', alice.cookie)
      .set('X-CSRF-Token', alice.csrf)
      .set('Content-Type', 'application/x-sqlite3')
      .send(Buffer.from('garbage-not-sqlite'));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_RESTORE_INPUT');
  });

  it('restore_pending проходит в list user-контура после stage', async () => {
    const runtime = makeRuntimeStore();
    const app = buildApp({ backupRequest: async (c) => runtime.call(c) });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    // Сначала stage.
    const valid = makeRuntimeDb(path.join(tmpDir, 'runtime.db'));
    await request(app).post('/api/v1/backups/restore-stage')
      .set('Cookie', alice.cookie)
      .set('X-CSRF-Token', alice.csrf)
      .set('Content-Type', 'application/x-sqlite3')
      .send(valid);
    const list = await request(app).get('/api/v1/backups').set('Cookie', alice.cookie);
    expect(list.status).toBe(200);
    expect(list.body[0].restore_pending).toBe(true);
    expect(list.body[0].pending_filename).toBe('staged-20261014_101010.db');
  });

  it('admin-local restore-stage: 201 + staged в CP-каталоге + маркер', async () => {
    const app = buildApp({});
    const admin = await loginAdmin(app);
    // Для admin-local валидация по cp_users: готовим cp-схему в
    // отдельном файле (WEBMM_CP_DB_PATH уже занят cp.db в tmpDir).
    const cpSrc = path.join(tmpDir, 'sub', 'cp-staged.db');
    fs.mkdirSync(path.dirname(cpSrc), { recursive: true });
    const cdb = new Database(cpSrc);
    cdb.exec('CREATE TABLE cp_users (user_id TEXT PRIMARY KEY)');
    cdb.close();
    const cpBuf = fs.readFileSync(cpSrc);

    const res = await request(app).post('/api/v1/operator/backups/restore-stage')
      .set('Cookie', admin.cookie)
      .set('X-CSRF-Token', admin.csrf)
      .set('Content-Type', 'application/x-sqlite3')
      .send(cpBuf);
    expect(res.status).toBe(201);
    expect(res.body.restore_pending).toBe(true);
    expect(res.body.staged).toMatch(/^staged-\d{8}_\d{6}(-\d+)?\.db$/);
    const stagedFile = path.join(cpBackupDir, 'restore', res.body.staged);
    expect(fs.existsSync(stagedFile)).toBe(true);
    expect(fs.existsSync(path.join(cpBackupDir, 'restore', 'restore.json'))).toBe(true);
  });

  it('admin-local restore-stage: 400 на файле чужой схемы (нет cp_users)', async () => {
    const app = buildApp({});
    const admin = await loginAdmin(app);
    // runtime-схема (profiles) не проходит cp-валидацию.
    const valid = makeRuntimeDb(path.join(tmpDir, 'runtime.db'));
    const res = await request(app).post('/api/v1/operator/backups/restore-stage')
      .set('Cookie', admin.cookie)
      .set('X-CSRF-Token', admin.csrf)
      .set('Content-Type', 'application/x-sqlite3')
      .send(valid);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_RESTORE_INPUT');
    // Ничего не сохранено: каталог restore/ существует (mkdir до
    // валидации), но внутри пусто — ни staged, ни маркера, ни tmp.
    const restoreContents = fs.readdirSync(path.join(cpBackupDir, 'restore'));
    expect(restoreContents).toEqual([]);
  });

  it('gateway unreachable -> 503 RUNTIME_UNAVAILABLE', async () => {
    const app = buildApp({ backupRequest: async () => { throw unavailable(); } });
    const alice = await createRunningUser(app, 'alice', 'alice-secure-pw-01');
    const valid = makeRuntimeDb(path.join(tmpDir, 'runtime.db'));
    const res = await request(app).post('/api/v1/backups/restore-stage')
      .set('Cookie', alice.cookie)
      .set('X-CSRF-Token', alice.csrf)
      .set('Content-Type', 'application/x-sqlite3')
      .send(valid);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('RUNTIME_UNAVAILABLE');
  });
});
