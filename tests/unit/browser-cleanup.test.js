/**
 * Behavioral tests for stop/cleanup delegation:
 * - runtime-provider.stopProfile is a thin adapter of BrowserLifecycleService
 * - public DTOs expose no PID/CDP/VNC internals
 */

import { describe, it, expect, vi } from 'vitest';
import { CurrentProcessBrowserRuntime } from '../../src/runtime/current-process-runtime';
import { BrowserLifecycleService } from '../../src/services/browser-lifecycle';

function createFakeQueries(status = 'running') {
  const store = new Map([['p1', { id: 'p1', status, pid: status === 'running' ? 777 : null }]]);
  const events = [];
  return {
    store,
    events,
    profileQueries: {
      getById: (id) => store.get(id) || null,
      updateStatus: vi.fn((id, s) => { store.get(id).status = s; }),
      updatePid: vi.fn((id, pid) => { store.get(id).pid = pid; }),
    },
    logQueries: { add: vi.fn() },
    broadcaster: vi.fn((id, s) => events.push({ id, s })),
  };
}

describe('runtime-provider.stopProfile — thin lifecycle adapter', () => {
  it('delegates to lifecycle service and returns stopped', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    runtime._isProcessAlive = () => false;
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    const q = createFakeQueries('running');
    const service = new BrowserLifecycleService({
      runtime,
      profileQueries: q.profileQueries,
      logQueries: q.logQueries,
      broadcaster: q.broadcaster,
      serviceLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const provider = await import('../../src/runtime-provider.js');
    const result = await provider.stopProfile('p1', { lifecycleService: service });
    expect(result).toEqual({ status: 'stopped' });
    expect(q.store.get('p1').status).toBe('stopped');
    expect(q.store.get('p1').pid).toBeNull();
    // Single safe broadcast via service (adapter adds no second broadcast).
    expect(q.broadcaster).toHaveBeenCalledTimes(1);
    expect(q.broadcaster).toHaveBeenCalledWith('p1', 'stopped');
  });

  it('maps already-stopped service conflict to already_stopped (HTTP 409)', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const q = createFakeQueries('stopped');
    const service = new BrowserLifecycleService({
      runtime,
      profileQueries: q.profileQueries,
      logQueries: q.logQueries,
      broadcaster: q.broadcaster,
      serviceLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const provider = await import('../../src/runtime-provider.js');
    const result = await provider.stopProfile('p1', { lifecycleService: service });
    expect(result).toEqual({ status: 'already_stopped' });
  });

  it('maps missing profile to not_found (HTTP 404)', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const q = createFakeQueries('running');
    q.profileQueries.getById = () => null;
    const service = new BrowserLifecycleService({
      runtime,
      profileQueries: q.profileQueries,
      logQueries: q.logQueries,
      broadcaster: q.broadcaster,
      serviceLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const provider = await import('../../src/runtime-provider.js');
    const result = await provider.stopProfile('ghost', { lifecycleService: service });
    expect(result).toEqual({ status: 'not_found' });
  });
});

describe('cleanup — runtime idempotency', () => {
  it('two cleanup calls are safe and scoped', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    runtime._isProcessAlive = () => false;
    const id1 = runtime.registry.createInstance('p1');
    const id2 = runtime.registry.createInstance('p2');
    runtime.registry.markRunning(id1);
    runtime.registry.markRunning(id2);
    await runtime.stop(id1);
    expect(await runtime.cleanup(id1)).toEqual({ cleaned: true });
    expect(await runtime.cleanup(id1)).toEqual({ cleaned: true });
    expect(runtime.registry.hasInstance(id2)).toBe(true);
  });

  it('cleanup of unknown instance is safe', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    expect(await runtime.cleanup('ghost')).toEqual({ cleaned: true });
  });
});

describe('public DTO — no internal leakage', () => {
  it('status DTO contains only id/status/browser_instance_id', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    runtime.registry.setInternalData(id, {
      processIdentity: { pid: 5555 },
      cdpEndpoint: 'http://127.0.0.1:9222',
    });
    const q = createFakeQueries('running');
    const service = new BrowserLifecycleService({
      runtime,
      profileQueries: q.profileQueries,
      logQueries: q.logQueries,
      broadcaster: q.broadcaster,
      serviceLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const dto = await service.getStatus({ profileId: 'p1' });
    // WMM-20260922-03 §5.2 safe DTO (+ legacy id/status aliases for the
    // inherited runtime router). No other keys may appear.
    expect(Object.keys(dto).sort()).toEqual(['browser_instance_id', 'id', 'profile_id', 'state', 'status', 'updated_at']);
    const raw = JSON.stringify(dto);
    for (const secret of ['5555', '9222', 'cdp', 'vnc', 'argv', '/tmp', 'stack']) {
      expect(raw.toLowerCase()).not.toContain(secret);
    }
  });
});
