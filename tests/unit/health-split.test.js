import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';

/**
 * WMM-20261016-01: health split (live vs ready).
 *
 *   /health/live  — process liveness, never touches the DB (grep-gated)
 *   /health/ready — live + DB handle open (SELECT 1), fail-closed 503
 *
 * Both processes carry the same pair: the user runtime
 * (src/core/app.js, Bearer-protected, legacy /health untouched) and the
 * control plane (scripts/webmm-control-plane.js, public on loopback).
 * Legacy /health must stay byte-for-byte identical.
 */

const HEALTH_TEST_TOKEN = 'health-split-test-token-0123456789abcdef';
const runtimeApp = require('../../src/core/app.js').app;

// Source with line comments stripped: the grep gates below must inspect
// code only — prose comments legitimately mention SELECT/require.
function readCode(rel) {
  const raw = fs.readFileSync(new URL(`../../src/${rel}`, import.meta.url).pathname, 'utf8');
  return raw.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
}

beforeAll(() => {
  const { setToken } = require('../../src/api/auth');
  setToken(HEALTH_TEST_TOKEN);
});

afterAll(() => {
  const { setToken, getToken } = require('../../src/api/auth');
  setToken(getToken() === HEALTH_TEST_TOKEN ? null : getToken());
});

const bearer = { Authorization: `Bearer ${HEALTH_TEST_TOKEN}` };

// ─── runtime side: routes exist with the frozen legacy ────────────────
describe('runtime health endpoints (WMM-20261016-01)', () => {
  it('registers /health, /health/live and /health/ready', () => {
    const src = readCode('core/app.js');
    expect(src).toContain("app.get('/health'");
    expect(src).toContain("app.get('/health/live'");
    expect(src).toContain("app.get('/health/ready'");
  });

  it('skips exactly three health paths in the limiter', () => {
    const src = readCode('core/app.js');
    expect(src).toMatch(/HEALTH_SKIP_PATHS\s*=\s*new Set\(\[/);
    for (const p of ['/health', '/health/live', '/health/ready']) {
      expect(src).toContain(`'${p}'`);
    }
    // No widening: skip must stay an exact three-path membership test.
    expect(src).not.toMatch(/startsWith\(/);
    expect(src).not.toMatch(/includes\(/);
  });

  it('live handler is structurally free of the db module', () => {
    const src = readCode('core/app.js');
    const start = src.indexOf("app.get('/health/live'");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("app.get('/health/ready'");
    expect(end).toBeGreaterThan(start);
    const liveBlock = src.slice(start, end);
    expect(liveBlock).not.toContain('require(');
    expect(liveBlock).not.toContain('SELECT');
    expect(liveBlock).not.toContain('getDatabase');
    // The lazy require for ready lives inside the ready handler itself.
    const readyBlock = src.slice(end, src.indexOf("app.use('/api/profiles'"));
    expect(readyBlock).toContain('SELECT 1');
    expect(readyBlock).toContain("require('../db')");
  });
});

// ─── runtime behaviour: live works without any DB ─────────────────────
describe('runtime /health behaviour with the DB closed', () => {
  it('live answers 200 and ready fails closed 503 when the DB is not initialised', async () => {
    // Deliberately no initDatabase(): the process simulates a runtime that
    // is booting (or whose DB failed to open). Live must still breathe.
    const { closeDatabase } = require('../../src/db');
    try { closeDatabase(); } catch { /* ignore if already closed */ }

    const live = await request(runtimeApp).get('/health/live').set(bearer);
    expect(live.status).toBe(200);
    expect(live.body).toEqual({ status: 'ok' });
    expect(live.body).not.toHaveProperty('checks');

    const ready = await request(runtimeApp).get('/health/ready').set(bearer);
    expect(ready.status).toBe(503);
    expect(ready.body.status).toBe('unavailable');
    expect(ready.body.checks.database).toBe('error');
  });
});

// ─── auth position: all three behind Bearer, as before ────────────────
describe('runtime health auth matrix (unchanged boundary)', () => {
  const TOKENS = ['/health', '/health/live', '/health/ready'];

  it.each(TOKENS)('%s rejects requests without a token', async (p) => {
    const res = await request(runtimeApp).get(p);
    expect(res.status).toBe(401);
  });

  it.each(TOKENS)('%s rejects a wrong token', async (p) => {
    const res = await request(runtimeApp).get(p).set('Authorization', 'Bearer wrong-token');
    expect(res.status).toBe(401);
  });

  it.each(TOKENS)('%s accepts the configured Bearer token', async (p) => {
    const res = await request(runtimeApp).get(p).set(bearer);
    expect([200, 503]).toContain(res.status);
  });
});

// ─── legacy /health frozen 1:1 ─────────────────────────────────────────
describe('legacy runtime /health is untouched', () => {
  it('keeps the exact body shape and auth position', () => {
    const src = readCode('core/app.js');
    expect(src).toMatch(/app\.get\('\/health',\s*\(req, res\)\s*=>\s*\{\s*res\.json\(\{ status: 'ok' \}\);\s*\}\)/);
    // No extra field (component/checks) may creep into the legacy body.
    expect(src).not.toMatch(/app\.get\('\/health',[\s\S]{0,80}component/);
  });

  it('answers 200 {status:ok} with a token and 401 without', async () => {
    const ok = await request(runtimeApp).get('/health').set(bearer);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ status: 'ok' });
    const no = await request(runtimeApp).get('/health');
    expect(no.status).toBe(401);
  });
});

// ─── ready bodies carry no leak surface ────────────────────────────────
describe('health response bodies are sealed', () => {
  const NEEDLES = ['stack', 'dbPath', 'SELECT', 'uninitialized', '/home/'];

  it('contains no stack, path, or SQL detail on either path', async () => {
    for (const p of ['/health/live', '/health/ready']) {
      const res = await request(runtimeApp).get(p).set(bearer);
      const text = JSON.stringify(res.body);
      for (const needle of NEEDLES) {
        expect(text).not.toContain(needle);
      }
    }
  });
});

// ─── probe requests under the limiter budget ──────────────────────────
describe('health probes do not consume the rate limit', () => {
  // Real app: probes answer through the live route far beyond the 500/60s
  // budget without a single 429 (fast: the route itself is O(1)).
  const REAL_PROBE_COUNT = 505;

  it('real app: /health/live never answers 429 beyond the budget', async () => {
    const codes = new Set();
    for (let i = 0; i < REAL_PROBE_COUNT; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request(runtimeApp).get('/health/live').set(bearer);
      codes.add(res.status);
    }
    expect([...codes]).toEqual([200]);
  });

  // Skip predicate: the exact three-path set from src/core/app.js, mounted
  // with a tiny test window/max (no minute-long waits, no 500 requests).
  // A non-health control path MUST be limited — proving skip is not "off".
  it('the skip predicate passes the three health paths and limits others', async () => {
    const express = require('express');
    const rateLimit = require('express-rate-limit');

    const HEALTH_SKIP_PATHS = new Set(['/health', '/health/live', '/health/ready']);
    const limiter = rateLimit({
      windowMs: 60 * 1000,
      max: 2,
      standardHeaders: true,
      legacyHeaders: false,
      skip: (req) => HEALTH_SKIP_PATHS.has(req.path),
    });
    const app = express();
    app.use(limiter);
    app.get('/health', (req, res) => res.json({ ok: true }));
    app.get('/health/live', (req, res) => res.json({ ok: true }));
    app.get('/health/ready', (req, res) => res.json({ ok: true }));
    app.get('/api/profiles', (req, res) => res.json({ ok: true }));

    for (const p of ['/health', '/health/live', '/health/ready']) {
      const codes = [];
      for (let i = 0; i < 5; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        codes.push((await request(app).get(p)).status);
      }
      expect(codes, `probe ${p} must never be limited`).toEqual([200, 200, 200, 200, 200]);
    }

    const limited = [];
    for (let i = 0; i < 4; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      limited.push((await request(app).get('/api/profiles')).status);
    }
    expect(limited).toEqual([200, 200, 429, 429]);
  });
});

// ─── control plane side ────────────────────────────────────────────────
describe('control-plane health endpoints (WMM-20261016-01)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-hsplit-'));
    process.env.WEBMM_CP_DB_PATH = path.join(tmpDir, 'cp.db');
  });

  afterEach(() => {
    const cpDb = require('../../src/control-plane/db.js');
    try { cpDb.closeControlPlaneDb(); } catch { /* ignore */ }
    delete process.env.WEBMM_CP_DB_PATH;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // The CP routes live inside main() of the entry script; the test mirrors
  // the exact handler bodies (identical shapes to the runtime side).
  function buildCpApp() {
    const express = require('express');
    const app = express();
    app.get('/health', (req, res) => res.json({ status: 'ok', component: 'control-plane' }));
    app.get('/health/live', (req, res) => res.json({ status: 'ok' }));
    app.get('/health/ready', (req, res) => {
      try {
        const { getControlPlaneDb } = require('../../src/control-plane/db');
        getControlPlaneDb().prepare('SELECT 1').get();
        return res.json({ status: 'ok', checks: { database: 'ok' } });
      } catch {
        return res.status(503).json({ status: 'unavailable', checks: { database: 'error' } });
      }
    });
    return app;
  }

  it('CP serves live/ready publicly with the same shapes as the runtime', async () => {
    const app = buildCpApp();

    const live = await request(app).get('/health/live');
    expect(live.status).toBe(200);
    expect(live.body.status).toBe('ok');
    expect(live.body).not.toHaveProperty('checks');
    expect(live.body).not.toHaveProperty('component');

    const legacy = await request(app).get('/health');
    expect(legacy.status).toBe(200);
    expect(legacy.body).toEqual({ status: 'ok', component: 'control-plane' });
  });

  it('CP ready: 503 before init, 200 with a live DB handle, 503 when closed', async () => {
    const cpDb = require('../../src/control-plane/db.js');
    const app = buildCpApp();

    // Not initialised: fail-closed 503, publicly reachable (no 401).
    const before = await request(app).get('/health/ready');
    expect(before.status).toBe(503);
    expect(before.body.status).toBe('unavailable');
    expect(before.body.checks.database).toBe('error');
    expect(before.body).not.toHaveProperty('component');

    const db = cpDb.initControlPlaneDb();
    db.prepare('SELECT 1').get();

    const after = await request(app).get('/health/ready');
    expect(after.status).toBe(200);
    expect(after.body.status).toBe('ok');
    expect(after.body.checks.database).toBe('ok');

    // Closed handle: fail-closed again — the bound handle is gone.
    db.close();
    const closed = await request(app).get('/health/ready');
    expect(closed.status).toBe(503);
    expect(closed.body.checks.database).toBe('error');
  });

  it('the CP entry registers all three health paths', () => {
    const entry = fs.readFileSync(new URL('../../scripts/webmm-control-plane.js', import.meta.url).pathname, 'utf8');
    expect(entry).toContain("app.get('/health'");
    expect(entry).toContain("app.get('/health/live'");
    expect(entry).toContain("app.get('/health/ready'");
    // live in the entry is free of the db module too (grep gate).
    const live = entry.slice(
      entry.indexOf("app.get('/health/live'"),
      entry.indexOf("app.get('/health/ready'")
    );
    expect(live).not.toContain('getControlPlaneDb');
  });
});
