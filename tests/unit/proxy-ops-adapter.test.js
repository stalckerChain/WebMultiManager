import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import os from 'os';

// WMM-20261207-03: runtime-адаптер check/import. Живой сети нет —
// rotate/check/timezone подменяются шпигунами на экспорте src/proxy
// (тот же приём, что в tests/unit/proxy-distribution.test.js);
// parseProxyList/normalizeHost остаются настоящими (парс — чистая функция).
import proxyOps from '../../src/api/proxy-ops.js';
const proxyMod = require('../../src/proxy/index.js');
const dbMod = require('../../src/db/index.js');

const rotateSpy = vi.spyOn(proxyMod, 'rotateProxy');
const checkSpy = vi.spyOn(proxyMod, 'checkProxy');
const timezoneSpy = vi.spyOn(proxyMod, 'getTimezoneByIp');

let tmpDir;
let app;
let origDataDir;

function insertProxy(overrides = {}) {
  const db = dbMod.getDatabase();
  const queries = dbMod.createProxyQueries(db);
  return queries.create({
    type: 'http', host: 'check.example.com', port: 8080, ...overrides,
  });
}

beforeEach(() => {
  origDataDir = process.env.MULTIMANAGER_DATA_DIR;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-ops-test-'));
  process.env.MULTIMANAGER_DATA_DIR = tmpDir;
  dbMod.initDatabase();
  // Спайы живут на экспорте всего файла: сбрасываем вызовы и реализацию
  // перед каждым тестом (restoreAllMocks бы их открепил от объекта).
  rotateSpy.mockReset();
  checkSpy.mockReset();
  timezoneSpy.mockReset();

  app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/internal/proxy-ops', proxyOps);
  app.use((err, req, res, next) => {
    const status = err.status || 500;
    res.status(status).json({ error: { code: err.code || 'INTERNAL_ERROR', message: err.message } });
  });
});

afterEach(() => {
  dbMod.closeDatabase();
  if (origDataDir === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
  else process.env.MULTIMANAGER_DATA_DIR = origDataDir;
  if (tmpDir) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

describe('proxy-ops: single check', () => {
  it('returns ok:true with ip and timezone and persists last_ip/location', async () => {
    const proxy = insertProxy();
    checkSpy.mockResolvedValue({ ok: true, ip: '1.2.3.4' });
    timezoneSpy.mockResolvedValue({ ok: true, timezone: 'Europe/Berlin', location: 'DE(Germany)' });

    const res = await request(app).post(`/api/internal/proxy-ops/${proxy.id}/check`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, ip: '1.2.3.4', timezone: 'Europe/Berlin', error: null });

    const row = dbMod.getDatabase().prepare('SELECT last_ip, is_active, location FROM proxies WHERE id = ?').get(proxy.id);
    expect(row.last_ip).toBe('1.2.3.4');
    expect(row.is_active).toBe(1);
    expect(row.location).toBe('DE(Germany)');
    // rotate не звался: proxy_rotation_url пуст.
    expect(rotateSpy).not.toHaveBeenCalled();
  });

  it('returns 200 ok:false for a dead proxy (not an error status)', async () => {
    const proxy = insertProxy();
    checkSpy.mockResolvedValue({ ok: false, error: 'Proxy connection failed' });

    const res = await request(app).post(`/api/internal/proxy-ops/${proxy.id}/check`);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toBe('Proxy connection failed');
    expect(res.body.ip).toBeNull();
    expect(res.body.timezone).toBeNull();

    const row = dbMod.getDatabase().prepare('SELECT is_active FROM proxies WHERE id = ?').get(proxy.id);
    expect(row.is_active).toBe(0);
  });

  it('rotates first when proxy_rotation_url is set and sleeps before check', async () => {
    const proxy = insertProxy({ proxy_rotation_url: 'http://rotate.example.com/rotate' });
    rotateSpy.mockResolvedValue(undefined);
    checkSpy.mockResolvedValue({ ok: true, ip: '5.6.7.8' });
    timezoneSpy.mockResolvedValue({ ok: false, error: 'Network error' });

    const res = await request(app).post(`/api/internal/proxy-ops/${proxy.id}/check`);
    expect(res.status).toBe(200);
    expect(rotateSpy).toHaveBeenCalledWith('http://rotate.example.com/rotate');
    expect(checkSpy).toHaveBeenCalled();
    expect(res.body.timezone).toBeNull();
  });

  it('maps rotation failure to 502 PROXY_ROTATION_FAILED', async () => {
    const proxy = insertProxy({ proxy_rotation_url: 'http://127.0.0.1:1/rotate' });
    rotateSpy.mockRejectedValue(new Error('Rotation URL cannot point to private/local addresses'));

    const res = await request(app).post(`/api/internal/proxy-ops/${proxy.id}/check`);
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('PROXY_ROTATION_FAILED');
    // Ошибка не эхоит rotation URL и стек.
    expect(JSON.stringify(res.body)).not.toContain('127.0.0.1');
    expect(JSON.stringify(res.body)).not.toContain('rotate');
  });

  it('maps non-rotation transport failure to 502 PROXY_CHECK_FAILED', async () => {
    const proxy = insertProxy();
    checkSpy.mockRejectedValue(new Error('socket hang up'));

    const res = await request(app).post(`/api/internal/proxy-ops/${proxy.id}/check`);
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('PROXY_CHECK_FAILED');
  });

  it('rejects malformed ids, unknown proxies and query strings', async () => {
    for (const id of ['0', '-1', '1.5', '01', '+1', '99999999999999999999']) {
      const res = await request(app).post(`/api/internal/proxy-ops/${id}/check`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PROXY_INPUT');
    }
    const missing = await request(app).post('/api/internal/proxy-ops/999999/check');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('PROXY_NOT_FOUND');

    const proxy = insertProxy();
    const withQuery = await request(app).post(`/api/internal/proxy-ops/${proxy.id}/check?x=1`);
    expect(withQuery.status).toBe(400);
    // Никаких сетевых вызовов при отклонении.
    expect(checkSpy).not.toHaveBeenCalled();
  });

  it('keeps credentials and rotation URL out of the response', async () => {
    const proxy = insertProxy({ username: 'secret-u', password: 'secret-p', proxy_rotation_url: 'http://rotate.example.com/r' });
    rotateSpy.mockResolvedValue(undefined);
    checkSpy.mockResolvedValue({ ok: true, ip: '9.9.9.9' });
    timezoneSpy.mockResolvedValue({ ok: true, timezone: 'UTC', location: null });

    const res = await request(app).post(`/api/internal/proxy-ops/${proxy.id}/check`);
    expect(res.status).toBe(200);
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('secret-u');
    expect(raw).not.toContain('secret-p');
    expect(raw).not.toContain('rotate.example.com');
    expect(Object.keys(res.body).sort()).toEqual(['error', 'ip', 'ok', 'timezone']);
  });
});

describe('proxy-ops: bulk import', () => {
  it('imports a list and answers with counters only', async () => {
    const res = await request(app).post('/api/internal/proxy-ops/import').send({
      text: 'http://a.example.com:8080\nsocks5://u:p@b.example.com:1080\nc.example.com:3128',
    });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ count: 3, duplicate_count: 0 });
    // Никаких строк/credentials в ответе.
    expect(JSON.stringify(res.body)).not.toContain('a.example.com');
    expect(JSON.stringify(res.body)).not.toContain('u:p');
  });

  it('deduplicates against the catalogue and inside the batch', async () => {
    await request(app).post('/api/internal/proxy-ops/import').send({ text: 'dup.example.com:8080' });
    const res = await request(app).post('/api/internal/proxy-ops/import').send({
      text: 'DUP.example.com:8080\ndup.example.com:8080\nnew.example.com:8080',
    });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ count: 1, duplicate_count: 2 });
  });

  it('rejects malformed lines, unknown keys, empty and oversized text', async () => {
    const badLine = await request(app).post('/api/internal/proxy-ops/import').send({ text: 'not a proxy' });
    expect(badLine.status).toBe(400);
    expect(badLine.body.error.code).toBe('INVALID_PROXY_INPUT');

    const unknownKey = await request(app).post('/api/internal/proxy-ops/import').send({ text: 'h:8080', mode: 'all' });
    expect(unknownKey.status).toBe(400);

    const empty = await request(app).post('/api/internal/proxy-ops/import').send({ text: '' });
    expect(empty.status).toBe(400);

    const oversized = await request(app).post('/api/internal/proxy-ops/import').send({ text: 'a'.repeat(100001) });
    expect(oversized.status).toBe(400);

    const noBody = await request(app).post('/api/internal/proxy-ops/import').send({});
    expect(noBody.status).toBe(400);
  });

  it('rejects query strings before any parse', async () => {
    const res = await request(app).post('/api/internal/proxy-ops/import?x=1').send({ text: 'h.example.com:8080' });
    expect(res.status).toBe(400);
    const rows = dbMod.getDatabase().prepare('SELECT COUNT(*) AS c FROM proxies').get();
    expect(rows.c).toBe(0);
  });

  it('ignores comments and blank lines', async () => {
    const res = await request(app).post('/api/internal/proxy-ops/import').send({
      text: '# comment\n\nhttp://x.example.com:8080\n',
    });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ count: 1, duplicate_count: 0 });
  });
});
