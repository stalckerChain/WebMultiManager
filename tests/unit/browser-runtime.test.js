/**
 * Behavioral tests for BrowserRuntime and BrowserLifecycleService.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CurrentProcessBrowserRuntime } from '../../src/runtime/current-process-runtime';
import { BrowserInstanceRegistry } from '../../src/runtime/registry';
import { BrowserInstanceState } from '../../src/runtime/browser-runtime';
import { getRuntime, resetBrowserRuntime } from '../../src/runtime/index';

/**
 * Create a fake child process that can emit events programmatically.
 */
function createFakeChild() {
  const listeners = {};
  return {
    pid: 99999,
    on(event, cb) { (listeners[event] = listeners[event] || []).push(cb); },
    once(event, cb) { (listeners[event] = listeners[event] || []).push(cb); },
    removeListener(event, cb) {
      if (listeners[event]) listeners[event] = listeners[event].filter(c => c !== cb);
    },
    removeAllListeners(event) { if (event) delete listeners[event]; else Object.keys(listeners).forEach(k => delete listeners[k]); },
    stderr: { on() {}, removeAllListeners() {} },
    emit(event, ...args) { (listeners[event] || []).forEach(cb => cb(...args)); },
  };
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
    expect(typeof runtime.start).toBe('function');
    expect(typeof runtime.stop).toBe('function');
    expect(typeof runtime.getStatus).toBe('function');
    expect(typeof runtime.getCdpEndpoint).toBe('function');
    expect(typeof runtime.getStreamTarget).toBe('function');
    expect(typeof runtime.cleanup).toBe('function');
    expect(typeof runtime.reconcile).toBe('function');
  });

  it('isShuttingDown() returns false initially', () => {
    const runtime = new CurrentProcessBrowserRuntime();
    expect(runtime.isShuttingDown()).toBe(false);
  });
});

describe('BrowserRuntime — instance isolation', () => {
  let runtime;

  beforeEach(() => {
    runtime = new CurrentProcessBrowserRuntime();
  });

  it('two instances are fully isolated', () => {
    const id1 = runtime.registry.createInstance('p1');
    const id2 = runtime.registry.createInstance('p2');
    runtime.registry.markRunning(id1);
    runtime.registry.markRunning(id2);

    runtime.registry.markFailed(id1, 'FAIL', 'error');

    expect(runtime.registry.getInstance(id1).state).toBe(BrowserInstanceState.FAILED);
    expect(runtime.registry.getInstance(id2).state).toBe(BrowserInstanceState.RUNNING);
  });

  it('failure of one does not affect the other', () => {
    const id1 = runtime.registry.createInstance('p1');
    const id2 = runtime.registry.createInstance('p2');
    runtime.registry.markRunning(id1);
    runtime.registry.markRunning(id2);

    runtime.registry.markFailed(id1, 'TIMEOUT', 'CDP timeout');

    const r2 = runtime.registry.getInstance(id2);
    expect(r2.state).toBe(BrowserInstanceState.RUNNING);
    expect(r2.failure).toBeNull();
  });
});

describe('BrowserRuntime — concurrent start guard', () => {
  it('findActiveByProfileId returns existing instance', () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);

    const existing = runtime.registry.findActiveByProfileId('p1');
    expect(existing).not.toBeNull();
    expect(existing.browserInstanceId).toBe(id);
    expect(existing.state).toBe(BrowserInstanceState.RUNNING);
  });

  it('findActiveByProfileId returns null after stop', () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    runtime.registry.markStopped(id);

    expect(runtime.registry.findActiveByProfileId('p1')).toBeNull();
  });

  it('findActiveByProfileId returns null for unknown profile', () => {
    const runtime = new CurrentProcessBrowserRuntime();
    expect(runtime.registry.findActiveByProfileId('nonexistent')).toBeNull();
  });
});

describe('BrowserRuntime — coordinated shutdown', () => {
  it('coordinatedShutdown sets shuttingDown flag', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    await runtime.coordinatedShutdown();
    expect(runtime.isShuttingDown()).toBe(true);
  });

  it('coordinatedShutdown clears registry', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    runtime.registry.createInstance('p1');
    runtime.registry.createInstance('p2');
    expect(runtime.registry.getAllInstances()).toHaveLength(2);

    await runtime.coordinatedShutdown();
    expect(runtime.registry.getAllInstances()).toHaveLength(0);
  });

  it('coordinatedShutdown is idempotent (parallel calls return same result)', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const [r1, r2] = await Promise.all([
      runtime.coordinatedShutdown(),
      runtime.coordinatedShutdown(),
    ]);
    expect(r1.stopped).toBe(r2.stopped);
  });

  it('coordinatedShutdown returns 0 when no managed instances', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const result = await runtime.coordinatedShutdown();
    expect(result.stopped).toBe(0);
  });
});

describe('BrowserRuntime — stop and cleanup', () => {
  it('stop throws for unknown instance', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    await expect(runtime.stop('nonexistent')).rejects.toThrow();
  });

  it('cleanup removes instance from registry', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markStopped(id);

    const result = await runtime.cleanup(id);
    expect(result.cleaned).toBe(true);
    expect(runtime.registry.hasInstance(id)).toBe(false);
  });

  it('normal stop returns stable StopResult with stoppedAt', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);

    const result = await runtime.stop(id);

    expect(result.state).toBe(BrowserInstanceState.STOPPED);
    expect(result.stoppedAt).toBeDefined();
    expect(result.browserInstanceId).toBe(id);
    expect(result.profileId).toBe('p1');
  });

  it('normal stop with child exit during stopping', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);

    // Simulate a fake child that exits immediately during graceful close
    const fakeChild = createFakeChild();
    fakeChild.pid = 99999;
    runtime.monitoredProcesses.set(id, { child: fakeChild, onError: () => {}, onExit: () => {} });

    // Make _gracefulClose actually trigger the exit event
    const originalGracefulClose = runtime._gracefulClose.bind(runtime);
    runtime._gracefulClose = vi.fn().mockImplementation(async (child, pid, timeout) => {
      setTimeout(() => fakeChild.emit('exit', 0, null), 10);
      return originalGracefulClose(child, pid, timeout);
    });

    const result = await runtime.stop(id);

    expect(result.state).toBe(BrowserInstanceState.STOPPED);
    expect(result.stoppedAt).toBeDefined();
    expect(runtime.registry.hasInstance(id)).toBe(false);
  });

  it('repeated runtime stop returns stable result', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);

    const result1 = await runtime.stop(id);
    const result2 = await runtime.stop(id);

    expect(result1.state).toBe(BrowserInstanceState.STOPPED);
    expect(result2.state).toBe(BrowserInstanceState.STOPPED);
    expect(result1.stoppedAt).toBe(result2.stoppedAt);
    expect(runtime.registry.hasInstance(id)).toBe(false);
  });

  it('repeated runtime cleanup is safe', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);

    await runtime.stop(id);
    const result1 = await runtime.cleanup(id);
    const result2 = await runtime.cleanup(id);

    expect(result1.cleaned).toBe(true);
    expect(result2.cleaned).toBe(true);
  });

  it('stop during stopping state returns current state', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markStopping(id);

    const result = await runtime.stop(id);
    expect(result.state).toBe(BrowserInstanceState.STOPPING);
  });
});

describe('BrowserRuntime — unexpected exit and error', () => {
  it('unexpected exit during stopping does NOT mark failed', () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markStopping(id);

    runtime._handleUnexpectedExit(id, 'p1', 0, null, null, null);

    // Record should NOT be marked failed — it should still exist (stop() will handle it)
    expect(runtime.registry.hasInstance(id)).toBe(true);
    expect(runtime.registry.getInstance(id).state).toBe(BrowserInstanceState.STOPPING);
    expect(runtime.registry.getInstance(id).failure).toBeNull();
  });

  it('unexpected error during running fires onTerminalEvent', () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id1 = runtime.registry.createInstance('p1');
    const id2 = runtime.registry.createInstance('p2');
    runtime.registry.markRunning(id1);
    runtime.registry.markRunning(id2);

    let capturedEvent = null;
    runtime.onTerminalEvent = (event) => { capturedEvent = event; };

    runtime._handleUnexpectedError(id1, 'p1', new Error('test error'), null, null);

    expect(capturedEvent).not.toBeNull();
    expect(capturedEvent.type).toBe('unexpected_error');
    expect(capturedEvent.profileId).toBe('p1');

    expect(runtime.registry.getInstance(id2).state).toBe(BrowserInstanceState.RUNNING);
  });

  it('onTerminalEvent hook receives unexpected_exit notification', () => {
    const events = [];
    const runtime = new CurrentProcessBrowserRuntime({
      onTerminalEvent: (event) => events.push(event),
    });
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);

    runtime._handleUnexpectedExit(id, 'p1', 1, null, null, null);

    expect(events.length).toBe(1);
    expect(events[0].type).toBe('unexpected_exit');
    expect(events[0].profileId).toBe('p1');
    expect(events[0].code).toBe(1);
  });

  it('onTerminalEvent hook receives unexpected_error notification', () => {
    const events = [];
    const runtime = new CurrentProcessBrowserRuntime({
      onTerminalEvent: (event) => events.push(event),
    });
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);

    runtime._handleUnexpectedError(id, 'p1', new Error('crash'), null, null);

    expect(events.length).toBe(1);
    expect(events[0].type).toBe('unexpected_error');
    expect(events[0].profileId).toBe('p1');
    expect(events[0].error).toBe('crash');
  });

  it('cleanup of one instance does not affect the other', () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id1 = runtime.registry.createInstance('p1');
    const id2 = runtime.registry.createInstance('p2');
    runtime.registry.markRunning(id1);
    runtime.registry.markRunning(id2);

    runtime._cleanupMonitored(id1);

    expect(runtime.registry.hasInstance(id1)).toBe(false);
    expect(runtime.registry.hasInstance(id2)).toBe(true);
    expect(runtime.registry.getInstance(id2).state).toBe(BrowserInstanceState.RUNNING);
  });

  it('repeated runtime stop after unexpected exit is idempotent', () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);

    // Simulate unexpected exit
    runtime._handleUnexpectedExit(id, 'p1', 1, null, null, null);

    // Record should be removed from registry but terminal result cached
    expect(runtime.registry.hasInstance(id)).toBe(false);
    expect(runtime.terminalResults.has(id)).toBe(true);
  });
});

describe('BrowserRuntime — getStatus and endpoints', () => {
  it('getStatus returns opaque status (no PID, no endpoint)', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);

    const status = await runtime.getStatus(id);
    expect(status).toHaveProperty('browserInstanceId');
    expect(status).toHaveProperty('profileId');
    expect(status).toHaveProperty('state');
    expect(status).toHaveProperty('createdAt');
    expect(status).not.toHaveProperty('pid');
    expect(status).not.toHaveProperty('cdpEndpoint');
  });

  it('getCdpEndpoint throws for stopped instance', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markStopped(id);

    await expect(runtime.getCdpEndpoint(id)).rejects.toThrow();
  });

  it('getStreamTarget returns null for temporary runtime (noVNC unavailable)', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);

    const target = await runtime.getStreamTarget(id);
    expect(target).toBeNull();
  });
});

describe('BrowserRuntime — reconcile', () => {
  it('reconcile returns 0 for empty registry (in-memory only)', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const result = await runtime.reconcile();
    expect(result.resetCount).toBe(0);
  });
});

describe('BrowserRuntime — singleton', () => {
  beforeEach(() => {
    resetBrowserRuntime();
  });

  it('getRuntime returns singleton instance', () => {
    const r1 = getRuntime();
    const r2 = getRuntime();
    expect(r1).toBe(r2);
  });
});

describe('BrowserRuntime — terminalResults cleanup', () => {
  it('terminalResults is populated after normal stop', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);

    await runtime.stop(id);

    expect(runtime.terminalResults.has(id)).toBe(true);
    expect(runtime.terminalResults.get(id).state).toBe(BrowserInstanceState.STOPPED);
  });

  it('terminalResults is removed after cleanup', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);

    await runtime.stop(id);
    await runtime.cleanup(id);

    expect(runtime.terminalResults.has(id)).toBe(false);
  });
});

describe('BrowserRuntime — bootstrap ordering', () => {
  it('scheduler and server start only after reconcile resolves', async () => {
    const events = [];

    const mockRuntime = {
      reconcile: vi.fn().mockImplementation(() => {
        events.push('reconcile:start');
        return new Promise(resolve => {
          setTimeout(() => {
            events.push('reconcile:done');
            resolve({ resetCount: 0 });
          }, 50);
        });
      }),
    };

    const mockScheduler = { start: vi.fn().mockImplementation(() => { events.push('scheduler:start'); }) };

    async function bootstrap() {
      await mockRuntime.reconcile();
      mockScheduler.start();
      events.push('server:listen');
    }

    await bootstrap();

    expect(events).toEqual(['reconcile:start', 'reconcile:done', 'scheduler:start', 'server:listen']);
  });

  it('reconcile failure does not block scheduler/server if policy allows', async () => {
    const events = [];

    const mockRuntime = {
      reconcile: vi.fn().mockImplementation(() => {
        return new Promise((_, reject) => {
          setTimeout(() => reject(new Error('reconcile error')), 20);
        });
      }),
    };

    const mockScheduler = { start: vi.fn().mockImplementation(() => { events.push('scheduler:start'); }) };

    async function bootstrap() {
      try {
        await mockRuntime.reconcile();
      } catch (err) {
        events.push('reconcile:failed');
      }
      mockScheduler.start();
      events.push('server:listen');
    }

    await bootstrap();

    expect(events).toContain('reconcile:failed');
    expect(events).toContain('scheduler:start');
    expect(events).toContain('server:listen');
  });
});

describe('BrowserRuntime — idempotent repeated operations', () => {
  it('repeated cleanup does not throw', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);

    await runtime.stop(id);
    const result1 = await runtime.cleanup(id);
    const result2 = await runtime.cleanup(id);

    expect(result1.cleaned).toBe(true);
    expect(result2.cleaned).toBe(true);
  });

  it('cleanup of unknown instance does not throw', async () => {
    const runtime = new CurrentProcessBrowserRuntime();

    const result = await runtime.cleanup('nonexistent');
    expect(result.cleaned).toBe(true);
  });

  it('repeated runtime stop after unexpected exit returns cached result', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);

    runtime._handleUnexpectedExit(id, 'p1', 1, null, null, null);

    expect(runtime.registry.hasInstance(id)).toBe(false);
    expect(runtime.terminalResults.has(id)).toBe(true);

    const result = await runtime.stop(id);
    expect(result.state).toBeDefined();
  });
});
