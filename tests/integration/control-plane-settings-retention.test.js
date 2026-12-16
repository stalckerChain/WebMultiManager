import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * WMM-20261216-02: CP-роуты log retention (TS §23.4, FR6, контракт §6).
 *
 * Гейты: requireSession (401), CSRF на мутациях (403), валидация до
 * апстрима (400 INVALID_RETENTION), 409 CLEANUP_IN_PROGRESS, upstream-down
 * → 502 RUNTIME_UNAVAILABLE, аудит log_retention_update / log_retention_run
 * (без путей), allowlist DTO (мусор апстрима не ретранслируется).
 * Харнесс — tests/integration/control-plane-system-status.test.js.
 */

const cpDb = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');
const registry = require('../../src/control-plane/registry.js');
const { createControlPlaneRouter } = require('../../src/control-plane/routes.js');
const { logger } = require('../../src/logger');

const RUNTIME_AUTH_KEY = 'test-runtime-auth-key-0123456789abcdefgh';

const POLICY = {
  log_retention_days: 30,
  log_retention_max_bytes: 1073741824,
  last_cleanup: { at: '2026-12-16T10:00:00.000Z', removed: 2, freed_bytes: 4096 },
};

let tmpDir;
let database;
let adminUserId;
let retentionCalls;

function buildApp(overrides = {}) {
  retentionCalls = [];
  const runResult = overrides.retentionRunResult || {
    removed: 2, freed_bytes: 4096, skipped_active: 1,
    last_cleanup: { at: '2026-12-16T10:00:00.000Z', removed: 2, freed_bytes: 4096 },
  };
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createControlPlaneRouter({
    provisionerCall: async () => ({}),
    runtimeAuthKey: RUNTIME_AUTH_KEY,
    retentionRequest: async (call) => {
      retentionCalls.push(call);
      if (overrides.retentionError) throw new Error('boom');
      if (overrides.retentionStatus) {
        return Promise.reject(Object.assign(new Error('upstream'), {
          code: 'RUNTIME_UPSTREAM',
          upstreamStatus: overrides.retentionStatus,
          upstreamBody: overrides.retentionBody,
        }));
      }
      const body = call.op === 'runLogCleanup' ? runResult : (overrides.retentionPolicy || POLICY);
      return { status: 200, body };
    },
    ...overrides.routerOptions,
  }));
  return app;
}

async function login(app, loginName = 'admin', password = 'supersecure-password-1') {
  const res = await request(app).post('/api/v1/auth/login').send({ login: loginName, password });
  expect(res.status).toBe(200);
  return {
    cookie: res.headers['set-cookie'][0].split(';')[0],
    csrf: res.body.csrfToken,
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-cp-retention-'));
  process.env.WEBMM_CP_DB_PATH = path.join(tmpDir, 'cp.db');
  database = cpDb.initControlPlaneDb();
  const boot = users.ensureBootstrapAdmin(database, {
    WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'admin',
    WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'supersecure-password-1',
  });
  adminUserId = boot.user.userId;
  // profileContext требует running-реестр владельца сессии.
  registry.setState(database, adminUserId, 'running');
});

afterEach(() => {
  try { cpDb.closeControlPlaneDb(); } catch { /* ignore */ }
  delete process.env.WEBMM_CP_DB_PATH;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('GET /api/v1/settings/retention', () => {
  it('без сессии -> 401', async () => {
    const app = buildApp();
    const res = await request(app).get('/api/v1/settings/retention');
    expect(res.status).toBe(401);
    expect(retentionCalls).toHaveLength(0);
  });

  it('сессия: 200 + allowlist-DTO (log_*-поля, last_cleanup); мусор апстрима не проходит', async () => {
    const app = buildApp();
    const { cookie } = await login(app);
    const res = await request(app).get('/api/v1/settings/retention').set('Cookie', cookie);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(POLICY);
    expect(retentionCalls).toHaveLength(1);
    expect(retentionCalls[0]).toMatchObject({ op: 'getLogRetention' });
    expect(typeof retentionCalls[0].bearerToken).toBe('string');
    expect(retentionCalls[0].bearerToken.length).toBeGreaterThan(10);

    // Мусорный апстрим (не объект / вне диапазона) -> 502, не 200 с мусором.
    const bad = buildApp({ retentionPolicy: { log_retention_days: 'x' } });
    const badRes = await request(bad).get('/api/v1/settings/retention').set('Cookie', cookie);
    expect(badRes.status).toBe(502);
    expect(badRes.body.error.code).toBe('RUNTIME_UNAVAILABLE');
  });

  it('query-параметры -> 400 INVALID_RETENTION (без вызова апстрима)', async () => {
    const app = buildApp();
    const { cookie } = await login(app);
    const res = await request(app).get('/api/v1/settings/retention?x=1').set('Cookie', cookie);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_RETENTION');
    expect(retentionCalls).toHaveLength(0);
  });

  it('runtime упал -> 502 RUNTIME_UNAVAILABLE (контракт §6)', async () => {
    const app = buildApp({ retentionError: true });
    const { cookie } = await login(app);
    const res = await request(app).get('/api/v1/settings/retention').set('Cookie', cookie);
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('RUNTIME_UNAVAILABLE');
  });
});

describe('PUT /api/v1/settings/retention (CSRF-мутация)', () => {
  it('без CSRF -> 403', async () => {
    const app = buildApp();
    const { cookie } = await login(app);
    const res = await request(app)
      .put('/api/v1/settings/retention')
      .set('Cookie', cookie)
      .send({ log_retention_days: 7 });
    expect(res.status).toBe(403);
    expect(retentionCalls).toHaveLength(0);
  });

  it('невалидный PUT (дни=0) -> 400 INVALID_RETENTION до апстрима', async () => {
    const app = buildApp();
    const { cookie, csrf } = await login(app);
    const res = await request(app)
      .put('/api/v1/settings/retention')
      .set({ Cookie: cookie, 'x-csrf-token': csrf })
      .send({ log_retention_days: 0 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_RETENTION');
    expect(retentionCalls).toHaveLength(0);

    // Граница сверху тоже закрыта; мусорные типы тоже.
    for (const body of [{ log_retention_days: 3651 }, { log_retention_max_bytes: 1 }, { log_retention_days: 'abc' }, {}]) {
      const r = await request(app)
        .put('/api/v1/settings/retention')
        .set({ Cookie: cookie, 'x-csrf-token': csrf })
        .send(body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body.error.code).toBe('INVALID_RETENTION');
    }
    expect(retentionCalls).toHaveLength(0);
  });

  it('валидный PUT -> 200, оп и payload фиксированы; аудит log_retention_update', async () => {
    const records = [];
    const original = logger.info;
    logger.info = function spy(obj, ...rest) {
      if (obj && obj.audit) records.push(obj);
      return original.call(this, obj, ...rest);
    };
    try {
      const app = buildApp();
      const { cookie, csrf } = await login(app);
      const res = await request(app)
        .put('/api/v1/settings/retention')
        .set({ Cookie: cookie, 'x-csrf-token': csrf })
        .send({ log_retention_days: 7 });

      expect(res.status).toBe(200);
      expect(res.body).toEqual(POLICY);
      expect(retentionCalls).toHaveLength(1);
      expect(retentionCalls[0]).toMatchObject({
        op: 'updateLogRetention',
        body: { log_retention_days: 7 },
      });

      const update = records.find((r) => r.audit === 'log_retention_update');
      expect(update).toBeTruthy();
      expect(update.result).toBe('ok');
      expect(typeof update.userId).toBe('string');
      // Аудит без путей и тел апстрима (FR8).
      expect(JSON.stringify(update)).not.toContain('/api/');
    } finally {
      logger.info = original;
    }
  });

  it('апстрим 400 -> 400 INVALID_RETENTION; апстрим 409 -> 409 CLEANUP_IN_PROGRESS', async () => {
    const down = buildApp({ retentionStatus: 400, retentionBody: { error: 'INVALID_RETENTION: bad' } });
    const { cookie, csrf } = await login(down);
    const r400 = await request(down)
      .put('/api/v1/settings/retention')
      .set({ Cookie: cookie, 'x-csrf-token': csrf })
      .send({ log_retention_days: 7 });
    expect(r400.status).toBe(400);
    expect(r400.body.error.code).toBe('INVALID_RETENTION');

    const busy = buildApp({ retentionStatus: 409, retentionBody: { error: 'CLEANUP_IN_PROGRESS' } });
    const { cookie: c2, csrf: t2 } = await login(busy);
    const r409 = await request(busy)
      .put('/api/v1/settings/retention')
      .set({ Cookie: c2, 'x-csrf-token': t2 })
      .send({ log_retention_days: 7 });
    expect(r409.status).toBe(409);
    expect(r409.body.error.code).toBe('CLEANUP_IN_PROGRESS');
  });
});

describe('POST /api/v1/settings/retention/run', () => {
  it('без CSRF -> 403; сессия+CSRF -> 200 {removed, freed_bytes, skipped_active, last_cleanup}', async () => {
    const app = buildApp();
    const { cookie, csrf } = await login(app);

    const denied = await request(app)
      .post('/api/v1/settings/retention/run')
      .set({ Cookie: cookie })
      .send({});
    expect(denied.status).toBe(403);
    expect(retentionCalls).toHaveLength(0);

    const ok = await request(app)
      .post('/api/v1/settings/retention/run')
      .set({ Cookie: cookie, 'x-csrf-token': csrf })
      .send({});
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({
      removed: 2,
      freed_bytes: 4096,
      skipped_active: 1,
      last_cleanup: { at: '2026-12-16T10:00:00.000Z', removed: 2, freed_bytes: 4096 },
    });
    expect(retentionCalls).toHaveLength(1);
    expect(retentionCalls[0]).toMatchObject({
      op: 'runLogCleanup',
      body: {},
    });
    expect(typeof retentionCalls[0].timeoutMs).toBe('number');
    expect(retentionCalls[0].timeoutMs).toBeGreaterThanOrEqual(30000);
  });

  it('непустое тело -> 400 до апстрима', async () => {
    const app = buildApp();
    const { cookie, csrf } = await login(app);
    const res = await request(app)
      .post('/api/v1/settings/retention/run')
      .set({ Cookie: cookie, 'x-csrf-token': csrf })
      .send({ force: true });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_RETENTION');
    expect(retentionCalls).toHaveLength(0);
  });

  it('мусорный апстрим -> 502; аудит log_retention_run без путей', async () => {
    const records = [];
    const original = logger.info;
    logger.info = function spy(obj, ...rest) {
      if (obj && obj.audit) records.push(obj);
      return original.call(this, obj, ...rest);
    };
    try {
      // Тело апстрима без removed/freed_bytes — бад-апстрим -> 502.
      const app = buildApp({ retentionRunResult: { nope: true } });
      const { cookie, csrf } = await login(app);
      const res = await request(app)
        .post('/api/v1/settings/retention/run')
        .set({ Cookie: cookie, 'x-csrf-token': csrf })
        .send({});
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('RUNTIME_UNAVAILABLE');

      const auditRec = records.find((r) => r.audit === 'log_retention_run');
      expect(auditRec).toBeTruthy();
      expect(auditRec.result).toBe('unavailable');
      expect(JSON.stringify(auditRec)).not.toContain('/api/');
    } finally {
      logger.info = original;
    }

    const busy = buildApp({ retentionStatus: 409, retentionBody: { error: 'CLEANUP_IN_PROGRESS' } });
    const { cookie: c2, csrf: t2 } = await login(busy);
    const r409 = await request(busy)
      .post('/api/v1/settings/retention/run')
      .set({ Cookie: c2, 'x-csrf-token': t2 })
      .send({});
    expect(r409.status).toBe(409);
    expect(r409.body.error.code).toBe('CLEANUP_IN_PROGRESS');
  });
});
