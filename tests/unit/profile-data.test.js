import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import Database from 'better-sqlite3';
import { router as internalRouter } from '../../src/api/internal.js';
import { createTables, migrateTables } from '../../src/db/schema.js';

// WMM-20261013-01: profile-data KV acceptance (port of MM P-2 §8).
// 13 cases: round-trip, overwrite, 404×2, DELETE×2, boundary 262144/262145
// (+ multibyte proof), form 400×2, cascade, migration pre-schema,
// PUT-response shape (no value), 401 on full app without Bearer.

const PROFILE_ID = 'p1';
const MAX_BYTES = 262144;

const dbMod = require('../../src/db/index.js');

describe('profile-data KV (WMM-20261013-01)', () => {
  let tmpDir;
  let app;
  let db;
  let originalAppData;
  let originalDataDir;

  function insertProfile(id = PROFILE_ID) {
    db.prepare(`INSERT INTO profiles
      (id, name, extensions, number, fingerprint_seed, platform, user_agent,
       screen_resolution, hardware_cores, hardware_memory, profile_path)
      VALUES (?, 'p', '[]', 1, 'seed', 'windows', 'ua', '1280x800', 2, 4, NULL)`).run(id);
  }

  function seedKvRow(profileId, valueJson) {
    db.prepare('INSERT INTO profile_data (profile_id, value, updated_at) VALUES (?, ?, ?)')
      .run(profileId, valueJson, new Date().toISOString());
  }

  beforeEach(() => {
    originalAppData = process.env.APPDATA;
    originalDataDir = process.env.MULTIMANAGER_DATA_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-data-test-'));
    process.env.APPDATA = tmpDir;
    process.env.MULTIMANAGER_DATA_DIR = tmpDir;

    dbMod.initDatabase();
    db = dbMod.getDatabase();
    insertProfile();

    app = express();
    // Mirror production envelope (src/core/app.js:28): 256 KB value + JSON
    // envelope must pass the body parser; only our own limit rejects.
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/internal', internalRouter);
    app.use((err, req, res, next) => {
      const status = err.status || 500;
      res.status(status).json(err.status ? { error: err.message, code: err.code } : { error: err.message });
    });
  });

  afterEach(() => {
    dbMod.closeDatabase();
    if (originalAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = originalAppData;
    if (originalDataDir === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
    else process.env.MULTIMANAGER_DATA_DIR = originalDataDir;
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });

  it('1. PUT→GET round-trip: deep-equal value, updated_at present', async () => {
    const value = { lastRun: '2026-10-13T09:00:00Z', flags: ['a', 'b'], nested: { n: 1 } };
    const put = await request(app).put(`/api/internal/profile-data/${PROFILE_ID}`).send({ value });
    expect(put.status).toBe(200);
    expect(put.body.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(put.body.profile_id).toBe(PROFILE_ID);

    const get = await request(app).get(`/api/internal/profile-data/${PROFILE_ID}`);
    expect(get.status).toBe(200);
    expect(get.body.value).toEqual(value);
    expect(get.body.updated_at).toBe(put.body.updated_at);
  });

  it('2. PUT overwrite replaces value and updates updated_at', async () => {
    await request(app).put(`/api/internal/profile-data/${PROFILE_ID}`).send({ value: { v: 1 } });
    const first = db.prepare('SELECT updated_at FROM profile_data WHERE profile_id = ?').get(PROFILE_ID);
    await new Promise((r) => setTimeout(r, 5));
    await request(app).put(`/api/internal/profile-data/${PROFILE_ID}`).send({ value: { v: 2 } });
    const second = db.prepare('SELECT updated_at, value FROM profile_data WHERE profile_id = ?').get(PROFILE_ID);
    expect(JSON.parse(second.value)).toEqual({ v: 2 });
    expect(second.updated_at >= first.updated_at).toBe(true);
    const get = await request(app).get(`/api/internal/profile-data/${PROFILE_ID}`);
    expect(get.body.value).toEqual({ v: 2 });
  });

  it('3a. boundary: exactly 262144 canonical UTF-8 bytes → 200', async () => {
    // Build a value whose canonical JSON string is exactly MAX_BYTES bytes:
    // a string of ASCII chars inside quotes — 2 quote bytes overhead.
    const value = 'x'.repeat(MAX_BYTES - 2);
    const canonical = JSON.stringify(value);
    expect(Buffer.byteLength(canonical, 'utf8')).toBe(MAX_BYTES);
    const res = await request(app).put(`/api/internal/profile-data/${PROFILE_ID}`).send({ value });
    expect(res.status).toBe(200);
  });

  it('3b. boundary: 262145 canonical bytes → 400 VALUE_TOO_LARGE (multibyte proof)', async () => {
    // Cyrillic: 2 bytes per char. 131072 chars = 262144 bytes payload;
    // +2 quote bytes = 262146 → over limit. Proves byte-counting, not char-count.
    const value = 'я'.repeat(131072);
    const canonical = JSON.stringify(value);
    expect(Buffer.byteLength(canonical, 'utf8')).toBe(262146);
    const res = await request(app).put(`/api/internal/profile-data/${PROFILE_ID}`).send({ value });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALUE_TOO_LARGE');
  });

  it('3c. exact off-by-one: 262143 chars + 2 quote bytes = 262145 → 400', async () => {
    const value = 'x'.repeat(262143);
    const canonical = JSON.stringify(value);
    expect(Buffer.byteLength(canonical, 'utf8')).toBe(262145);
    const res = await request(app).put(`/api/internal/profile-data/${PROFILE_ID}`).send({ value });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALUE_TOO_LARGE');
  });

  it('4a. PUT without own "value" key → 400', async () => {
    const res = await request(app).put(`/api/internal/profile-data/${PROFILE_ID}`).send({ other: 1 });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('BAD_REQUEST');
  });

  it('4b. PUT with non-object body → 400', async () => {
    const res = await request(app).put(`/api/internal/profile-data/${PROFILE_ID}`)
      .set('Content-Type', 'application/json').send('"just a string"');
    expect(res.status).toBe(400);
  });

  it('4c. PUT with explicit null value → 200 (key present)', async () => {
    const res = await request(app).put(`/api/internal/profile-data/${PROFILE_ID}`).send({ value: null });
    expect(res.status).toBe(200);
    const get = await request(app).get(`/api/internal/profile-data/${PROFILE_ID}`);
    expect(get.body.value).toBeNull();
  });

  it('5a. GET/DELETE nonexistent profile → 404 NOT_FOUND', async () => {
    const get = await request(app).get('/api/internal/profile-data/no-such-profile');
    expect(get.status).toBe(404);
    expect(get.body.code).toBe('NOT_FOUND');
    const del = await request(app).delete('/api/internal/profile-data/no-such-profile');
    expect(del.status).toBe(404);
    expect(del.body.code).toBe('NOT_FOUND');
  });

  it('5b. GET/DELETE existing profile without row → 404 NO_DATA', async () => {
    const get = await request(app).get(`/api/internal/profile-data/${PROFILE_ID}`);
    expect(get.status).toBe(404);
    expect(get.body.code).toBe('NO_DATA');
    const del = await request(app).delete(`/api/internal/profile-data/${PROFILE_ID}`);
    expect(del.status).toBe(404);
    expect(del.body.code).toBe('NO_DATA');
  });

  it('6. DELETE existing row → 204; repeat DELETE/GET → 404 NO_DATA', async () => {
    await request(app).put(`/api/internal/profile-data/${PROFILE_ID}`).send({ value: { v: 1 } });
    const del = await request(app).delete(`/api/internal/profile-data/${PROFILE_ID}`);
    expect(del.status).toBe(204);
    expect(del.body).toEqual({});
    const del2 = await request(app).delete(`/api/internal/profile-data/${PROFILE_ID}`);
    expect(del2.status).toBe(404);
    expect(del2.body.code).toBe('NO_DATA');
    const get = await request(app).get(`/api/internal/profile-data/${PROFILE_ID}`);
    expect(get.status).toBe(404);
    expect(get.body.code).toBe('NO_DATA');
  });

  it('7. deleting the profile cascades the KV row (foreign_key_check clean)', async () => {
    await request(app).put(`/api/internal/profile-data/${PROFILE_ID}`).send({ value: { v: 1 } });
    expect(db.prepare('SELECT COUNT(*) AS c FROM profile_data').get().c).toBe(1);
    db.prepare('DELETE FROM profiles WHERE id = ?').run(PROFILE_ID);
    expect(db.prepare('SELECT COUNT(*) AS c FROM profile_data').get().c).toBe(0);
    expect(db.prepare('PRAGMA foreign_key_check').all().length).toBe(0);
  });

  it('8. migration: pre-slice DB without table gets it; existing profiles untouched; second pass no-op', () => {
    const raw = new Database(':memory:');
    raw.pragma('foreign_keys = ON');
    raw.exec('CREATE TABLE profiles (id TEXT PRIMARY KEY, number INTEGER, name TEXT);');
    raw.prepare("INSERT INTO profiles (id, number, name) VALUES (?, 1, 'p')").run(PROFILE_ID);
    expect(raw.pragma('table_info(profile_data)').length).toBe(0);
    migrateTables(raw);
    expect(raw.pragma('table_info(profile_data)').length).toBeGreaterThan(0);
    expect(raw.prepare('SELECT COUNT(*) AS c FROM profiles').get().c).toBe(1);
    expect(raw.prepare('PRAGMA integrity_check').pluck().get()).toBe('ok');
    // Second pass: no-op (no throw, same object set).
    const before = raw.prepare("SELECT type, name FROM sqlite_master WHERE name = 'profile_data'").all();
    migrateTables(raw);
    expect(raw.prepare("SELECT type, name FROM sqlite_master WHERE name = 'profile_data'").all()).toEqual(before);
    raw.close();
  });

  it('10a. PUT response contains no value (redaction)', async () => {
    const res = await request(app).put(`/api/internal/profile-data/${PROFILE_ID}`).send({ value: { secretMarker: 'top-secret-value' } });
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('value');
    expect(JSON.stringify(res.body)).not.toContain('top-secret-value');
  });

  it('10c. GET on a manually corrupted row fails closed 500, no value leak', async () => {
    // Direct SQL insert of a non-JSON row (upsert always writes canonical,
    // so corruption is only possible out-of-band) — simulates the invariant
    // violation. GET must 500 INTERNAL_ERROR; no marker in body.
    seedKvRow(PROFILE_ID, 'not-json···marker');
    const res = await request(app).get(`/api/internal/profile-data/${PROFILE_ID}`);
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('marker');
    // A PUT overwrite heals the row by re-canonicalizing.
    const put = await request(app).put(`/api/internal/profile-data/${PROFILE_ID}`).send({ value: { healed: true } });
    expect(put.status).toBe(200);
    const get = await request(app).get(`/api/internal/profile-data/${PROFILE_ID}`);
    expect(get.status).toBe(200);
    expect(get.body.value).toEqual({ healed: true });
  });

  it('10b. stored value round-trips arbitrary JSON types', async () => {
    const cases = [42, 'text', true, null, [1, 2, { k: 'v'}]];
    for (const v of cases) {
      const put = await request(app).put(`/api/internal/profile-data/${PROFILE_ID}`).send({ value: v });
      expect(put.status).toBe(200);
      const get = await request(app).get(`/api/internal/profile-data/${PROFILE_ID}`);
      expect(get.body.value).toEqual(v);
    }
  });
});

describe('profile-data KV — auth on full app (WMM-20261013-01)', () => {
  let tmpDir;
  let originalAppData;
  let originalDataDir;

  beforeEach(() => {
    originalAppData = process.env.APPDATA;
    originalDataDir = process.env.MULTIMANAGER_DATA_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-data-auth-'));
    process.env.APPDATA = tmpDir;
    process.env.MULTIMANAGER_DATA_DIR = tmpDir;
    // authMiddleware reads the in-memory token (not API_TOKEN env) — set it
    // directly; with the token unset every request is 503, which would not
    // prove the Bearer check.
    require('../../src/api/auth').setToken('test-token-abc');
  });

  afterEach(() => {
    require('../../src/api/auth').setToken(null);
    if (originalAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = originalAppData;
    if (originalDataDir === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
    else process.env.MULTIMANAGER_DATA_DIR = originalDataDir;
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });

  it('401 without Bearer on the full app', async () => {
    const { app: fullApp } = require('../../src/core/app.js');
    const res = await request(fullApp).get('/api/internal/profile-data/any-profile');
    expect(res.status).toBe(401);
  });

  it('401 with wrong Bearer on the full app', async () => {
    const { app: fullApp } = require('../../src/core/app.js');
    const res = await request(fullApp).get('/api/internal/profile-data/any-profile')
      .set('Authorization', 'Bearer wrong-token');
    expect(res.status).toBe(401);
  });
});
