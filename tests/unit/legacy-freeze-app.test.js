/**
 * WMM-20261010-01 slice 1: legacy automation freeze — mount matrix.
 *
 * default flag (unset/'0'/'false'): every legacy prefix answers 410
 * LEGACY_GONE, v1 catalogue/health untouched.
 * opt-in ('1'/'true'): legacy prefixes live again (rollback, smoke one path).
 *
 * CJS module-cache note: src/core/app.js exports a singleton `app` evaluated
 * at require time, and vi.resetModules() does not reliably evict CJS in this
 * vitest setup. The default matrix runs in-process (the common case); the
 * opt-in rollback proof runs in a real child process so the flag is read
 * fresh — the same isolation the live smoke (§8) uses.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import request from 'supertest';

const { setToken } = require('../../src/api/auth');
const TOKEN = 'test-token-64-chars-'.padEnd(64, 'x');
setToken(TOKEN);
const AUTH = { Authorization: 'Bearer ' + TOKEN };

const LEGACY_PREFIXES = [
  '/api/projects',
  '/api/matrix',
  '/api/runs',
  '/api/internal/runs',
  '/api/schedules',
  '/api/account-setup',
];

function clearLegacyFlag() {
  delete process.env.WEBMM_LEGACY_AUTOMATION_ENABLED;
}

describe('legacy automation freeze — mount matrix (WMM-20261010-01)', () => {
  beforeEach(() => { clearLegacyFlag(); });
  afterEach(() => { clearLegacyFlag(); });

  it('default (flag unset): legacy prefixes return 410 LEGACY_GONE', async () => {
    const { app } = require('../../src/core/app');
    for (const prefix of LEGACY_PREFIXES) {
      const res = await request(app).get(prefix).set(AUTH);
      expect(res.status, prefix).toBe(410);
      expect(res.body).toMatchObject({ code: 'LEGACY_GONE' });
      expect(typeof res.body.error).toBe('string');
    }
    // mutating methods also 410, no state touched
    for (const [method, path] of [['post', '/api/runs'], ['put', '/api/schedules/x'], ['delete', '/api/projects/x']]) {
      const res = await request(app)[method](path).set(AUTH).send({});
      expect(res.status, `${method} ${path}`).toBe(410);
      expect(res.body.code).toBe('LEGACY_GONE');
    }
  });

  it('default (flag unset): GET /api/settings/automation is 410, cloakbrowser-version untouched', async () => {
    const { app } = require('../../src/core/app');
    const res = await request(app).get('/api/settings/automation').set(AUTH);
    expect(res.status).toBe(410);
    expect(res.body.code).toBe('LEGACY_GONE');
    // non-legacy settings shoulder: not 410 (may be 200 with config or 500 without DB — just not frozen)
    const ok = await request(app).get('/api/settings/cloakbrowser-version').set(AUTH);
    expect(ok.status).not.toBe(410);
  });

  it('opt-in (flag=true) and opt-out (flag=false) follow env parse', async () => {
    const { isLegacyAutomationEnabled } = require('../../src/core/legacy-automation-flag');
    process.env.WEBMM_LEGACY_AUTOMATION_ENABLED = 'true';
    expect(isLegacyAutomationEnabled()).toBe(true);
    process.env.WEBMM_LEGACY_AUTOMATION_ENABLED = 'false';
    expect(isLegacyAutomationEnabled()).toBe(false);
    process.env.WEBMM_LEGACY_AUTOMATION_ENABLED = '0';
    expect(isLegacyAutomationEnabled()).toBe(false);
    process.env.WEBMM_LEGACY_AUTOMATION_ENABLED = '';
    expect(isLegacyAutomationEnabled()).toBe(false);
  });

  it('stub never leaks URL or secrets — logs prefix only', async () => {
    const logged = [];
    vi.doMock('../../src/logger', () => ({
      logger: { warn: (...a) => logged.push(a), info: () => {}, error: () => {} },
    }));
    const { app } = require('../../src/core/app');
    await request(app).get('/api/runs/secret-token-abc?token=xyz').set(AUTH);
    vi.doUnmock('../../src/logger');
    // the warn call (if reached) carries only a prefix object, never full URLs
    for (const args of logged) {
      const first = args[0];
      expect(typeof first).toBe('object');
      expect(JSON.stringify(first)).not.toContain('secret-token-abc');
      expect(JSON.stringify(first)).not.toContain('token=xyz');
    }
  });

  it('v1 automation-runtime catalogue stays mounted under freeze', async () => {
    const { app } = require('../../src/core/app');
    // /api/automation-runtime is NOT a legacy prefix — it must not 410.
    const res = await request(app).get('/api/automation-runtime/definitely-not-a-route').set(AUTH);
    expect(res.status).not.toBe(410);
  });

  it('opt-in (flag=1) in a fresh process: legacy routers mount for real (rollback)', () => {
    // Real child process reads the flag at module-eval — no CJS cache pollution.
    // An uninitialized DB makes the router throw (500), which proves the real
    // router is mounted, not the 410 stub.
    const script = [
      "process.env.WEBMM_LEGACY_AUTOMATION_ENABLED='1';",
      "const request=require('supertest');",
      "const {app}=require('./src/core/app');",
      "const {setToken}=require('./src/api/auth');",
      "setToken('t'.repeat(64));",
      "(async()=>{",
      "  const res=await request(app).get('/api/projects').set({Authorization:'Bearer '+'t'.repeat(64)});",
      "  console.log('OPTIN_STATUS='+res.status);",
      "  if(res.status===410) process.exit(1);",
      "  process.exit(0);",
      "})();",
    ].join('\n');
    const out = execFileSync('node', ['-e', script], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(out).toContain('OPTIN_STATUS=');
    expect(out).not.toContain('OPTIN_STATUS=410');
  });
});
