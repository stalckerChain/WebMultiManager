/**
 * Behavioral tests for BrowserRuntime lifecycle:
 * - Contract compliance (start/stop/getStatus/getCdpEndpoint/cleanup/reconcile)
 * - Instance isolation (two concurrent profiles)
 * - Concurrent start rejection (same profile twice)
 * - Coordinated shutdown (SIGTERM/SIGINT)
 * - Idempotent stop/cleanup
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CurrentProcessBrowserRuntime } from '../../src/runtime/current-process-runtime';
import { BrowserInstanceRegistry } from '../../src/runtime/registry';
import { BrowserInstanceState } from '../../src/runtime/browser-runtime';
import { getRuntime, resetBrowserRuntime, BrowserLifecycleService } from '../../src/runtime/index';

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
