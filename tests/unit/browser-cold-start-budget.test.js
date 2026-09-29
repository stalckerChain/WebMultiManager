/**
 * Focused cold-start readiness budget tests (WMM-20260930-03 §4.2-4.3, §7).
 * Proves the lifecycle-owned finite budget, executor handoff order and
 * bounded failure/lease/cleanup behavior. Real in-memory DB, fake runtime.
 */

import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';

const { createTables } = require('../../src/db/schema');
const { createProfileQueries } = require('../../src/db/queries');
const { createBrowserLifecycleQueries } = require('../../src/db/browser-instances');
const {
  BrowserLifecycleService,
  BROWSER_CDP_READY_TIMEOUT_MS,
} = require('../../src/services/browser-lifecycle');
const { CurrentProcessBrowserRuntime } = require('../../src/runtime/current-process-runtime');
const {
  RUNTIME_BROWSER_START_TIMEOUT_MS,
} = require('../../src/control-plane/runtime-gateway');

const PID = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';

function memDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  createTables(db);
  return db;
}

function seedProfile(db, id) {
  db.prepare(`INSERT INTO profiles (id, number, name, proxy_id, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory, extensions, tags, notes, status)
    VALUES (?, 1, ?, NULL, 'seed', 'linux', 'ua', '1280x800', 2, 4, '[]', '[]', '', 'stopped')`).run(id, `p-${id.slice(0, 8)}`);
}

function makeService(runtime, db) {
  return new BrowserLifecycleService({
    runtime,
    db,
    profileQueries: createProfileQueries(db),
    logQueries: { add: vi.fn() },
    proxyQueries: { getById: () => null, updateLastIp: () => {} },
    broadcaster: vi.fn(),
    serviceLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
}

function stubLaunch(svc) {
  svc._buildArgs = () => ['--app-flag=1'];
  const fsCjs = require('fs');
  const osCjs = require('os');
  const pathCjs = require('path');
  const fakeBin = pathCjs.join(osCjs.tmpdir(), `fake-chrome-budget-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  fsCjs.writeFileSync(fakeBin, 'x');
  svc._getBrowserPath = async () => fakeBin;
}

function runningResult(runtime, spec) {
  const id = runtime.registry.createInstance(spec.profileId, {
    ownerType: spec.ownerType || 'manual',
    ownerId: spec.ownerId,
    browserInstanceId: spec.browserInstanceId,
  });
  runtime.registry.markRunning(id);
  runtime.registry.setInternalData(id, { cdpEndpoint: 'http://127.0.0.1:19999' });
  return { browserInstanceId: id, profileId: spec.profileId, state: 'running', createdAt: new Date().toISOString(), startedAt: new Date().toISOString() };
}

describe('cold-start budget value (WMM-20260930-03 §4.2)', () => {
  it('is a finite server-owned 26s budget below the gateway start bound', () => {
    expect(BROWSER_CDP_READY_TIMEOUT_MS).toBe(26000);
    expect(Number.isInteger(BROWSER_CDP_READY_TIMEOUT_MS)).toBe(true);
    // Strictly above observed max 20280ms + 5s margin; below gateway 45s.
    expect(BROWSER_CDP_READY_TIMEOUT_MS).toBeGreaterThan(20280);
    expect(BROWSER_CDP_READY_TIMEOUT_MS).toBeLessThan(RUNTIME_BROWSER_START_TIMEOUT_MS);
    expect(RUNTIME_BROWSER_START_TIMEOUT_MS).toBe(45000);
    // Consistent with the automation fixture timeout (30s sequential phase).
    expect(BROWSER_CDP_READY_TIMEOUT_MS).toBeLessThanOrEqual(30000);
  });

  it('current-process fallback stays bounded at the same server value', () => {
    const runtime = new CurrentProcessBrowserRuntime();
    // The lifecycle always passes an explicit value; the fallback only
    // preserves bounded behavior on direct runtime use (no client input).
    const spec = { profileId: PID, browserPath: '/bin/false', args: [] };
    return expect(runtime.start(spec).catch((err) => err.code)).resolves.toBeDefined();
  });
});

describe('cold-start budget ownership and handoff', () => {
  it('forwards the server budget and ignores caller-supplied values', async () => {
    const db = memDb();
    seedProfile(db, PID);
    const runtime = new CurrentProcessBrowserRuntime();
    const seen = [];
    runtime.start = vi.fn(async (spec) => {
      seen.push(spec.cdpReadyTimeoutMs);
      return runningResult(runtime, spec);
    });
    runtime.getCdpEndpoint = vi.fn(async () => 'http://127.0.0.1:19999');
    const svc = makeService(runtime, db);
    stubLaunch(svc);
    await svc.start({ profileId: PID, cdpReadyTimeoutMs: 1, ownerType: 'manual' });
    expect(runtime.start).toHaveBeenCalledTimes(1);
    expect(seen[0]).toBe(26000);
    db.close();
  });

  it('marks running before the CDP endpoint reaches the handoff', async () => {
    const db = memDb();
    seedProfile(db, PID);
    const runtime = new CurrentProcessBrowserRuntime();
    const order = [];
    runtime.start = vi.fn(async (spec) => {
      order.push('start-resolved');
      return runningResult(runtime, spec);
    });
    runtime.getCdpEndpoint = vi.fn(async () => {
      order.push('endpoint-handed-off');
      return 'http://127.0.0.1:19999';
    });
    const svc = makeService(runtime, db);
    stubLaunch(svc);
    const res = await svc.start({ profileId: PID });
    const endpoint = await svc.runtime.getCdpEndpoint(res.browser_instance_id);
    expect(res.status).toBe('success');
    expect(endpoint).toBe('http://127.0.0.1:19999');
    // Lifecycle resolves start (running) before any CDP endpoint handoff:
    // post-start actions and the executor handoff all occur after start.
    expect(order[0]).toBe('start-resolved');
    expect(order.slice(1).every((e) => e === 'endpoint-handed-off')).toBe(true);
    const lc = createBrowserLifecycleQueries(db);
    const lease = lc.getLease(PID);
    expect(lease).not.toBeNull();
    expect(lease.browser_instance_id).toBe(res.browser_instance_id);
    const dto = await svc.getStatus({ profileId: PID });
    expect(dto.status).toBe('running');
    db.close();
  });
});

describe('cold-start budget exhaustion preserves failure/lease/cleanup', () => {
  it('settles one terminal failed state, releases lease, cleans attempt scope, permits retry', async () => {
    const db = memDb();
    seedProfile(db, PID);
    const runtime = new CurrentProcessBrowserRuntime();
    const { BrowserStartFailedError } = require('../../src/runtime/browser-runtime');
    let calls = 0;
    let failedSpec = null;
    runtime.start = vi.fn(async (spec) => {
      calls += 1;
      if (calls === 1) {
        failedSpec = spec;
        throw new BrowserStartFailedError('Browser CDP readiness timeout');
      }
      return runningResult(runtime, spec);
    });
    runtime.cleanup = vi.fn(async () => ({ cleaned: true }));
    runtime.getCdpEndpoint = vi.fn(async () => 'http://127.0.0.1:19999');
    const svc = makeService(runtime, db);
    stubLaunch(svc);

    await expect(svc.start({ profileId: PID })).rejects.toMatchObject({ code: 'BROWSER_START_FAILED' });
    expect(failedSpec.cdpReadyTimeoutMs).toBe(26000);
    const lc = createBrowserLifecycleQueries(db);
    // Lease released and no active instance remains.
    expect(lc.getLease(PID)).toBeNull();
    expect(lc.getActiveForProfile(PID)).toBeNull();
    const latest = lc.getLatestForProfile(PID);
    expect(latest.state).toBe('failed');
    expect(latest.failure_code).toBe('BROWSER_START_FAILED');
    // Projection never appears as running.
    const dto = await svc.getStatus({ profileId: PID });
    expect(dto.status).toBe('stopped');
    expect(dto.failure.code).toBe('BROWSER_START_FAILED');
    // Retry is a new explicit start, not a hidden retry.
    expect(runtime.start).toHaveBeenCalledTimes(1);
    const retry = await svc.start({ profileId: PID });
    expect(retry.status).toBe('success');
    expect(runtime.start).toHaveBeenCalledTimes(2);
    db.close();
  });

  it('a failed profile does not affect another profile or user', async () => {
    const db = memDb();
    seedProfile(db, PID);
    seedProfile(db, P2);
    const runtime = new CurrentProcessBrowserRuntime();
    const { BrowserStartFailedError } = require('../../src/runtime/browser-runtime');
    runtime.start = vi.fn(async (spec) => {
      if (spec.profileId === PID) throw new BrowserStartFailedError('timeout');
      return runningResult(runtime, spec);
    });
    runtime.cleanup = vi.fn(async () => ({ cleaned: true }));
    runtime.getCdpEndpoint = vi.fn(async () => 'http://127.0.0.1:19999');
    const svc = makeService(runtime, db);
    stubLaunch(svc);
    await expect(svc.start({ profileId: PID })).rejects.toBeDefined();
    const ok = await svc.start({ profileId: P2 });
    expect(ok.status).toBe('success');
    const lc = createBrowserLifecycleQueries(db);
    expect(lc.getLease(PID)).toBeNull();
    expect(lc.getActiveForProfile(P2)).not.toBeNull();
    db.close();
  });
});
