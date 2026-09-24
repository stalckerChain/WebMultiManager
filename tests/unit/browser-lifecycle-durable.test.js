/**
 * Durable manual lifecycle tests (WMM-20260922-03 §4-5, §7.1 items 4-11).
 * Real better-sqlite3 in-memory DB + fake runtime; no spawn, no Docker.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Database from 'better-sqlite3';

const { createTables } = require('../../src/db/schema');
const { createProfileQueries } = require('../../src/db/queries');
const { createBrowserLifecycleQueries } = require('../../src/db/browser-instances');
const { BrowserLifecycleService } = require('../../src/services/browser-lifecycle');
const { CurrentProcessBrowserRuntime } = require('../../src/runtime/current-process-runtime');

const PID = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';

function memDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  createTables(db);
  return db;
}

function seedProfile(db, id) {
  const q = createProfileQueries(db);
  db.prepare(`INSERT INTO profiles (id, number, name, proxy_id, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory, extensions, tags, notes, status)
    VALUES (?, 1, ?, NULL, 'seed', 'windows', 'ua', '1280x800', 2, 4, '[]', '[]', '', 'stopped')`).run(id, `p-${id.slice(0, 8)}`);
  return q;
}

function fakeRuntime() {
  const runtime = new CurrentProcessBrowserRuntime();
  return runtime;
}

function service(runtime, db) {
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

const _bins = [];
function stubLaunch(svc) {
  svc._buildArgs = () => ['--app-flag=1'];
  const fsCjs = require('fs');
  const osCjs = require('os');
  const pathCjs = require('path');
  const fakeBin = pathCjs.join(osCjs.tmpdir(), `fake-chrome-durable-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  fsCjs.writeFileSync(fakeBin, 'x');
  _bins.push(fakeBin);
  svc._getBrowserPath = async () => fakeBin;
}

beforeEach(() => {});

describe('durable lease: one active lease per profile', () => {
  it('start acquires one lease before launch; second start gets PROFILE_BUSY with no second spawn', async () => {
    const db = memDb();
    seedProfile(db, PID);
    const runtime = fakeRuntime();
    let spawns = 0;
    runtime.start = vi.fn(async (spec) => {
      spawns += 1;
      const id = runtime.registry.createInstance(spec.profileId, {
        ownerType: 'manual', ownerId: spec.ownerId, browserInstanceId: spec.browserInstanceId,
      });
      runtime.registry.markRunning(id);
      return { browserInstanceId: id, profileId: spec.profileId, state: 'running', createdAt: new Date().toISOString(), startedAt: new Date().toISOString() };
    });
    const svc = service(runtime, db);
    stubLaunch(svc);
    // Pre-acquire the lease to simulate a concurrent winner, then attempt start.
    const lc = createBrowserLifecycleQueries(db);
    lc.acquire(PID, { ownerType: 'manual', ownerId: 'manual:winner', browserInstanceId: '33333333-3333-4333-8333-333333333333' });
    await expect(svc.start({ profileId: PID })).rejects.toMatchObject({ code: 'PROFILE_BUSY' });
    expect(spawns).toBe(0);
    db.close();
  });

  it('parallel Start of one profile yields one launch and one PROFILE_BUSY', async () => {
    const db = memDb();
    seedProfile(db, PID);
    const runtime = fakeRuntime();
    let spawns = 0;
    runtime.start = vi.fn(async (spec) => {
      spawns += 1;
      await new Promise((r) => { setTimeout(r, 50); });
      const id = runtime.registry.createInstance(spec.profileId, {
        ownerType: 'manual', ownerId: spec.ownerId, browserInstanceId: spec.browserInstanceId,
      });
      runtime.registry.markRunning(id);
      return { browserInstanceId: id, profileId: spec.profileId, state: 'running', createdAt: new Date().toISOString(), startedAt: new Date().toISOString() };
    });
    const svc = service(runtime, db);
    stubLaunch(svc);
    const results = await Promise.allSettled([svc.start({ profileId: PID }), svc.start({ profileId: PID })]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const busy = results.filter((r) => r.status === 'rejected' && (r.reason.code === 'PROFILE_BUSY' || r.reason.name === 'ProfileBusyError'));
    expect(ok).toHaveLength(1);
    expect(busy).toHaveLength(1);
    expect(spawns).toBe(1);
    db.close();
  });

  it('two profiles have independent leases and cleanup', async () => {
    const db = memDb();
    seedProfile(db, PID);
    seedProfile(db, P2);
    const runtime = fakeRuntime();
    runtime.start = vi.fn(async (spec) => {
      const id = runtime.registry.createInstance(spec.profileId, { browserInstanceId: spec.browserInstanceId });
      runtime.registry.markRunning(id);
      return { browserInstanceId: id, profileId: spec.profileId, state: 'running', createdAt: new Date().toISOString(), startedAt: new Date().toISOString() };
    });
    runtime.stop = vi.fn(async (id) => {
      const rec = runtime.registry.getInstance(id);
      runtime.registry.markStopped(id);
      return { browserInstanceId: id, profileId: rec.profileId, state: 'stopped', stoppedAt: new Date().toISOString() };
    });
    const svc = service(runtime, db);
    stubLaunch(svc);
    await svc.start({ profileId: PID });
    await svc.start({ profileId: P2 });
    const lc = createBrowserLifecycleQueries(db);
    expect(lc.getLease(PID)).not.toBeNull();
    expect(lc.getLease(P2)).not.toBeNull();
    await svc.stop({ profileId: PID });
    expect(lc.getLease(PID)).toBeNull();
    expect(lc.getLease(P2)).not.toBeNull();
    db.close();
  });

  it('manual cannot seize an automation-shaped lease fixture', async () => {
    const db = memDb();
    seedProfile(db, PID);
    const runtime = fakeRuntime();
    runtime.start = vi.fn(async () => { throw new Error('must not spawn'); });
    const lc = createBrowserLifecycleQueries(db);
    lc.acquire(PID, { ownerType: 'automation', ownerId: 'run:123', browserInstanceId: '44444444-4444-4444-8444-444444444444' });
    const svc = service(runtime, db);
    stubLaunch(svc);
    await expect(svc.start({ profileId: PID, ownerType: 'manual' })).rejects.toMatchObject({ code: 'PROFILE_BUSY' });
    expect(runtime.start).not.toHaveBeenCalled();
    expect(lc.getLease(PID).owner_type).toBe('automation');
    db.close();
  });
});

describe('durable stop/status/reconcile', () => {
  it('stop is idempotent-safe: repeated stop after terminal returns conflict without touching another profile', async () => {
    const db = memDb();
    seedProfile(db, PID);
    const runtime = fakeRuntime();
    runtime.start = vi.fn(async (spec) => {
      const id = runtime.registry.createInstance(spec.profileId, { browserInstanceId: spec.browserInstanceId });
      runtime.registry.markRunning(id);
      return { browserInstanceId: id, profileId: spec.profileId, state: 'running', createdAt: new Date().toISOString(), startedAt: new Date().toISOString() };
    });
    runtime.stop = vi.fn(async (id) => {
      const rec = runtime.registry.getInstance(id);
      runtime.registry.markStopped(id);
      return { browserInstanceId: id, profileId: rec.profileId, state: 'stopped', stoppedAt: new Date().toISOString() };
    });
    const svc = service(runtime, db);
    stubLaunch(svc);
    await svc.start({ profileId: PID });
    await svc.stop({ profileId: PID });
    const lc = createBrowserLifecycleQueries(db);
    expect(lc.getLease(PID)).toBeNull();
    await expect(svc.stop({ profileId: PID })).rejects.toMatchObject({ code: 'PROFILE_BUSY' });
    const dto = await svc.getStatus({ profileId: PID });
    expect(dto.state).toBe('stopped');
    expect(dto.browser_instance_id).toBeNull();
    db.close();
  });

  it('failed start writes failed row, releases lease, preserves profile and permits retry', async () => {
    const db = memDb();
    seedProfile(db, PID);
    const runtime = fakeRuntime();
    runtime.start = vi.fn(async () => { throw new Error('cdp timeout'); });
    const svc = service(runtime, db);
    stubLaunch(svc);
    await expect(svc.start({ profileId: PID })).rejects.toThrow('cdp timeout');
    const lc = createBrowserLifecycleQueries(db);
    expect(lc.getLease(PID)).toBeNull();
    const dto = await svc.getStatus({ profileId: PID });
    expect(dto.state).toBe('failed');
    expect(dto.failure.code).toBe('BROWSER_START_FAILED');
    expect(JSON.stringify(dto)).not.toContain('cdp timeout');
    // Retry permitted: no lease blocks a second attempt.
    runtime.start = vi.fn(async (spec) => {
      const id = runtime.registry.createInstance(spec.profileId, { browserInstanceId: spec.browserInstanceId });
      runtime.registry.markRunning(id);
      return { browserInstanceId: id, profileId: spec.profileId, state: 'running', createdAt: new Date().toISOString(), startedAt: new Date().toISOString() };
    });
    const res = await svc.start({ profileId: PID });
    expect(res.browser_instance_id).toBeTruthy();
    db.close();
  });

  it('status DTO exposes no internals', async () => {
    const db = memDb();
    seedProfile(db, PID);
    const runtime = fakeRuntime();
    runtime.start = vi.fn(async (spec) => {
      const id = runtime.registry.createInstance(spec.profileId, { browserInstanceId: spec.browserInstanceId });
      runtime.registry.setInternalData(id, { processIdentity: { pid: 4242 }, cdpEndpoint: 'http://127.0.0.1:9999', streamTarget: 'ws://127.0.0.1:8888' });
      runtime.registry.markRunning(id);
      return { browserInstanceId: id, profileId: spec.profileId, state: 'running', createdAt: new Date().toISOString(), startedAt: new Date().toISOString() };
    });
    const svc = service(runtime, db);
    stubLaunch(svc);
    await svc.start({ profileId: PID });
    const dto = await svc.getStatus({ profileId: PID });
    const text = JSON.stringify(dto);
    expect(dto.state).toBe('running');
    for (const secret of ['4242', '127.0.0.1', '9999', '8888', ' processIdentity', 'cdpEndpoint', 'streamTarget', 'DISPLAY', '--proxy-server']) {
      expect(text).not.toContain(secret);
    }
    expect(Object.keys(dto).sort()).toEqual(expect.arrayContaining(['browser_instance_id', 'profile_id', 'state', 'updated_at']));
    db.close();
  });

  it('reconcile settles stale rows without broad kill and keeps data retryable', async () => {
    const db = memDb();
    seedProfile(db, PID);
    const runtime = fakeRuntime();
    const cleanup = vi.fn(async () => ({ cleaned: true }));
    runtime.cleanup = cleanup;
    const lc = createBrowserLifecycleQueries(db);
    lc.acquire(PID, { ownerType: 'manual', ownerId: 'manual:old', browserInstanceId: '55555555-5555-4555-8555-555555555555' });
    const svc = service(runtime, db);
    const res = await svc.reconcile();
    expect(res.reconciled).toBe(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledWith('55555555-5555-4555-8555-555555555555');
    expect(lc.getLease(PID)).toBeNull();
    const dto = await svc.getStatus({ profileId: PID });
    expect(dto.state).toBe('failed');
    // Profile row survives; second reconcile is a no-op (idempotent).
    expect(createProfileQueries(db).getById(PID)).not.toBeNull();
    const res2 = await svc.reconcile();
    expect(res2).toEqual({ reconciled: 0, restored: 0 });
    db.close();
  });

  it('concurrent starts for different profiles never overlap runtime.start (no duplicate allocation)', async () => {
    const db = memDb();
    seedProfile(db, PID);
    seedProfile(db, P2);
    const runtime = fakeRuntime();
    let inFlight = 0;
    let maxInFlight = 0;
    runtime.start = vi.fn(async (spec) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => { setTimeout(r, 60); });
      inFlight -= 1;
      const id = runtime.registry.createInstance(spec.profileId, { browserInstanceId: spec.browserInstanceId });
      runtime.registry.markRunning(id);
      return { browserInstanceId: id, profileId: spec.profileId, state: 'running', createdAt: new Date().toISOString(), startedAt: new Date().toISOString() };
    });
    // Two independent service instances (as concurrent HTTP requests build
    // them) must still serialize through the process-wide runtime lock.
    const svcA = service(runtime, db);
    const svcB = service(runtime, db);
    stubLaunch(svcA);
    stubLaunch(svcB);
    const [r1, r2] = await Promise.all([
      svcA.start({ profileId: PID }),
      svcB.start({ profileId: P2 }),
    ]);
    expect(r1.browser_instance_id).toBeTruthy();
    expect(r2.browser_instance_id).toBeTruthy();
    expect(maxInFlight).toBe(1);
    const lc = createBrowserLifecycleQueries(db);
    expect(lc.getLease(PID)).not.toBeNull();
    expect(lc.getLease(P2)).not.toBeNull();
    db.close();
  });

  it('conflicting Start returns busy promptly without spawning', async () => {
    const db = memDb();
    seedProfile(db, PID);
    const runtime = fakeRuntime();
    runtime.start = vi.fn(async (spec) => {
      await new Promise((r) => { setTimeout(r, 200); });
      const id = runtime.registry.createInstance(spec.profileId, { browserInstanceId: spec.browserInstanceId });
      runtime.registry.markRunning(id);
      return { browserInstanceId: id, profileId: spec.profileId, state: 'running', createdAt: new Date().toISOString(), startedAt: new Date().toISOString() };
    });
    const svc = service(runtime, db);
    stubLaunch(svc);
    const first = svc.start({ profileId: PID });
    await new Promise((r) => { setTimeout(r, 20); });
    const t0 = Date.now();
    await expect(svc.start({ profileId: PID })).rejects.toMatchObject({ code: 'PROFILE_BUSY' });
    expect(Date.now() - t0).toBeLessThan(150);
    await first;
    expect(runtime.start).toHaveBeenCalledTimes(1);
    db.close();
  });

  it('parallel stops serialize: slow cleanup holds the lease until terminal commit', async () => {
    const db = memDb();
    const profileQueries = seedProfile(db, PID);
    profileQueries.updateStatus(PID, 'running');
    const lc = createBrowserLifecycleQueries(db);
    const runtime = fakeRuntime();
    const rid = runtime.registry.createInstance(PID, { ownerType: 'manual', ownerId: 'manual:test' });
    runtime.registry.markRunning(rid);
    lc.acquire(PID, { ownerType: 'manual', ownerId: 'manual:test', browserInstanceId: rid });
    let stops = 0;
    runtime.stop = vi.fn(async (id) => {
      stops += 1;
      await new Promise((r) => { setTimeout(r, 150); });
      runtime.registry.markStopped(id);
      const rec = runtime.registry.getInstance(id);
      return { browserInstanceId: id, profileId: rec.profileId, state: 'stopped', stoppedAt: new Date().toISOString() };
    });
    // Two independent service instances, as two HTTP Stop requests build them.
    const svcA = service(runtime, db);
    const svcB = service(runtime, db);
    const first = svcA.stop({ profileId: PID });
    await new Promise((r) => { setTimeout(r, 40); });
    // Slow scoped cleanup still in flight: the lease is held (releasing),
    // never dropped before the terminal commit.
    const mid = lc.getLease(PID);
    expect(mid).not.toBeNull();
    expect(mid.state).toBe('releasing');
    const second = svcB.stop({ profileId: PID });
    const [r1, r2] = await Promise.allSettled([first, second]);
    expect(r1.status).toBe('fulfilled');
    expect(r1.value).toEqual({ status: 'stopped' });
    // Second stop observes the settled terminal state instead of running a
    // second cleanup (the public adapter maps this to 200 stopped DTO).
    expect(r2.status).toBe('rejected');
    expect(r2.reason.code === 'PROFILE_BUSY' || r2.reason.name === 'ProfileBusyError').toBe(true);
    expect(stops).toBe(1);
    expect(runtime.stop).toHaveBeenCalledTimes(1);
    expect(lc.getLease(PID)).toBeNull();
    expect(profileQueries.getById(PID).status).toBe('stopped');
    db.close();
  });

  it('active lease blocks profile delete guard lookup', async () => {
    const db = memDb();
    seedProfile(db, PID);
    const lc = createBrowserLifecycleQueries(db);
    lc.acquire(PID, { ownerType: 'manual', ownerId: 'manual:x', browserInstanceId: '66666666-6666-4666-8666-666666666666' });
    expect(lc.getLease(PID)).not.toBeNull();
    expect(lc.getActiveForProfile(PID).browser_instance_id).toBe('66666666-6666-4666-8666-666666666666');
    db.close();
  });
});
