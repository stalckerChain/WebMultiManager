/**
 * Behavioral tests for CurrentProcessBrowserRuntime (production module).
 * All tests exercise the real runtime with injected fake child doubles.
 * No source-text assertions.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { CurrentProcessBrowserRuntime, MAX_TERMINAL_RESULTS } from '../../src/runtime/current-process-runtime';
import { BrowserInstanceState } from '../../src/runtime/browser-runtime';
import { getBrowserRuntime as getRuntime, resetBrowserRuntime } from '../../src/runtime/index';

/**
 * Fake child supporting on/once/removeListener/emit like a real ChildProcess.
 */
function createFakeChild(pid = 99999) {
  const listeners = new Map();
  const child = {
    pid,
    on(event, cb) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push({ cb, once: false });
      return child;
    },
    once(event, cb) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push({ cb, once: true });
      return child;
    },
    removeListener(event, cb) {
      const arr = listeners.get(event) || [];
      listeners.set(event, arr.filter((e) => e.cb !== cb));
      return child;
    },
    removeAllListeners(event) {
      if (event) listeners.delete(event);
      else listeners.clear();
      return child;
    },
    emit(event, ...args) {
      const arr = listeners.get(event) || [];
      listeners.set(event, arr.filter((e) => !e.once));
      for (const e of [...arr]) {
        e.cb(...args);
      }
      return true;
    },
    listenerCount(event) {
      return (listeners.get(event) || []).length;
    },
  };
  return child;
}

function wireMonitored(runtime, browserInstanceId, profileId, child) {
  const onError = (err) => runtime._handleUnexpectedError(browserInstanceId, profileId, err, null, null);
  const onExit = (code, signal) => runtime._handleUnexpectedExit(browserInstanceId, profileId, code, signal, null, null);
  child.on('error', onError);
  child.on('exit', onExit);
  runtime.monitoredProcesses.set(browserInstanceId, { child, onError, onExit });
  return { onError, onExit };
}

describe('BrowserRuntime — contract', () => {
  it('registry is exposed via getRegistry()', () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const registry = runtime.getRegistry();
    expect(registry).toBeDefined();
    expect(typeof registry.createInstance).toBe('function');
    expect(typeof registry.getInstance).toBe('function');
    expect(typeof registry.findActiveByProfileId).toBe('function');
  });

  it('has all 7 contract methods', () => {
    const runtime = new CurrentProcessBrowserRuntime();
    for (const m of ['start', 'stop', 'getStatus', 'getCdpEndpoint', 'getStreamTarget', 'cleanup', 'reconcile']) {
      expect(typeof runtime[m]).toBe('function');
    }
  });

  it('isShuttingDown() returns false initially', () => {
    const runtime = new CurrentProcessBrowserRuntime();
    expect(runtime.isShuttingDown()).toBe(false);
  });

  it('terminal event contract carries identity without internals', () => {
    const events = [];
    const runtime = new CurrentProcessBrowserRuntime({ onTerminalEvent: (e) => events.push(e) });
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    runtime._handleUnexpectedError(id, 'p1', new Error('boom'), null, null);
    expect(events).toHaveLength(1);
    const e = events[0];
    expect(e.type).toBe('unexpected_error');
    expect(e.browserInstanceId).toBe(id);
    expect(e.profileId).toBe('p1');
    expect(e.state).toBe(BrowserInstanceState.FAILED);
    expect(e.reason).toBeDefined();
    expect(e).not.toHaveProperty('pid');
    expect(e).not.toHaveProperty('cdpEndpoint');
    expect(e).not.toHaveProperty('argv');
  });
});

describe('BrowserRuntime — real stop/exit sequence', () => {
  it('normal stop with monitored child emitting exit while stop awaits is stable', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    const child = createFakeChild(42421);
    wireMonitored(runtime, id, 'p1', child);

    // Controlled liveness/CDP/signal hooks: process looks alive, no CDP endpoint,
    // first natural-exit wait times out, SIGTERM emits exit (like a real browser).
    runtime._isProcessAlive = () => true;
    runtime._sendCdpBrowserClose = async () => {};
    const sendSignal = vi.fn(async () => {
      child.emit('exit', 0, null);
    });
    runtime._sendSignal = sendSignal;
    runtime._waitForExit = async (c, timeoutMs) => {
      // First wait (natural exit): time out quickly; second wait resolves via emitted exit.
      if (sendSignal.mock.calls.length === 0) {
        await new Promise((r) => setTimeout(r, 10));
        return false;
      }
      return true;
    };

    const result = await runtime.stop(id, { timeoutMs: 20 });

    expect(result.state).toBe(BrowserInstanceState.STOPPED);
    expect(result.browserInstanceId).toBe(id);
    expect(result.profileId).toBe('p1');
    expect(result.stoppedAt).toBeDefined();
    // Expected exit in STOPPING never marks failed.
    expect(runtime.terminalResults.get(id).state).toBe(BrowserInstanceState.STOPPED);
    // Resources released exactly once; record removed after StopResult formed.
    expect(runtime.monitoredProcesses.has(id)).toBe(false);
    expect(runtime.registry.hasInstance(id)).toBe(false);
    expect(sendSignal).toHaveBeenCalledTimes(1);
    expect(sendSignal).toHaveBeenCalledWith(42421, 'SIGTERM', 'p1');
  });

  it('repeat runtime stop before cleanup sends no second signal and is stable', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    runtime._isProcessAlive = () => false; // no child: immediate close path

    const result1 = await runtime.stop(id);
    const signalSpy = vi.fn();
    runtime._sendSignal = signalSpy;
    const result2 = await runtime.stop(id);

    expect(result1.state).toBe(BrowserInstanceState.STOPPED);
    expect(result2.state).toBe(BrowserInstanceState.STOPPED);
    expect(result1.stoppedAt).toBe(result2.stoppedAt);
    expect(signalSpy).not.toHaveBeenCalled();
  });

  it('post-cleanup stop has defined behavior (InstanceNotFoundError)', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    runtime._isProcessAlive = () => false;
    await runtime.stop(id);
    await runtime.cleanup(id);
    expect(runtime.terminalResults.has(id)).toBe(false);
    await expect(runtime.stop(id)).rejects.toThrow(/не найден/);
  });

  it('stop of unknown instance throws InstanceNotFoundError', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    await expect(runtime.stop('nope')).rejects.toThrow();
  });

  it('stop during stopping state returns current state', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markStopping(id);
    const result = await runtime.stop(id);
    expect(result.state).toBe(BrowserInstanceState.STOPPING);
  });
});

describe('BrowserRuntime — two-instance isolation', () => {
  it('normal stop of first does not touch second record/listeners', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    runtime._isProcessAlive = () => false;
    const id1 = runtime.registry.createInstance('p1');
    const id2 = runtime.registry.createInstance('p2');
    runtime.registry.markRunning(id1);
    runtime.registry.markRunning(id2);
    const c1 = createFakeChild(111);
    const c2 = createFakeChild(222);
    wireMonitored(runtime, id1, 'p1', c1);
    wireMonitored(runtime, id2, 'p2', c2);

    await runtime.stop(id1);

    expect(runtime.registry.hasInstance(id1)).toBe(false);
    expect(runtime.registry.getInstance(id2).state).toBe(BrowserInstanceState.RUNNING);
    expect(runtime.monitoredProcesses.has(id2)).toBe(true);
    expect(c2.listenerCount('exit')).toBeGreaterThan(0);
  });

  it('unexpected error of first does not affect second', () => {
    const events = [];
    const runtime = new CurrentProcessBrowserRuntime({ onTerminalEvent: (e) => events.push(e) });
    const id1 = runtime.registry.createInstance('p1');
    const id2 = runtime.registry.createInstance('p2');
    runtime.registry.markRunning(id1);
    runtime.registry.markRunning(id2);
    wireMonitored(runtime, id1, 'p1', createFakeChild(111));
    wireMonitored(runtime, id2, 'p2', createFakeChild(222));

    runtime._handleUnexpectedError(id1, 'p1', new Error('crash-1'), null, null);

    expect(events).toHaveLength(1);
    expect(events[0].browserInstanceId).toBe(id1);
    expect(runtime.registry.getInstance(id2).state).toBe(BrowserInstanceState.RUNNING);
    expect(runtime.monitoredProcesses.has(id2)).toBe(true);
  });

  it('unexpected exit of first does not affect second', () => {
    const events = [];
    const runtime = new CurrentProcessBrowserRuntime({ onTerminalEvent: (e) => events.push(e) });
    const id1 = runtime.registry.createInstance('p1');
    const id2 = runtime.registry.createInstance('p2');
    runtime.registry.markRunning(id1);
    runtime.registry.markRunning(id2);
    wireMonitored(runtime, id1, 'p1', createFakeChild(111));
    wireMonitored(runtime, id2, 'p2', createFakeChild(222));

    runtime._handleUnexpectedExit(id1, 'p1', 1, null, null, null);

    expect(events).toHaveLength(1);
    expect(events[0].browserInstanceId).toBe(id1);
    expect(runtime.registry.getInstance(id2).state).toBe(BrowserInstanceState.RUNNING);
  });

  it('cleanup of first does not affect second', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    runtime._isProcessAlive = () => false;
    const id1 = runtime.registry.createInstance('p1');
    const id2 = runtime.registry.createInstance('p2');
    runtime.registry.markRunning(id1);
    runtime.registry.markRunning(id2);
    await runtime.stop(id1);
    await runtime.cleanup(id1);
    expect(runtime.registry.hasInstance(id1)).toBe(false);
    expect(runtime.registry.getInstance(id2).state).toBe(BrowserInstanceState.RUNNING);
  });
});

describe('BrowserRuntime — unexpected paths', () => {
  it('expected exit during STOPPING keeps record for stop()', () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markStopping(id);
    const child = createFakeChild();
    wireMonitored(runtime, id, 'p1', child);
    runtime._handleUnexpectedExit(id, 'p1', 0, null, null, null);
    expect(runtime.registry.hasInstance(id)).toBe(true);
    expect(runtime.registry.getInstance(id).state).toBe(BrowserInstanceState.STOPPING);
    expect(runtime.registry.getInstance(id).failure).toBeNull();
  });

  it('unexpected exit caches FAILED terminal result and notifies before cleanup', () => {
    const events = [];
    const runtime = new CurrentProcessBrowserRuntime({ onTerminalEvent: (e) => events.push(e) });
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    runtime._handleUnexpectedExit(id, 'p1', 1, null, null, null);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('unexpected_exit');
    expect(events[0].state).toBe(BrowserInstanceState.FAILED);
    expect(events[0].code).toBe(1);
    expect(runtime.registry.hasInstance(id)).toBe(false);
    expect(runtime.terminalResults.get(id).state).toBe(BrowserInstanceState.FAILED);
    // Repeat stop before cleanup returns cached FAILED result, no throw.
    return expect(runtime.stop(id)).resolves.toMatchObject({ state: BrowserInstanceState.FAILED });
  });
});

describe('BrowserRuntime — bounded terminal cache', () => {
  it('cache is bounded with FIFO eviction', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    runtime._isProcessAlive = () => false;
    const ids = [];
    const total = MAX_TERMINAL_RESULTS + 5;
    for (let i = 0; i < total; i++) {
      const id = runtime.registry.createInstance(`p-${i}`);
      runtime.registry.markRunning(id);
      ids.push(id);
      await runtime.stop(id);
    }
    expect(runtime.terminalResults.size).toBeLessThanOrEqual(MAX_TERMINAL_RESULTS);
    expect(runtime.terminalResults.has(ids[0])).toBe(false);
    expect(runtime.terminalResults.has(ids[ids.length - 1])).toBe(true);
  });

  it('cleanup removes cache entry; shutdown clears cache', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    runtime._isProcessAlive = () => false;
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    await runtime.stop(id);
    expect(runtime.terminalResults.has(id)).toBe(true);
    await runtime.cleanup(id);
    expect(runtime.terminalResults.has(id)).toBe(false);

    const id2 = runtime.registry.createInstance('p2');
    runtime.registry.markRunning(id2);
    await runtime.stop(id2);
    await runtime.coordinatedShutdown();
    expect(runtime.terminalResults.size).toBe(0);
  });
});

describe('BrowserRuntime — coordinated shutdown', () => {
  it('shutdown stops managed instances, emits shutdown events, returns details', async () => {
    const events = [];
    const runtime = new CurrentProcessBrowserRuntime({ onTerminalEvent: (e) => events.push(e) });
    runtime._isProcessAlive = () => false;
    const id1 = runtime.registry.createInstance('p1');
    const id2 = runtime.registry.createInstance('p2');
    runtime.registry.markRunning(id1);
    runtime.registry.markRunning(id2);

    const result = await runtime.coordinatedShutdown();

    expect(result.stopped).toBe(2);
    expect(result.details).toHaveLength(2);
    expect(events.filter((e) => e.type === 'shutdown')).toHaveLength(2);
    expect(runtime.registry.getAllInstances()).toHaveLength(0);
    expect(runtime.isShuttingDown()).toBe(true);
  });

  it('shutdown is single-flight for parallel calls', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const [r1, r2] = await Promise.all([runtime.coordinatedShutdown(), runtime.coordinatedShutdown()]);
    expect(r1).toBe(r2);
  });

  it('shutdown blocks new starts', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    await runtime.coordinatedShutdown();
    await expect(runtime.start({ profileId: 'p1', browserPath: '/bin/false', args: [] })).rejects.toThrow();
  });
});

describe('BrowserRuntime — status and endpoints', () => {
  it('getStatus exposes no PID/endpoint internals', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    const status = await runtime.getStatus(id);
    expect(status.browserInstanceId).toBe(id);
    expect(status).not.toHaveProperty('pid');
    expect(status).not.toHaveProperty('cdpEndpoint');
  });

  it('getCdpEndpoint throws for stopped instance', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markStopped(id);
    await expect(runtime.getCdpEndpoint(id)).rejects.toThrow();
  });

  it('reconcile returns 0 for empty in-memory registry', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    await expect(runtime.reconcile()).resolves.toEqual({ resetCount: 0 });
  });
});

describe('BrowserRuntime — singleton', () => {
  beforeEach(() => resetBrowserRuntime());
  it('getRuntime returns singleton', () => {
    expect(getRuntime()).toBe(getRuntime());
  });

  it('production default is LocalXvfbRuntime, legacy stays explicit', async () => {
    const index = await import('../../src/runtime/index.js');
    resetBrowserRuntime();
    // Name comparison: ESM import vs CJS require may duplicate class identity.
    expect(getRuntime().constructor.name).toBe('LocalXvfbRuntime');
    resetBrowserRuntime();
    const legacy = getRuntime({ kind: 'current-process' });
    expect(legacy.constructor.name).toBe('CurrentProcessBrowserRuntime');
    resetBrowserRuntime();
    void index;
  });
});
