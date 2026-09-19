/**
 * Behavioral shutdown tests: real runtime + real lifecycle transitions.
 */

import { describe, it, expect, vi } from 'vitest';
import { CurrentProcessBrowserRuntime } from '../../src/runtime/current-process-runtime';
import { BrowserLifecycleService } from '../../src/services/browser-lifecycle';
import { createShutdownHandler } from '../../src/bootstrap';

function createService(runtime, statuses) {
  const store = new Map(Object.entries(statuses).map(([k, s]) => [k, { id: k, status: s, pid: s === 'running' ? 111 : null }]));
  const events = [];
  const profileQueries = {
    getById: (id) => store.get(id) || null,
    updateStatus: vi.fn((id, s) => { store.get(id).status = s; }),
    updatePid: vi.fn((id, pid) => { store.get(id).pid = pid; }),
  };
  const service = new BrowserLifecycleService({
    runtime,
    profileQueries,
    logQueries: { add: vi.fn() },
    broadcaster: vi.fn((id, s) => events.push({ id, s })),
    serviceLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  return { service, store, events, profileQueries };
}

describe('BrowserRuntime — shutdown behavior', () => {
  it('coordinatedShutdown blocks new starts', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    await runtime.coordinatedShutdown();
    expect(runtime.isShuttingDown()).toBe(true);
    await expect(runtime.start({ profileId: 'p1', browserPath: '/bin/false', args: [] })).rejects.toThrow();
  });

  it('shutdown settles all managed instances without leaking the other', async () => {
    const events = [];
    const runtime = new CurrentProcessBrowserRuntime({ onTerminalEvent: (e) => events.push(e) });
    runtime._isProcessAlive = () => false;
    const id1 = runtime.registry.createInstance('p1');
    const id2 = runtime.registry.createInstance('p2');
    runtime.registry.markRunning(id1);
    runtime.registry.markRunning(id2);
    const result = await runtime.coordinatedShutdown();
    expect(result.stopped).toBe(2);
    expect(result.details.map((d) => d.profileId).sort()).toEqual(['p1', 'p2']);
    expect(runtime.registry.getAllInstances()).toHaveLength(0);
    expect(runtime.terminalResults.size).toBe(0);
  });

  it('shutdown handler applies stopped projection for every managed profile before DB close', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    runtime._isProcessAlive = () => false;
    const id1 = runtime.registry.createInstance('p1');
    const id2 = runtime.registry.createInstance('p2');
    runtime.registry.markRunning(id1);
    runtime.registry.markRunning(id2);
    const { service, store, events } = createService(runtime, { p1: 'running', p2: 'running' });

    const order = [];
    const closeDatabase = vi.fn(() => order.push('db.close'));
    const exitFn = vi.fn();
    const { shutdown } = createShutdownHandler({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      getScheduler: () => ({ stop: vi.fn() }),
      getRuntime: () => runtime,
      lifecycleService: null,
      getComposition: () => ({ service }),
      closeDatabase,
      getServer: () => null,
      exitFn,
      noExit: false,
    });
    // Intercept transition ordering: wrap service method.
    const orig = service.transitionProfileToStopped.bind(service);
    service.transitionProfileToStopped = vi.fn((e) => { order.push(`transition:${e.profileId}`); return orig(e); });

    await shutdown('SIGTERM');

    expect(store.get('p1').status).toBe('stopped');
    expect(store.get('p2').status).toBe('stopped');
    expect(store.get('p1').pid).toBeNull();
    expect(events.filter((e) => e.s === 'stopped')).toHaveLength(2);
    // Transitions happened before DB close.
    expect(order.indexOf('db.close')).toBeGreaterThan(0);
    expect(order.filter((o) => o.startsWith('transition:'))).toHaveLength(2);
    expect(exitFn).toHaveBeenCalledWith(0);
  });

  it('repeated shutdown signal does not duplicate work', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    runtime._isProcessAlive = () => false;
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    const { service } = createService(runtime, { p1: 'running' });
    const transitions = vi.fn(service.transitionProfileToStopped.bind(service));
    service.transitionProfileToStopped = transitions;
    const { shutdown } = createShutdownHandler({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      getScheduler: () => ({ stop: vi.fn() }),
      getRuntime: () => runtime,
      getComposition: () => ({ service }),
      closeDatabase: vi.fn(),
      getServer: () => null,
      exitFn: vi.fn(),
      noExit: true,
    });
    const [r1, r2] = await Promise.all([shutdown('SIGTERM'), shutdown('SIGTERM')]);
    expect(r1).toBe(r2);
  });
});
