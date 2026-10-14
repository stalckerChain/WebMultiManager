/**
 * Behavioral bootstrap ordering tests against the real production
 * implementation (src/bootstrap.js), not a local pseudo-bootstrap copy.
 *
 * WMM-20261010-04 slice 2: the legacy scheduler is deleted. The ordering
 * test asserts reconcile -> v1 scheduler start -> listen sequencing via the
 * injected runtimeSchedulerV1Factory (the only scheduler that remains).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { runBootstrap } from '../../src/bootstrap';
import { execFileSync } from 'child_process';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function baseDeps(overrides = {}) {
  const noopLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return {
    logger: noopLogger,
    initDatabase: vi.fn(),
    getDatabase: () => ({ prepare: () => ({ all: () => [], run: vi.fn() }) }),
    createSystemConfigQueries: () => ({}),
    resolveToken: () => ({ token: 't' }),
    setToken: vi.fn(),
    notifyToken: vi.fn(),
    resetStaleProjection: vi.fn(),
    skipExecutorReset: true,
    skipBackup: true,
    skipLogCleanup: true,
    compositionFactory: () => ({ runtime: null, service: null }),
    skipServer: true,
    // WMM-20261010-04: injected stub executor (no real DB in ordering tests).
    automationExecutor: { submitRun: vi.fn(), queries: {} },
    ...overrides,
  };
}

describe('bootstrap ordering — production implementation', () => {
  beforeEach(() => {
    process.env.WEBMM_USER_ID = 'c'.repeat(32);
    process.env.API_TOKEN = 'f'.repeat(64);
    process.env.HOSTNAME = 'rt-test';
  });
  afterEach(() => {
    delete process.env.WEBMM_USER_ID;
    delete process.env.API_TOKEN;
    delete process.env.HOSTNAME;
  });

  it('scheduler start and server listen wait for deferred reconcile resolve', async () => {
    const events = [];
    const deferred = createDeferred();
    const runtime = { reconcile: vi.fn(() => { events.push('reconcile:start'); return deferred.promise; }) };
    const started = vi.fn(async () => { events.push('scheduler:start'); });

    const bootstrapPromise = runBootstrap(baseDeps({
      getRuntime: () => runtime,
      compositionFactory: () => ({ runtime, service: null }),
      skipScheduler: false,
      // WMM-20261010-04: the v1 scheduler factory is injected; its start is
      // observed as scheduler:start (slice 2 removed the legacy scheduler).
      runtimeSchedulerV1Factory: () => ({ start: started, stop: vi.fn(), tick: async () => {}, client: {} }),
      createServer: () => ({ id: 'srv' }),
      listenServer: async () => { events.push('server:listen'); },
    }));

    // WMM-20261014-07 review C: poll вместо фиксированных 30мс — под
    // нагрузкой bootstrap может стартовать reconcile дольше бюджета.
    // Семантика порядка сохраняется: reconcile:start зафиксирован, но
    // не разрешён — scheduler/server ещё не должны были пойти.
    await vi.waitFor(() => expect(events).toContain('reconcile:start'), { timeout: 5000, interval: 10 });
    // Reconcile still pending: scheduler/server must not have started.
    expect(started).not.toHaveBeenCalled();
    expect(events).toEqual(['reconcile:start']);

    events.push('reconcile:resolve');
    deferred.resolve({ resetCount: 0 });
    await bootstrapPromise;

    expect(events).toEqual(['reconcile:start', 'reconcile:resolve', 'scheduler:start', 'server:listen']);
  });

  it('reconcile reject follows failure policy: logs safe reason then starts scheduler/server', async () => {
    const events = [];
    const runtime = {
      reconcile: vi.fn(async () => { events.push('reconcile:start'); throw new Error('in-memory nope'); }),
    };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const started = vi.fn(async () => { events.push('scheduler:start'); });

    await runBootstrap(baseDeps({
      logger,
      getRuntime: () => runtime,
      compositionFactory: () => ({ runtime, service: null }),
      skipScheduler: false,
      runtimeSchedulerV1Factory: () => ({ start: started, stop: vi.fn(), tick: async () => {}, client: {} }),
      createServer: () => ({}),
      listenServer: async () => { events.push('server:listen'); },
    }));

    expect(logger.warn).toHaveBeenCalled();
    expect(events).toContain('scheduler:start');
    expect(events).toContain('server:listen');
  });

  it('entry point compiles as CommonJS (node --check exits 0)', () => {
    const out = execFileSync('node', ['--check', 'src/index.js'], { encoding: 'utf-8' });
    expect(typeof out).toBe('string');
    // runBootstrap is the extracted production implementation under test.
    expect(typeof runBootstrap).toBe('function');
  });
});
