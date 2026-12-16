import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';

// WMM-20261216-02: runtime-роуты retention (FR2/FR3, контракт §6).
// Харнесс — tests/unit/settings-automation.test.js: реальная KV через
// initDatabase + supertest на роутере /api/settings.

const { initDatabase, getDatabase } = require('../../src/db');
initDatabase();

const { createSystemConfigQueries } = require('../../src/db/queries');
const logMod = require('../../src/logger');

const app = express();
app.use(express.json());
app.use('/api/settings', require('../../src/api/settings'));

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

let systemConfig;

beforeAll(() => {
  systemConfig = createSystemConfigQueries(getDatabase());
});

afterAll(() => {
  // KV-ключи теста безвредны, но чистим за собой (спека §8: можно удалить вручную).
  try { systemConfig.delete('log_retention_days'); } catch { /* ignore */ }
  try { systemConfig.delete('log_retention_max_bytes'); } catch { /* ignore */ }
  try { systemConfig.delete('log_cleanup_last'); } catch { /* ignore */ }
});

describe('GET /api/settings/retention — дефолты (AC6: поведение до первого PUT)', () => {
  it('отдаёт дефолты = старые константы (30 д / 1 ГБ) и last_cleanup:null', async () => {
    systemConfig.delete('log_retention_days');
    systemConfig.delete('log_retention_max_bytes');
    const res = await request(app).get('/api/settings/retention');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      log_retention_days: 30,
      log_retention_max_bytes: GIB,
      last_cleanup: null,
    });
  });
});

describe('PUT /api/settings/retention — валидация диапазонов (FR2)', () => {
  it('валидные значения: 200 + сохранение в KV + отражение в GET', async () => {
    const res = await request(app)
      .put('/api/settings/retention')
      .send({ log_retention_days: 7, log_retention_max_bytes: 20 * MIB });
    expect(res.status).toBe(200);
    expect(res.body.log_retention_days).toBe(7);
    expect(res.body.log_retention_max_bytes).toBe(20 * MIB);
    expect(systemConfig.get('log_retention_days')).toBe('7');
    expect(systemConfig.get('log_retention_max_bytes')).toBe(String(20 * MIB));

    const get = await request(app).get('/api/settings/retention');
    expect(get.body.log_retention_days).toBe(7);
    expect(get.body.log_retention_max_bytes).toBe(20 * MIB);
  });

  it('границы диапазонов принимаются (1/3650, 10 МиБ/1 ТиБ)', async () => {
    for (const days of [1, 3650]) {
      const res = await request(app).put('/api/settings/retention').send({ log_retention_days: days });
      expect(res.status, `days=${days}`).toBe(200);
      expect(res.body.log_retention_days).toBe(days);
    }
    for (const bytes of [10 * MIB, 1024 * 1024 * 1024 * 1024]) {
      const res = await request(app).put('/api/settings/retention').send({ log_retention_max_bytes: bytes });
      expect(res.status, `bytes=${bytes}`).toBe(200);
      expect(res.body.log_retention_max_bytes).toBe(bytes);
    }
  });

  it('вне диапазона / мусор / дроби → 400 INVALID_RETENTION', async () => {
    const badBodies = [
      { log_retention_days: 0 },
      { log_retention_days: 3651 },
      { log_retention_days: -1 },
      { log_retention_days: 1.5 },
      { log_retention_days: 'abc' },
      { log_retention_max_bytes: 10 * MIB - 1 },
      { log_retention_max_bytes: 1024 * 1024 * 1024 * 1024 + 1 },
      { log_retention_max_bytes: 'garbage' },
      {},
    ];
    for (const body of badBodies) {
      const res = await request(app).put('/api/settings/retention').send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(String(res.body.error)).toContain('INVALID_RETENTION');
    }
  });

  it('частичный PUT: только присланный ключ, второй не тронут', async () => {
    await request(app).put('/api/settings/retention').send({ log_retention_max_bytes: 20 * MIB });
    const res = await request(app).put('/api/settings/retention').send({ log_retention_days: 30 });
    expect(res.status).toBe(200);
    expect(res.body.log_retention_days).toBe(30);
    expect(res.body.log_retention_max_bytes).toBe(20 * MIB); // прошлый PUT не затёрся
    expect(systemConfig.get('log_retention_max_bytes')).toBe(String(20 * MIB));
  });
});

describe('POST /api/settings/retention/run — ручной запуск (FR3)', () => {
  it('200: {removed, freed_bytes, skipped_active} + свежий last_cleanup', async () => {
    const res = await request(app).post('/api/settings/retention/run').send({});
    expect(res.status).toBe(200);
    expect(Number.isInteger(res.body.removed)).toBe(true);
    expect(Number.isInteger(res.body.freed_bytes)).toBe(true);
    expect(Number.isInteger(res.body.skipped_active)).toBe(true);
    expect(res.body.last_cleanup).not.toBeNull();
    expect(Number.isNaN(Date.parse(res.body.last_cleanup.at))).toBe(false);
    // Ответ без файловых путей (FR8).
    expect(JSON.stringify(res.body)).not.toContain('profile_');
    expect(JSON.stringify(res.body)).not.toContain('logs/');
  });

  it('непустое тело → 400', async () => {
    const res = await request(app).post('/api/settings/retention/run').send({ foo: 1 });
    expect(res.status).toBe(400);
  });

  it('параллельный запуск (inFlight) → 409 CLEANUP_IN_PROGRESS', async () => {
    // Тестовый seam: isLogCleanupInProgress патчится на модуле (settings.js
    // обращается через logMod, не деструктуризацию).
    const original = logMod.isLogCleanupInProgress;
    logMod.isLogCleanupInProgress = () => true;
    try {
      const res = await request(app).post('/api/settings/retention/run').send({});
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('CLEANUP_IN_PROGRESS');
    } finally {
      logMod.isLogCleanupInProgress = original;
    }
    // После снятия флага запуск снова проходит.
    const ok = await request(app).post('/api/settings/retention/run').send({});
    expect(ok.status).toBe(200);
  });
});
