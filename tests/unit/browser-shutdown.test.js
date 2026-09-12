import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CurrentProcessBrowserRuntime } from '../../src/runtime/current-process-runtime';
import { BrowserInstanceState } from '../../src/runtime/browser-runtime';

describe('BrowserRuntime — shutdown', () => {
  it('coordinatedShutdown blocks new starts', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    await runtime.coordinatedShutdown();
    expect(runtime.isShuttingDown()).toBe(true);
  });

  it('coordinatedShutdown is idempotent (parallel calls)', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const [r1, r2] = await Promise.all([
      runtime.coordinatedShutdown(),
      runtime.coordinatedShutdown(),
    ]);
    expect(r1.stopped).toBe(r2.stopped);
  });

  it('coordinatedShutdown clears registry', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    runtime.registry.createInstance('p1');
    runtime.registry.createInstance('p2');
    expect(runtime.registry.getAllInstances()).toHaveLength(2);

    await runtime.coordinatedShutdown();
    expect(runtime.registry.getAllInstances()).toHaveLength(0);
  });
});

describe('BrowserRuntime — reconcile', () => {
  it('reconcile returns 0 for empty registry (in-memory only)', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const result = await runtime.reconcile();
    expect(result.resetCount).toBe(0);
  });
});
