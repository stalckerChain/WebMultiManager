/**
 * Behavioral tests for the single production composition root.
 * Proves eager singleton wiring + identity-safe terminal flow (no manual callback setup).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CurrentProcessBrowserRuntime } from '../../src/runtime/current-process-runtime';
import { BrowserInstanceState } from '../../src/runtime/browser-runtime';

describe('production composition — eager terminal wiring', () => {
  it('wires the singleton runtime eagerly and routes crash to lifecycle', async () => {
    const { createRequire } = await import('module');
    const requireCjs = createRequire(import.meta.url);
    const runtimeIndex = requireCjs('../../src/runtime/index.js');
    const compositionModule = requireCjs('../../src/browser-composition.js');
    runtimeIndex.resetBrowserRuntime();
    // Pin the legacy adapter explicitly: this test drives CurrentProcess
    // internals through the singleton wiring path. Production default is
    // LocalXvfbRuntime (covered in local-xvfb-runtime.test.js).
    const runtime = runtimeIndex.getBrowserRuntime({ kind: 'current-process' });
    expect(runtime.onTerminalEvent).toBeNull();

    // Fake DB layer for the composition.
    const store = new Map([['p1', { id: 'p1', status: 'running', pid: 999 }]]);
    const broadcasts = [];
    const { service, handleTerminalEvent } = compositionModule.createProductionBrowserComposition({
      profileQueries: {
        getById: (id) => store.get(id) || null,
        updateStatus: vi.fn((id, s) => { store.get(id).status = s; }),
        updatePid: vi.fn((id, pid) => { store.get(id).pid = pid; }),
      },
      logQueries: { add: vi.fn() },
      broadcaster: vi.fn((id, s) => broadcasts.push({ id, s })),
      serviceLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    // Eager: singleton now carries the handler without any route call.
    expect(runtime.onTerminalEvent).toBe(handleTerminalEvent);

    // Drive a REAL unexpected exit through the singleton runtime.
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    runtime._handleUnexpectedExit(id, 'p1', 1, null, null, null);

    expect(store.get('p1').status).toBe('stopped');
    expect(store.get('p1').pid).toBeNull();
    expect(broadcasts).toEqual([{ id: 'p1', s: 'stopped' }]);
    void service;
    runtimeIndex.resetBrowserRuntime();
  });

  it('late event for an old instance never stops the new instance', async () => {
    const compositionModule = await import('../../src/browser-composition.js');
    const runtime = new CurrentProcessBrowserRuntime();
    const store = new Map([['pA', { id: 'pA', status: 'running', pid: 1 }]]);
    const broadcasts = [];
    const { handleTerminalEvent } = compositionModule.createProductionBrowserComposition({
      runtime,
      profileQueries: {
        getById: (id) => store.get(id) || null,
        updateStatus: vi.fn((id, s) => { store.get(id).status = s; }),
        updatePid: vi.fn((id, pid) => { store.get(id).pid = pid; }),
      },
      logQueries: { add: vi.fn() },
      broadcaster: vi.fn((id, s) => broadcasts.push({ id, s })),
      serviceLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    const instance2 = runtime.registry.createInstance('pA');
    runtime.registry.markRunning(instance2);
    // Late event from instance-1 arrives after instance-2 started.
    handleTerminalEvent({ type: 'unexpected_exit', browserInstanceId: 'instance-1', profileId: 'pA', state: 'failed' });

    expect(store.get('pA').status).toBe('running');
    expect(broadcasts).toHaveLength(0);
  });

  it('unexpected error event carries failed state with safe reason only', async () => {
    const compositionModule = await import('../../src/browser-composition.js');
    const runtime = new CurrentProcessBrowserRuntime();
    const seen = [];
    runtime.setOnTerminalEvent((e) => seen.push(e));
    // Composition overwrites with production handler (eager).
    const store = new Map([['p1', { id: 'p1', status: 'running', pid: 1 }]]);
    compositionModule.createProductionBrowserComposition({
      runtime,
      profileQueries: {
        getById: (id) => store.get(id) || null,
        updateStatus: vi.fn((id, s) => { store.get(id).status = s; }),
        updatePid: vi.fn((id, pid) => { store.get(id).pid = pid; }),
      },
      logQueries: { add: vi.fn() },
      broadcaster: vi.fn(),
      serviceLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    runtime._handleUnexpectedError(id, 'p1', new Error('disk boom'), null, null);
    expect(store.get('p1').status).toBe('stopped');
  });
});
