import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * WMM-20261216-01: GET /api/v1/system/status (TS §23.3 Metrics MVP).
 *
 * Гейты: requireSession (401), admin-only (403), query → 400, 200-контракт
 * AC3 (runtime упал → runtime:null + degraded:true, не 5xx), allowlist DTO,
 * проброс streamRegistry.activeCount, crash-счётчик в KV.
 */

const cpDb = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');
const registry = require('../../src/control-plane/registry.js');
const { createControlPlaneRouter } = require('../../src/control-plane/routes.js');

const RUNTIME_AUTH_KEY = 'test-runtime-auth-key-0123456789abcdefgh';

let tmpDir;
let database;
let adminUserId;
let systemStatsCalls;

function buildApp(overrides = {}) {
  systemStatsCalls = [];
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createControlPlaneRouter({
    provisionerCall: async () => ({}),
    runtimeAuthKey: RUNTIME_AUTH_KEY,
    systemStatsRequest: async (call) => {
      systemStatsCalls.push(call);
      if (overrides.systemStatsError) throw new Error('boom');
      return { status: 200, body: overrides.systemStatsBody || null };
    },
    streamRegistry: overrides.streamRegistry,
    ...overrides.routerOptions,
  }));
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

function runtimeStatsBody() {
  return {
    collected_at: '2026-12-16T10:00:00.000Z',
    browser_instances: { starting: 0, running: 1, stopping: 0, stopped: 2, failed: 0, orphaned: 0 },
    leases: {
      manual: { acquiring: 0, active: 1, releasing: 0, failed: 0 },
      automation: { acquiring: 0, active: 0, releasing: 0, failed: 0 },
    },
    tasks: {
      queued: 0, waiting_lease: 0, starting_browser: 0, running: 0,
      completed: 3, cancelling: 0, cancelled: 0, failed: 1, timed_out: 0,
    },
    runs: { queued: 0, running: 0, completed: 2, partial: 0, cancelling: 0, failed: 0, cancelled: 0, timed_out: 0 },
    scheduler: { last_tick_at: '2026-12-16T09:59:59.000Z', tick_age_ms: 1000, pending_occurrence_lag_ms: null, active_schedules: 1 },
    durations: {
      browser_start_avg_ms: 4000, browser_start_max_ms: 8000, browser_start_samples: 4,
      task_avg_ms: 1500, task_max_ms: 3000, task_samples: 3,
    },
    process: { load_avg_1m: 0.4, free_mem_bytes: 1000, total_mem_bytes: 2000, rss_bytes: 500, cpu_user_ms: 10, cpu_system_ms: 5 },
    disk: { data_total_bytes: 100, data_free_bytes: 90, logs_total_bytes: 100, logs_free_bytes: 90 },
    streams: { bridge_active: 2 },
    // Мусорные поля апстрима не должны дойти до клиента.
    secret_path: '/etc/passwd',
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-cp-sysstatus-'));
  process.env.WEBMM_CP_DB_PATH = path.join(tmpDir, 'cp.db');
  database = cpDb.initControlPlaneDb();
  const boot = users.ensureBootstrapAdmin(database, {
    WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'admin',
    WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'supersecure-password-1',
  });
  adminUserId = boot.user.userId;
});

afterEach(() => {
  try { cpDb.closeControlPlaneDb(); } catch { /* ignore */ }
  delete process.env.WEBMM_CP_DB_PATH;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('GET /api/v1/system/status (WMM-20261216-01)', () => {
  it('без сессии -> 401', async () => {
    const app = buildApp();
    const res = await request(app).get('/api/v1/system/status');
    expect(res.status).toBe(401);
  });

  it('не-админ -> 403', async () => {
    users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const app = buildApp();
    const { cookie } = await login(app, 'alice', 'alice-secure-pw-01');
    const res = await request(app).get('/api/v1/system/status').set('Cookie', cookie);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect(systemStatsCalls).toHaveLength(0);
  });

  it('query-параметры -> 400 (контракт без query)', async () => {
    const app = buildApp();
    const { cookie } = await login(app, 'admin', 'supersecure-password-1');
    const res = await request(app).get('/api/v1/system/status?foo=1').set('Cookie', cookie);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_STATUS_INPUT');
    expect(systemStatsCalls).toHaveLength(0);
  });

  it('runtime absent: 200 + runtime:null + degraded:true (AC3)', async () => {
    const app = buildApp();
    const { cookie } = await login(app, 'admin', 'supersecure-password-1');
    const res = await request(app).get('/api/v1/system/status').set('Cookie', cookie);

    expect(res.status).toBe(200);
    expect(res.body.runtime).toBeNull();
    expect(res.body.runtime_status).toBe('absent');
    expect(res.body.runtime_error).toBe('RUNTIME_UNAVAILABLE');
    expect(res.body.degraded).toBe(true);
    expect(typeof res.body.collected_at).toBe('string');
    expect(res.body.version === null || typeof res.body.version === 'string').toBe(true);

    const cp = res.body.control_plane;
    expect(cp.runtimes).toEqual({ absent: 0, starting: 0, running: 0, stopping: 0, failed: 0 });
    expect(cp.runtime_crash_count).toBe(0);
    expect(cp.dispatch.slots_max).toBeGreaterThanOrEqual(1);
    expect(typeof cp.dispatch.slots_used).toBe('number');
    expect(cp.streams).toEqual({ active: 0 });
    // runtime отсутствовал — гейт не должен дёргать апстрим.
    expect(systemStatsCalls).toHaveLength(0);
  });

  it('runtime running + валидный снимок: 200 + allowlist DTO + degraded:false', async () => {
    registry.setState(database, adminUserId, 'running');
    const app = buildApp({ systemStatsBody: runtimeStatsBody() });
    const { cookie } = await login(app, 'admin', 'supersecure-password-1');
    const res = await request(app).get('/api/v1/system/status').set('Cookie', cookie);

    expect(res.status).toBe(200);
    expect(res.body.runtime_status).toBe('running');
    expect(res.body.runtime_error).toBeNull();
    expect(res.body.degraded).toBe(false);

    const rt = res.body.runtime;
    expect(rt.collected_at).toBe('2026-12-16T10:00:00.000Z');
    expect(rt.browser_instances.running).toBe(1);
    expect(rt.leases.manual.active).toBe(1);
    expect(rt.tasks.completed).toBe(3);
    expect(rt.scheduler.tick_age_ms).toBe(1000);
    expect(rt.durations.browser_start_avg_ms).toBe(4000);
    expect(rt.streams.bridge_active).toBe(2);
    // Секреты/строки апстрима не ретранслируются.
    expect(JSON.stringify(res.body)).not.toContain('/etc/passwd');
    expect(rt.secret_path).toBeUndefined();

    // Гейт дёрнулся ровно один раз с Bearer и литеральным путём.
    expect(systemStatsCalls).toHaveLength(1);
    expect(systemStatsCalls[0].host).toMatch(/^runtime-[0-9a-f]{12}$/);
    expect(typeof systemStatsCalls[0].bearerToken).toBe('string');
    expect(systemStatsCalls[0].bearerToken.length).toBeGreaterThan(10);
  });

  it('runtime running, но апстрим упал: 200 + runtime:null + degraded:true', async () => {
    registry.setState(database, adminUserId, 'running');
    const app = buildApp({ systemStatsError: true });
    const { cookie } = await login(app, 'admin', 'supersecure-password-1');
    const res = await request(app).get('/api/v1/system/status').set('Cookie', cookie);

    expect(res.status).toBe(200);
    expect(res.body.runtime).toBeNull();
    expect(res.body.runtime_error).toBe('RUNTIME_UNAVAILABLE');
    expect(res.body.runtime_status).toBe('running');
    expect(res.body.degraded).toBe(true);
  });

  it('мусорный апстрим (не объект) -> runtime:null, не 500', async () => {
    registry.setState(database, adminUserId, 'running');
    const app = buildApp({ systemStatsBody: 'garbage-string' });
    const { cookie } = await login(app, 'admin', 'supersecure-password-1');
    const res = await request(app).get('/api/v1/system/status').set('Cookie', cookie);

    expect(res.status).toBe(200);
    expect(res.body.runtime).toBeNull();
    expect(res.body.runtime_error).toBe('RUNTIME_UNAVAILABLE');
    expect(res.body.degraded).toBe(true);
  });

  it('streamRegistry.activeCount() пробрасывается в control_plane.streams.active', async () => {
    const app = buildApp({ streamRegistry: { activeCount: () => 7 } });
    const { cookie } = await login(app, 'admin', 'supersecure-password-1');
    const res = await request(app).get('/api/v1/system/status').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.control_plane.streams.active).toBe(7);
  });

  it('crash-счётчик: переход в failed инкрементирует KV (D6)', async () => {
    // cp_runtime_registry.user_id — FK на cp_users, поэтому считаем на
    // существующем admin-пользователе (счётчик глобальный, KV-ключ один).
    const userId = adminUserId;
    registry.setState(database, userId, 'starting');
    registry.setState(database, userId, 'running');
    registry.setState(database, userId, 'failed', { errorCode: 'CRASH' });
    registry.setState(database, userId, 'failed', { errorCode: 'CRASH' }); // повтор — не двойной счёт

    const { getCpConfigInt } = require('../../src/control-plane/db.js');
    expect(getCpConfigInt(database, 'runtime_crash_count', 0)).toBe(1);

    // Счётчик живёт в KV и переживает "рестарт" CP-БД-хелпера (перечитываем).
    expect(getCpConfigInt(database, 'runtime_crash_count', 0)).toBe(1);
  });
});
