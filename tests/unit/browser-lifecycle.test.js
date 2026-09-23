/**
 * Behavioral tests for BrowserLifecycleService (production module).
 * Uses fake runtime + fake profile/log queries + fake broadcaster.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BrowserLifecycleService } from '../../src/services/browser-lifecycle';
import { CurrentProcessBrowserRuntime } from '../../src/runtime/current-process-runtime';
import { BrowserInstanceState } from '../../src/runtime/browser-runtime';

function createFakeQueries(initial = {}) {
  const profiles = new Map(Object.entries(initial));
  const events = [];
  const profileQueries = {
    getById: (id) => profiles.get(id) || null,
    updateStatus: vi.fn((id, status) => {
      const p = profiles.get(id);
      if (p) p.status = status;
    }),
    updatePid: vi.fn((id, pid) => {
      const p = profiles.get(id);
      if (p) p.pid = pid;
    }),
    _profiles: profiles,
  };
  const logQueries = { add: vi.fn() };
  const broadcaster = vi.fn((profileId, status) => {
    events.push({ profileId, status });
  });
  return { profileQueries, logQueries, broadcaster, events, profiles };
}

function createService(runtime, queries, extra = {}) {
  return new BrowserLifecycleService({
    runtime,
    profileQueries: queries.profileQueries,
    logQueries: queries.logQueries,
    broadcaster: queries.broadcaster,
    serviceLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...extra,
  });
}

describe('BrowserLifecycleService — construction', () => {
  it('requires a runtime instance', () => {
    expect(() => new BrowserLifecycleService({})).toThrow();
  });

  it('accepts runtime via constructor', () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const service = new BrowserLifecycleService({ runtime });
    expect(service.runtime).toBe(runtime);
  });
});

describe('BrowserLifecycleService — transitionProfileToStopped', () => {
  let runtime;
  beforeEach(() => {
    runtime = new CurrentProcessBrowserRuntime();
    runtime._isProcessAlive = () => false;
  });

  it('transitions running profile to stopped with PID null and one safe event', () => {
    const q = createFakeQueries({ p1: { id: 'p1', status: 'running', pid: 123 } });
    const service = createService(runtime, q);
    const res = service.transitionProfileToStopped({ type: 'unexpected_exit', browserInstanceId: 'evt-1', profileId: 'p1' });
    expect(res.transitioned).toBe(true);
    expect(q.profiles.get('p1').status).toBe('stopped');
    expect(q.profiles.get('p1').pid).toBeNull();
    expect(q.broadcaster).toHaveBeenCalledTimes(1);
    expect(q.broadcaster).toHaveBeenCalledWith('p1', 'stopped');
    // Safe event: only profileId+status, no pid leak through broadcaster args.
    expect(q.broadcaster.mock.calls[0].length).toBe(2);
  });

  it('is tolerant to duplicate notifications (no second broadcast)', () => {
    const q = createFakeQueries({ p1: { id: 'p1', status: 'running', pid: 1 } });
    const service = createService(runtime, q);
    service.transitionProfileToStopped({ type: 'unexpected_exit', browserInstanceId: 'e1', profileId: 'p1' });
    const res = service.transitionProfileToStopped({ type: 'unexpected_exit', browserInstanceId: 'e1', profileId: 'p1' });
    expect(res.alreadyStopped).toBe(true);
    expect(q.broadcaster).toHaveBeenCalledTimes(1);
  });

  it('ignores stale event for a newer instance of the same profile', () => {
    const q = createFakeQueries({ pA: { id: 'pA', status: 'running', pid: 1 } });
    const service = createService(runtime, q);
    // Current managed instance is instance-2.
    const instance2 = runtime.registry.createInstance('pA');
    runtime.registry.markRunning(instance2);
    const res = service.transitionProfileToStopped({
      type: 'unexpected_exit', browserInstanceId: 'instance-1-old', profileId: 'pA',
    });
    expect(res.stale).toBe(true);
    expect(q.profiles.get('pA').status).toBe('running');
    expect(q.broadcaster).not.toHaveBeenCalled();
  });

  it('accepts event matching the current active instance', () => {
    const q = createFakeQueries({ pA: { id: 'pA', status: 'running', pid: 5 } });
    const service = createService(runtime, q);
    const instance2 = runtime.registry.createInstance('pA');
    runtime.registry.markRunning(instance2);
    const res = service.transitionProfileToStopped({
      type: 'unexpected_error', browserInstanceId: instance2, profileId: 'pA',
    });
    expect(res.transitioned).toBe(true);
    expect(q.broadcaster).toHaveBeenCalledWith('pA', 'stopped');
  });

  it('foreign profile event does not mutate another profile', () => {
    const q = createFakeQueries({
      pA: { id: 'pA', status: 'running', pid: 1 },
      pB: { id: 'pB', status: 'running', pid: 2 },
    });
    const service = createService(runtime, q);
    service.transitionProfileToStopped({ type: 'unexpected_exit', browserInstanceId: 'eA', profileId: 'pA' });
    expect(q.profiles.get('pB').status).toBe('running');
    expect(q.broadcaster).toHaveBeenCalledWith('pA', 'stopped');
    expect(q.broadcaster).not.toHaveBeenCalledWith('pB', expect.anything());
  });

  it('unknown profile returns notFound without throw', () => {
    const q = createFakeQueries({});
    const service = createService(runtime, q);
    expect(service.transitionProfileToStopped({ type: 'shutdown', profileId: 'ghost' })).toEqual({ notFound: true });
  });
});

describe('BrowserLifecycleService — start failure', () => {
  it('runtime start failure after starting resets to stopped with PID null and one event', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    runtime.start = vi.fn().mockRejectedValue(new Error('spawn boom'));
    const q = createFakeQueries({ p1: { id: 'p1', status: 'stopped', pid: null } });
    // Minimal profile shape for start(): bypass proxy/geo/browser-path by stubbing internals.
    const service = createService(runtime, q);
    service._buildArgs = () => ['--remote-debugging-port=0'];
    // Use a real temp file as browser binary so the existsSync check passes.
    const { createRequire } = await import('module');
    const requireCjs = createRequire(import.meta.url);
    const fsCjs = requireCjs('fs');
    const osCjs = requireCjs('os');
    const pathCjs = requireCjs('path');
    const fakeBin = pathCjs.join(osCjs.tmpdir(), `fake-chrome-${Date.now()}`);
    fsCjs.writeFileSync(fakeBin, 'x');
    service._getBrowserPath = async () => fakeBin;
    q.profiles.set('p1', {
      id: 'p1', status: 'stopped', pid: null, proxy_id: null, timezone: null,
      profile_path: null, fingerprint_seed: 's', screen_resolution: 'r',
      hardware_cores: '2', hardware_memory: '4', extensions: '[]',
    });
    try {
      await expect(service.start({ profileId: 'p1' })).rejects.toThrow('spawn boom');
    } finally {
      try { fsCjs.unlinkSync(fakeBin); } catch { /* ignore */ }
    }
    expect(q.profiles.get('p1').status).toBe('stopped');
    expect(q.profiles.get('p1').pid).toBeNull();
    // Exactly one stopped broadcast from the failure transition (plus one starting).
    const stoppedEvents = q.events.filter((e) => e.status === 'stopped');
    expect(stoppedEvents).toHaveLength(1);
    expect(runtime.registry.getAllInstances().filter((r) => r.profileId === 'p1' && r.state !== 'failed')).toHaveLength(0);
  });
});

describe('BrowserLifecycleService — normal stop', () => {
  it('stop() performs runtime stop then single stopped transition', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    runtime._isProcessAlive = () => false;
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    const q = createFakeQueries({ p1: { id: 'p1', status: 'running', pid: 999 } });
    const service = createService(runtime, q);
    const res = await service.stop({ profileId: 'p1' });
    expect(res).toEqual({ status: 'stopped' });
    expect(q.profiles.get('p1').status).toBe('stopped');
    expect(q.profiles.get('p1').pid).toBeNull();
    expect(q.broadcaster).toHaveBeenCalledTimes(1);
  });

  it('stop() of already-stopped profile throws conflict (HTTP 409 contract)', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const q = createFakeQueries({ p1: { id: 'p1', status: 'stopped', pid: null } });
    const service = createService(runtime, q);
    await expect(service.stop({ profileId: 'p1' })).rejects.toMatchObject({ code: 'PROFILE_BUSY' });
  });

  it('two profiles: stop of first leaves second running', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    runtime._isProcessAlive = () => false;
    const id1 = runtime.registry.createInstance('p1');
    const id2 = runtime.registry.createInstance('p2');
    runtime.registry.markRunning(id1);
    runtime.registry.markRunning(id2);
    const q = createFakeQueries({
      p1: { id: 'p1', status: 'running', pid: 1 },
      p2: { id: 'p2', status: 'running', pid: 2 },
    });
    const service = createService(runtime, q);
    await service.stop({ profileId: 'p1' });
    expect(q.profiles.get('p1').status).toBe('stopped');
    expect(q.profiles.get('p2').status).toBe('running');
    expect(runtime.registry.getInstance(id2).state).toBe(BrowserInstanceState.RUNNING);
  });
});

describe('BrowserLifecycleService — getStatus DTO', () => {
  it('returns opaque instance UUID and no internals', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    runtime.registry.setInternalData(id, { processIdentity: { pid: 1234 }, cdpEndpoint: 'http://127.0.0.1:9999' });
    const q = createFakeQueries({ p1: { id: 'p1', status: 'running', pid: 1234 } });
    const service = createService(runtime, q);
    const dto = await service.getStatus({ profileId: 'p1' });
    // WMM-20260922-03 §5.2 safe DTO + legacy aliases for the inherited router.
    expect(dto).toMatchObject({ id: 'p1', status: 'running', browser_instance_id: id });
    expect(dto).toMatchObject({ profile_id: 'p1', state: 'running' });
    expect(dto.updated_at).toEqual(expect.any(String));
    expect(JSON.stringify(dto)).not.toContain('1234');
    expect(JSON.stringify(dto)).not.toContain('127.0.0.1');
  });

  it('returns null browser_instance_id for stopped profile', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const q = createFakeQueries({ p1: { id: 'p1', status: 'stopped', pid: null } });
    const service = createService(runtime, q);
    const dto = await service.getStatus({ profileId: 'p1' });
    expect(dto.browser_instance_id).toBeNull();
  });
});
