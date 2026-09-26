import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';

import proxiesRuntime from '../../src/api/proxies-runtime.js';

const dbMod = require('../../src/db/index.js');

let tmpDir;
let app;
let origDataDir;
let origKey;

beforeEach(() => {
  origDataDir = process.env.MULTIMANAGER_DATA_DIR;
  origKey = process.env.WEBMM_DATA_ENCRYPTION_KEY;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxies-runtime-test-'));
  process.env.MULTIMANAGER_DATA_DIR = tmpDir;
  process.env.WEBMM_DATA_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  dbMod.initDatabase();

  app = express();
  app.use(express.json());
  app.use('/api/proxies', proxiesRuntime);
  app.use((err, req, res, next) => {
    const status = err.status || 500;
    res.status(status).json({ error: { code: err.code || 'INTERNAL_ERROR', message: err.message } });
  });
});

afterEach(() => {
  dbMod.closeDatabase();
  if (origDataDir === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
  else process.env.MULTIMANAGER_DATA_DIR = origDataDir;
  if (origKey === undefined) delete process.env.WEBMM_DATA_ENCRYPTION_KEY;
  else process.env.WEBMM_DATA_ENCRYPTION_KEY = origKey;
  if (tmpDir) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

describe('runtime proxy CRUD', () => {
  it('creates and reads a proxy without leaking credentials', async () => {
    const created = await request(app).post('/api/proxies').send({
      type: 'http', host: 'proxy.example.com', port: 8080, username: 'u1', password: 'p1', is_active: true,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ type: 'http', host: 'proxy.example.com', port: 8080, has_auth: true, is_active: true });
    expect(JSON.stringify(created.body)).not.toContain('u1');
    expect('username' in created.body).toBe(false);
    expect('username_enc' in created.body).toBe(false);

    const fetched = await request(app).get(`/api/proxies/${created.body.id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.has_auth).toBe(true);

    const list = await request(app).get('/api/proxies');
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
  });

  it('rejects duplicates by normalized host:port with PROXY_DUPLICATE', async () => {
    await request(app).post('/api/proxies').send({ type: 'http', host: 'proxy.com', port: 8080 });
    const res = await request(app).post('/api/proxies').send({ type: 'socks5', host: 'PROXY.COM', port: 8080 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PROXY_DUPLICATE');
    expect(JSON.stringify(res.body)).not.toContain('proxy.com');
  });

  it('validates strictly and rejects unknown keys without echo', async () => {
    for (const body of [
      { type: 'ftp', host: 'h.com', port: 8080 },
      { type: 'http', host: 'http://h.com', port: 8080 },
      { type: 'http', host: 'h.com', port: 0 },
      { type: 'http', host: 'h.com', port: 8080, username: 'only-user' },
      { type: 'http', host: 'h.com', port: 8080, username: '', password: 'x' },
      { type: 'http', host: 'h.com', port: 8080, proxy_rotation_url: 'http://x' },
      { type: 'http', host: 'evil host.com', port: 8080 },
    ]) {
      const res = await request(app).post('/api/proxies').send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PROXY_INPUT');
    }
  });

  it('rejects malformed IDs and query strings before DB contact', async () => {
    for (const id of ['0', '-1', '1.5', ' 1', '+1', '01', '99999999999999999999', '../1', '1?x=1']) {
      const res = await request(app).get(`/api/proxies/${id}`);
      expect([400, 404]).toContain(res.status);
      if (res.status === 400) expect(res.body.error.code).toBe('INVALID_PROXY_INPUT');
    }
    const created = await request(app).post('/api/proxies').send({ type: 'http', host: 'q.example.com', port: 8080 });
    const q = await request(app).get(`/api/proxies/${created.body.id}?x=1`);
    expect(q.status).toBe(400);
    const missing = await request(app).get('/api/proxies/999999');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('PROXY_NOT_FOUND');
  });

  it('supports partial update, explicit clear and one-sided rejection', async () => {
    const created = await request(app).post('/api/proxies').send({
      type: 'http', host: 'u.example.com', port: 8080, username: 'uu', password: 'pp',
    });
    const id = created.body.id;
    const kept = await request(app).put(`/api/proxies/${id}`).send({ port: 9090 });
    expect(kept.status).toBe(200);
    expect(kept.body.port).toBe(9090);
    expect(kept.body.has_auth).toBe(true);
    const oneSided = await request(app).put(`/api/proxies/${id}`).send({ username: 'new' });
    expect(oneSided.status).toBe(400);
    const cleared = await request(app).put(`/api/proxies/${id}`).send({ username: null, password: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.has_auth).toBe(false);
  });

  it('refuses delete of a referenced proxy with PROXY_IN_USE', async () => {
    const created = await request(app).post('/api/proxies').send({ type: 'http', host: 'used.example.com', port: 8080 });
    const id = created.body.id;
    const db = dbMod.getDatabase();
    const profiles = dbMod.createProfileQueries(db);
    profiles.create({ name: 'P1', proxy_id: id, fingerprint_seed: 's', platform: 'linux', user_agent: 'ua', screen_resolution: 'r', hardware_cores: 1, hardware_memory: 1 });
    const del = await request(app).delete(`/api/proxies/${id}`);
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe('PROXY_IN_USE');
    const still = await request(app).get(`/api/proxies/${id}`);
    expect(still.status).toBe(200);
  });

  it('deletes an unreferenced proxy idempotently', async () => {
    const created = await request(app).post('/api/proxies').send({ type: 'http', host: 'gone.example.com', port: 8080 });
    const del = await request(app).delete(`/api/proxies/${created.body.id}`);
    expect(del.status).toBe(204);
    const again = await request(app).delete(`/api/proxies/${created.body.id}`);
    expect(again.status).toBe(404);
  });

  it('exposes no check/import/distribute/rotation routes', async () => {
    const created = await request(app).post('/api/proxies').send({ type: 'http', host: 'n.example.com', port: 8080 });
    expect((await request(app).post(`/api/proxies/${created.body.id}/check`)).status).toBe(404);
    expect((await request(app).post('/api/proxies/import').send({ text: 'x' })).status).toBe(404);
    expect((await request(app).post('/api/proxies/distribute').send({})).status).toBe(404);
    expect((await request(app).get(`/api/proxies/${created.body.id}/timezone`)).status).toBe(404);
  });
});
