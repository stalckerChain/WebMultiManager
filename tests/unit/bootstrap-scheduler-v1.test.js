/**
 * WMM-20261009-03: bootstrap wiring tests for the v1 dispatch loop.
 *
 * Matrix (env guard + kill switch):
 *  - env set + enabled  → v1 starts, handle returned
 *  - no env             → v1 skipped (log-guard), legacy unaffected
 *  - ENABLED=0/false    → v1 disabled (log-guard)
 *  - skipScheduler      → neither scheduler starts
 *  - invalid userId     → v1 skipped with warn
 *  - shutdown           → v1 stop() called next to legacy
 *
 * The v1 factory is injected via deps.runtimeSchedulerV1Factory (project
 * convention: no vi.mock for CJS modules required dynamically).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';

const { runBootstrap, createShutdownHandler } = require('../../src/bootstrap');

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
    scheduler: { start: vi.fn(), stop: vi.fn() },
    // WMM-20261009-04: injected stub executor (no real DB in these tests).
    automationExecutor: { submitRun: vi.fn(), queries: {} },
    ...overrides,
  };
}

// WMM-20261010-01 slice 1: freeze gate assertions need executorModule
// injected so the legacy resetStaleTasks call is observable.
function freezeDeps(overrides = {}) {
  return baseDeps({
    skipExecutorReset: false,
    executorModule: { resetStaleTasks: vi.fn() },
    ...overrides,
  });
}

const VALID_UID = 'c'.repeat(32);

function setV1Env() {
  process.env.WEBMM_USER_ID = VALID_UID;
  process.env.API_TOKEN = 'f'.repeat(64);
  process.env.HOSTNAME = 'rt-test';
}
function clearV1Env() {
  delete process.env.WEBMM_USER_ID;
  delete process.env.API_TOKEN;
  delete process.env.HOSTNAME;
  delete process.env.WEBMM_CP_INTERNAL_URL;
  delete process.env.WEBMM_SCHEDULER_V1_ENABLED;
  delete process.env.WEBMM_LEGACY_AUTOMATION_ENABLED;
}

function makeFactoryHarness({ failStart = false } = {}) {
  const created = [];
  return {
    created,
    factory: (opts) => {
      created.push(opts);
      return {
        start: async () => {
          if (failStart) throw new Error('CP unreachable at start');
        },
        stop: vi.fn(),
        tick: async () => {},
        client: {},
      };
    },
  };
}

describe('bootstrap v1 scheduler wiring (WMM-20261009-03)', () => {
  beforeEach(() => { clearV1Env(); });
  afterEach(() => { clearV1Env(); });

  it('starts v1 with identity env and returns the handle', async () => {
    setV1Env();
    const h = makeFactoryHarness();
    const result = await runBootstrap(baseDeps({ skipServer: true, runtimeSchedulerV1Factory: h.factory }));
    expect(h.created).toHaveLength(1);
    expect(h.created[0]).toMatchObject({
      controlPlaneBaseUrl: 'http://webmm-control-plane:3101',
      runtimeToken: 'f'.repeat(64),
      userId: VALID_UID,
      runtimeId: 'rt-test',
    });
    // WMM-20261009-04: tick gets the executor, not a legacy launcher.
    expect(h.created[0].executor).toBeTruthy();
    expect(h.created[0].launchRun).toBeUndefined();
    expect(result.runtimeSchedulerV1).toBeTruthy();
    expect(result.runtimeSchedulerV1.stop).toBeTypeOf('function');
  });

  it('uses explicit WEBMM_CP_INTERNAL_URL and injected executor', async () => {
    setV1Env();
    process.env.WEBMM_CP_INTERNAL_URL = 'http://127.0.0.1:3199';
    const h = makeFactoryHarness();
    const result = await runBootstrap(baseDeps({ skipServer: true, runtimeSchedulerV1Factory: h.factory }));
    expect(h.created[0].controlPlaneBaseUrl).toBe('http://127.0.0.1:3199');
    expect(h.created[0].executor).toBeTruthy();
    expect(result.runtimeSchedulerV1).toBeTruthy();
  });

  it('does not start v1 without env (fail-closed)', async () => {
    const h = makeFactoryHarness();
    const result = await runBootstrap(baseDeps({ skipServer: true, runtimeSchedulerV1Factory: h.factory }));
    expect(h.created).toHaveLength(0);
    expect(result.runtimeSchedulerV1).toBeNull();
  });

  it('does not start v1 when WEBMM_SCHEDULER_V1_ENABLED=0/false', async () => {
    for (const flag of ['0', 'false', 'FALSE']) {
      setV1Env();
      process.env.WEBMM_SCHEDULER_V1_ENABLED = flag;
      const h = makeFactoryHarness();
      const result = await runBootstrap(baseDeps({ skipServer: true, runtimeSchedulerV1Factory: h.factory }));
      expect(h.created).toHaveLength(0);
      expect(result.runtimeSchedulerV1).toBeNull();
    }
  });

  it('skipScheduler gates both legacy and v1', async () => {
    setV1Env();
    const legacy = { start: vi.fn(), stop: vi.fn() };
    const h = makeFactoryHarness();
    const result = await runBootstrap(baseDeps({
      skipServer: true, skipScheduler: true, scheduler: legacy, runtimeSchedulerV1Factory: h.factory,
    }));
    expect(legacy.start).not.toHaveBeenCalled();
    expect(h.created).toHaveLength(0);
    expect(result.runtimeSchedulerV1).toBeNull();
  });

  it('invalid WEBMM_USER_ID skips v1 with warn, legacy unaffected', async () => {
    setV1Env();
    process.env.WEBMM_USER_ID = 'not-a-valid-uid';
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const h = makeFactoryHarness();
    const result = await runBootstrap(baseDeps({ skipServer: true, logger, runtimeSchedulerV1Factory: h.factory }));
    expect(h.created).toHaveLength(0);
    expect(result.runtimeSchedulerV1).toBeNull();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('v1 start failure is logged and leaves the handle null; bootstrap continues', async () => {
    setV1Env();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const h = makeFactoryHarness({ failStart: true });
    const result = await runBootstrap(baseDeps({ skipServer: true, logger, runtimeSchedulerV1Factory: h.factory }));
    expect(result.runtimeSchedulerV1).toBeNull();
    expect(logger.error).toHaveBeenCalled();
  });

  it('shutdown stops the v1 handle alongside legacy', async () => {
    setV1Env();
    const h = makeFactoryHarness();
    const result = await runBootstrap(baseDeps({ skipServer: true, runtimeSchedulerV1Factory: h.factory }));
    const legacyStop = vi.fn();
    const { shutdown } = createShutdownHandler({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      getScheduler: () => ({ stop: legacyStop }),
      getRuntimeSchedulerV1: () => result.runtimeSchedulerV1,
      getRuntime: () => ({ coordinatedShutdown: async () => ({ stopped: 0, details: [] }) }),
      getComposition: () => ({ service: null }),
      closeDatabase: vi.fn(),
      getServer: () => null,
      exitFn: vi.fn(),
      noExit: true,
    });
    await shutdown('SIGTERM');
    expect(legacyStop).toHaveBeenCalledTimes(1);
    expect(result.runtimeSchedulerV1.stop).toHaveBeenCalledTimes(1);
  });

  it('shutdown without a v1 handle is a no-op for v1', async () => {
    const legacyStop = vi.fn();
    const { shutdown } = createShutdownHandler({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      getScheduler: () => ({ stop: legacyStop }),
      getRuntimeSchedulerV1: () => null,
      getRuntime: () => ({ coordinatedShutdown: async () => ({ stopped: 0, details: [] }) }),
      getComposition: () => ({ service: null }),
      closeDatabase: vi.fn(),
      getServer: () => null,
      exitFn: vi.fn(),
      noExit: true,
    });
    await expect(shutdown('SIGTERM')).resolves.toBeTruthy();
    expect(legacyStop).toHaveBeenCalledTimes(1);
  });
});

// WMM-20261010-01 slice 1: legacy automation freeze gate.
describe('bootstrap legacy automation freeze (WMM-20261010-01)', () => {
  beforeEach(() => { clearV1Env(); });
  afterEach(() => { clearV1Env(); });

  it('default (flag unset): legacy scheduler.start() and resetStaleTasks are NOT called', async () => {
    const legacy = { start: vi.fn(), stop: vi.fn() };
    const deps = freezeDeps({ skipServer: true, scheduler: legacy });
    const result = await runBootstrap(deps);
    expect(legacy.start).not.toHaveBeenCalled();
    expect(result.schedulerStarted).toBe(false);
    expect(deps.executorModule.resetStaleTasks).not.toHaveBeenCalled();
    // skip is announced in logs
    expect(deps.logger.info).toHaveBeenCalledWith(
      expect.stringContaining('Legacy automation scheduler skipped'),
    );
  });

  it('opt-in (flag=1): legacy scheduler.start() and resetStaleTasks ARE called', async () => {
    process.env.WEBMM_LEGACY_AUTOMATION_ENABLED = '1';
    const legacy = { start: vi.fn(), stop: vi.fn() };
    const deps = freezeDeps({ skipServer: true, scheduler: legacy });
    const result = await runBootstrap(deps);
    expect(legacy.start).toHaveBeenCalledTimes(1);
    expect(result.schedulerStarted).toBe(true);
    expect(deps.executorModule.resetStaleTasks).toHaveBeenCalledTimes(1);
  });

  it('deps.legacyAutomationEnabled=true overrides env (test injection)', async () => {
    const legacy = { start: vi.fn(), stop: vi.fn() };
    const deps = freezeDeps({ skipServer: true, scheduler: legacy, legacyAutomationEnabled: true });
    await runBootstrap(deps);
    expect(legacy.start).toHaveBeenCalledTimes(1);
    expect(deps.executorModule.resetStaleTasks).toHaveBeenCalledTimes(1);
  });

  it('freeze does not touch the v1 dispatch loop (v1 still starts with env)', async () => {
    setV1Env();
    const h = makeFactoryHarness();
    const legacy = { start: vi.fn(), stop: vi.fn() };
    const result = await runBootstrap(baseDeps({
      skipServer: true, scheduler: legacy, runtimeSchedulerV1Factory: h.factory,
    }));
    expect(legacy.start).not.toHaveBeenCalled();
    expect(result.runtimeSchedulerV1).toBeTruthy();
  });

  it('skipScheduler still gates both legacy and v1 regardless of freeze flag', async () => {
    setV1Env();
    const legacy = { start: vi.fn(), stop: vi.fn() };
    const h = makeFactoryHarness();
    const result = await runBootstrap(baseDeps({
      skipServer: true, skipScheduler: true, scheduler: legacy, runtimeSchedulerV1Factory: h.factory,
    }));
    expect(legacy.start).not.toHaveBeenCalled();
    expect(h.created).toHaveLength(0);
    expect(result.runtimeSchedulerV1).toBeNull();
  });
});

describe('entry points compile as CommonJS (node --check exits 0)', () => {
  it('src/index.js and src/bootstrap.js parse', () => {
    execFileSync('node', ['--check', 'src/index.js'], { encoding: 'utf-8' });
    execFileSync('node', ['--check', 'src/bootstrap.js'], { encoding: 'utf-8' });
  });
});
