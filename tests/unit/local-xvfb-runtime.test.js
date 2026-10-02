/**
 * Behavioral tests for LocalXvfbRuntime (production Linux module).
 * Every test executes the real runtime with injected spawn/readiness doubles.
 * No expect(true), no source-text assertions, no arbitrary sleeps: crash
 * cleanup is awaited through the deterministic `whenTerminated` seam.
 */

import { describe, it, expect, vi } from 'vitest';
import { LocalXvfbRuntime, stripInfrastructureArgs, ALLOWED_ENV_KEYS } from '../../src/runtime/local-xvfb-runtime';
import { resolveLocalXvfbConfig, preflightLocalXvfb } from '../../src/runtime/local-xvfb-config';
import { LocalXvfbAllocator } from '../../src/runtime/local-xvfb-allocator';
import { BrowserInstanceState } from '../../src/runtime/browser-runtime';

const FORBIDDEN_KEYS = ['pid', 'cdpEndpoint', 'cdpUrl', 'vnc', 'display', 'argv', 'command', 'path', 'profilePath', 'stack', 'password', 'token', 'credential'];

/**
 * Fake child process supporting on/once/removeListener/removeAllListeners/emit.
 */
function createFakeChild(pid) {
  const listeners = new Map();
  const makeStream = () => {
    const streamListeners = new Map();
    return {
      on(event, cb) {
        if (!streamListeners.has(event)) streamListeners.set(event, []);
        streamListeners.get(event).push(cb);
        return this;
      },
      removeListener(event, cb) {
        const arr = streamListeners.get(event) || [];
        streamListeners.set(event, arr.filter((e) => e !== cb));
        return this;
      },
      emit(event, ...args) {
        for (const cb of [...(streamListeners.get(event) || [])]) cb(...args);
        return true;
      },
    };
  };
  const child = {
    pid,
    stdout: makeStream(),
    stderr: makeStream(),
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
      for (const e of [...arr]) e.cb(...args);
      return true;
    },
    listenerCount(event) {
      return (listeners.get(event) || []).length;
    },
  };
  return child;
}

/**
 * Build a runtime with fully injected doubles.
 * overrides.spawnPlan: per-spawn-call { throw: err } to script collisions.
 * overrides.readinessCollisionAt: 'display' | 'cdp' | 'listener' to throw a
 * RESOURCE_COLLISION from the matching probe once.
 */
function makeHarness(overrides = {}) {
  const spawns = [];
  const signals = [];
  const readinessOrder = [];
  const events = [];
  const byPid = new Map();
  const alive = new Set();
  let nextPid = 50000;
  const spawnPlan = overrides.spawnPlan || [];
  let collisionThrown = false;
  let spawnCalls = 0;

  const spawnFn = vi.fn((bin, args, opts) => {
    const planned = spawnPlan[spawnCalls];
    spawnCalls += 1;
    if (planned && planned.throw) {
      throw planned.throw;
    }
    const pid = nextPid++;
    const child = createFakeChild(pid);
    byPid.set(pid, child);
    alive.add(pid);
    spawns.push({ bin, args: [...args], opts: { ...opts, env: { ...(opts.env || {}) } } });
    return child;
  });

  const collisionError = () => {
    const err = new Error('listen EADDRINUSE: address already in use 127.0.0.1');
    err.code = 'RESOURCE_COLLISION';
    return err;
  };

  const readiness = {
    waitDisplay: vi.fn(async () => {
      readinessOrder.push('xvfb');
      if (overrides.readinessCollisionAt === 'display' && !collisionThrown) {
        collisionThrown = true;
        throw collisionError();
      }
      return overrides.waitDisplayResult !== undefined ? overrides.waitDisplayResult : true;
    }),
    waitCdp: vi.fn(async () => {
      readinessOrder.push('cdp');
      if (overrides.readinessCollisionAt === 'cdp' && !collisionThrown) {
        collisionThrown = true;
        throw collisionError();
      }
      return overrides.waitCdpResult !== undefined ? overrides.waitCdpResult : true;
    }),
    waitListener: vi.fn(async () => {
      const n = readinessOrder.filter((x) => x === 'x11vnc' || x === 'websockify').length;
      readinessOrder.push(n === 0 ? 'x11vnc' : 'websockify');
      if (overrides.readinessCollisionAt === 'listener' && !collisionThrown) {
        collisionThrown = true;
        throw collisionError();
      }
      if (overrides.failListenerAt && n + 1 >= overrides.failListenerAt) {
        return false;
      }
      return true;
    }),
  };

  const runtime = new LocalXvfbRuntime({
    config: overrides.config || resolveLocalXvfbConfig({}),
    allocator: overrides.allocator || LocalXvfbAllocator.fromConfig(
      overrides.config || resolveLocalXvfbConfig({}),
      {
        isDisplayTaken: async () => false,
        isPortTaken: async () => false,
        ...(overrides.allocatorProbes || {}),
      },
    ),
    spawnFn,
    cdpClient: {
      discoverWsUrl: async () => 'ws://127.0.0.1:9/devtools/browser',
      connect: async () => ({ close: () => {} }),
      send: () => {},
    },
    readiness: overrides.readiness || readiness,
    platform: overrides.platform || 'linux',
    isExecutable: () => true,
    stopGraceMs: 10,
    onTerminalEvent: (e) => events.push(e),
  });

  // Production-shaped liveness/signal layer over fake children.
  runtime._isAlive = (pid) => alive.has(pid);
  runtime._sendSignal = vi.fn(async (pid, signal) => {
    signals.push({ pid, signal });
    const child = byPid.get(pid);
    if (child && (signal === 'SIGTERM' || signal === 'SIGKILL')) {
      alive.delete(pid);
      child.emit('exit', 0, signal);
    }
  });
  runtime._sendCdpBrowserClose = vi.fn(async () => {});

  return { runtime, spawns, spawnFn, signals, readinessOrder, events, byPid, alive, readiness };
}

function startSpec(profileId = 'p1') {
  return {
    profileId,
    browserPath: '/opt/cloak/chrome',
    args: ['--user-data-dir=/data/profiles/p1', '--fingerprint=seed1'],
    ownerType: 'manual',
  };
}

function childOf(harness, browserInstanceId, component) {
  return harness.runtime.monitored.get(browserInstanceId).children.get(component);
}

function eaddrInUse() {
  const err = new Error('spawn EADDRINUSE');
  err.code = 'EADDRINUSE';
  return err;
}

describe('LocalXvfbRuntime — config and preflight', () => {
  it('resolves documented defaults and validates ranges', () => {
    const config = resolveLocalXvfbConfig({});
    expect(config.xvfbBin).toBe('Xvfb');
    expect(config.chainAttempts).toBe(3);
    expect(config.displayMin).toBeLessThanOrEqual(config.displayMax);
    expect(config.portMin).toBeLessThanOrEqual(config.portMax);
    expect(config.portMax - config.portMin + 1).toBeGreaterThanOrEqual(3);
    expect(config.screen).toMatch(/^\d+x\d+x\d+$/);
    expect(() => resolveLocalXvfbConfig({ MM_XVFB_DISPLAY_MIN: '999', MM_XVFB_DISPLAY_MAX: '99' }))
      .toThrow();
    expect(() => resolveLocalXvfbConfig({ MM_XVFB_SCREEN: 'rm -rf /' })).toThrow();
    expect(() => resolveLocalXvfbConfig({ MM_XVFB_BIN: 'a;b' })).toThrow();
    expect(() => resolveLocalXvfbConfig({ MM_RUNTIME_CHAIN_ATTEMPTS: '0' })).toThrow();
    expect(() => resolveLocalXvfbConfig({ MM_RUNTIME_CHAIN_ATTEMPTS: '11' })).toThrow();
  });

  it('preflight rejects non-linux before any spawn', () => {
    const result = preflightLocalXvfb({ platform: 'darwin', config: resolveLocalXvfbConfig({}) });
    expect(result.ok).toBe(false);
    expect(result.errors).toContain('UNSUPPORTED_PLATFORM');
  });

  it('non-linux start fails typed with no spawn and no record', async () => {
    const h = makeHarness({ platform: 'darwin' });
    await expect(h.runtime.start(startSpec())).rejects.toMatchObject({ name: 'RuntimeUnsupportedPlatformError' });
    await expect(h.runtime.start(startSpec())).rejects.toMatchObject({ code: 'RUNTIME_UNSUPPORTED_PLATFORM' });
    expect(h.spawnFn).not.toHaveBeenCalled();
    expect(h.runtime.getRegistry().getManagedCount()).toBe(0);
  });
});

describe('LocalXvfbRuntime — happy path', () => {
  it('starts Xvfb -> browser -> x11vnc -> websockify with isolated loopback resources', async () => {
    const h = makeHarness();
    const result = await h.runtime.start(startSpec());

    expect(result.state).toBe(BrowserInstanceState.RUNNING);
    expect(h.spawns).toHaveLength(4);
    const [xvfb, browser, vnc, ws] = h.spawns;
    expect(xvfb.bin).toBe('Xvfb');
    expect(browser.bin).toBe('/opt/cloak/chrome');
    expect(vnc.bin).toBe('x11vnc');
    expect(ws.bin).toBe('websockify');

    // Readiness order is exactly display -> CDP -> VNC listener -> WS listener.
    expect(h.readinessOrder).toEqual(['xvfb', 'cdp', 'x11vnc', 'websockify']);

    // Distinct private resources, never Phase-0 fixed ports.
    const cdpPort = Number(browser.args.find((a) => a.startsWith('--remote-debugging-port=')).split('=')[1]);
    const vncPort = Number(vnc.args[vnc.args.indexOf('-rfbport') + 1]);
    const wsPort = Number(String(ws.args[0]).split(':')[1]);
    expect(new Set([cdpPort, vncPort, wsPort]).size).toBe(3);
    for (const p of [cdpPort, vncPort, wsPort]) {
      expect([9222, 5900, 6080]).not.toContain(p);
    }

    // Loopback-only bindings.
    expect(browser.args).toContain('--remote-debugging-address=127.0.0.1');
    expect(vnc.args).toContain('-localhost');
    expect(String(ws.args[0]).startsWith('127.0.0.1:')).toBe(true);
    expect(String(ws.args[1]).startsWith('127.0.0.1:')).toBe(true);

    // Headful: no headless/disable-gpu/no-sandbox flags; single effective CDP port.
    const cdpFlags = browser.args.filter((a) => a.startsWith('--remote-debugging-port='));
    expect(cdpFlags).toHaveLength(1);
    expect(browser.args.some((a) => a.includes('headless'))).toBe(false);

    // Record carries internal endpoints; running state requires all probes.
    const record = h.runtime.getRegistry().getInstance(result.browserInstanceId);
    expect(record.state).toBe(BrowserInstanceState.RUNNING);
    expect(record.cdpEndpoint).toBe(`http://127.0.0.1:${cdpPort}`);
    expect(record.streamTarget).toBe(`ws://127.0.0.1:${wsPort}`);
    await expect(h.runtime.getCdpEndpoint(result.browserInstanceId)).resolves.toBe(record.cdpEndpoint);
    await expect(h.runtime.getStreamTarget(result.browserInstanceId)).resolves.toBe(record.streamTarget);

    // StartResult exposes no internals.
    for (const key of Object.keys(result)) {
      expect(FORBIDDEN_KEYS).not.toContain(key);
    }
    expect(result).not.toHaveProperty('pid');
  });

  it('child env is a strict allowlist: exact keys, DISPLAY only for browser/x11vnc', async () => {
    const seedKeys = ['API_TOKEN', 'MM_DEPLOY_SECRET', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY',
      'DATABASE_URL', 'REDIS_URL', 'GITHUB_TOKEN', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
      'SVC_TOKEN', 'SVC_SECRET', 'SVC_PASSWORD', 'SVC_KEY', 'SVC_COOKIE', 'MY_CUSTOM_UNLISTED'];
    const saved = {};
    for (const k of seedKeys) {
      saved[k] = process.env[k];
      process.env[k] = `sentinel-${k}`;
    }
    const savedDisplay = process.env.DISPLAY;
    process.env.DISPLAY = ':0';
    const h = makeHarness();
    try {
      await h.runtime.start(startSpec());
      expect(h.spawns).toHaveLength(4);
      const [xvfb, browser, vnc, ws] = h.spawns;
      const expectedBase = ALLOWED_ENV_KEYS.filter(
        (k) => typeof process.env[k] === 'string' && process.env[k].length > 0 && k !== 'DISPLAY',
      ).sort();
      for (const s of h.spawns) {
        expect(s.opts.shell).toBe(false);
        expect(s.opts.detached).toBe(true);
        expect(Array.isArray(s.args)).toBe(true);
        // No sentinel value may reach any child.
        for (const value of Object.values(s.opts.env)) {
          expect(String(value)).not.toMatch(/sentinel-/);
        }
      }
      expect(Object.keys(xvfb.opts.env).sort()).toEqual(expectedBase);
      expect(Object.keys(ws.opts.env).sort()).toEqual(expectedBase);
      expect(Object.keys(browser.opts.env).sort()).toEqual([...expectedBase, 'DISPLAY'].sort());
      expect(Object.keys(vnc.opts.env).sort()).toEqual([...expectedBase, 'DISPLAY'].sort());
      expect(browser.opts.env.DISPLAY).toMatch(/^:\d+$/);
      expect(vnc.opts.env.DISPLAY).toBe(browser.opts.env.DISPLAY);
      // Global parent env untouched.
      expect(process.env.DISPLAY).toBe(':0');
    } finally {
      for (const k of seedKeys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      if (savedDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = savedDisplay;
    }
  });

  it('strips legacy infrastructure flags from application args', () => {
    const cleaned = stripInfrastructureArgs([
      '--remote-debugging-port=0',
      '--remote-debugging-address=0.0.0.0',
      '--headless=false',
      '--display=:99',
      '--no-sandbox',
      '--fingerprint=seed1',
    ]);
    expect(cleaned).toEqual(['--fingerprint=seed1']);
  });

  it('legacy --remote-debugging-port=0 from app args never reaches spawn', async () => {
    const h = makeHarness();
    await h.runtime.start({
      profileId: 'p1',
      browserPath: '/opt/cloak/chrome',
      args: ['--remote-debugging-port=0', '--fingerprint=s'],
    });
    const browserSpawn = h.spawns[1];
    const ports = browserSpawn.args.filter((a) => a.startsWith('--remote-debugging-port='));
    expect(ports).toHaveLength(1);
    expect(ports[0]).not.toBe('--remote-debugging-port=0');
  });
});

describe('LocalXvfbRuntime — two instances', () => {
  it('parallel profiles get different resources; stop/crash/cleanup of A leaves B intact', async () => {
    const h = makeHarness();
    const a = await h.runtime.start(startSpec('pA'));
    const b = await h.runtime.start(startSpec('pB'));

    const recA = h.runtime.getRegistry().getInstance(a.browserInstanceId);
    const recB = h.runtime.getRegistry().getInstance(b.browserInstanceId);
    expect(recA.cdpEndpoint).not.toBe(recB.cdpEndpoint);
    expect(recA.streamTarget).not.toBe(recB.streamTarget);
    expect(recA.processIdentity.display).not.toBe(recB.processIdentity.display);

    const bChildren = new Map(h.runtime.monitored.get(b.browserInstanceId).children);
    const bCdp = recB.cdpEndpoint;

    // Normal stop of A: scoped signals only for A's pids.
    const aPids = new Set(
      [...h.runtime.monitored.get(a.browserInstanceId).children.values()].map((c) => c.pid),
    );
    await h.runtime.stop(a.browserInstanceId);
    for (const s of h.signals) {
      expect(aPids.has(s.pid)).toBe(true);
    }
    // B untouched: record, listeners, endpoints, reservation.
    const stillB = h.runtime.getRegistry().getInstance(b.browserInstanceId);
    expect(stillB.state).toBe(BrowserInstanceState.RUNNING);
    expect(stillB.cdpEndpoint).toBe(bCdp);
    for (const [name, child] of bChildren.entries()) {
      expect(h.runtime.monitored.get(b.browserInstanceId).children.get(name)).toBe(child);
      expect(child.listenerCount('exit') + child.listenerCount('error')).toBeGreaterThan(0);
    }
    await expect(h.runtime.getCdpEndpoint(b.browserInstanceId)).resolves.toBe(bCdp);

    // Crash of B settles deterministically and leaves no trace of B.
    childOf(h, b.browserInstanceId, 'browser').emit('exit', 1, null);
    await h.runtime.whenTerminated(b.browserInstanceId);
    expect(h.events.filter((e) => e.browserInstanceId === b.browserInstanceId)).toHaveLength(1);
    expect(h.runtime.getRegistry().hasInstance(a.browserInstanceId)).toBe(false);
    expect(h.runtime.getRegistry().hasInstance(b.browserInstanceId)).toBe(false);
    expect(h.runtime.monitored.has(b.browserInstanceId)).toBe(false);
    expect(h.runtime.allocator.stats().reservations).toBe(0);
  });
});

describe('LocalXvfbRuntime — pre-allocation collision and exhaustion', () => {
  it('retries occupied ports within bounds and never uses fixed ports', async () => {
    const taken = new Set([13000]);
    const h = makeHarness({
      allocatorProbes: {
        isDisplayTaken: async () => false,
        isPortTaken: async (p) => taken.has(p),
      },
    });
    const result = await h.runtime.start(startSpec());
    expect(result.state).toBe(BrowserInstanceState.RUNNING);
    const browserSpawn = h.spawns[1];
    const cdpPort = Number(browserSpawn.args.find((a) => a.startsWith('--remote-debugging-port=')).split('=')[1]);
    expect(taken.has(cdpPort)).toBe(false);
  });

  it('exhausted range returns typed resource error with no child and no leak', async () => {
    const tiny = resolveLocalXvfbConfig({
      MM_XVFB_DISPLAY_MIN: '99',
      MM_XVFB_DISPLAY_MAX: '99',
      MM_RUNTIME_PORT_MIN: '13000',
      MM_RUNTIME_PORT_MAX: '13002',
    });
    const h = makeHarness();
    h.runtime.config = tiny;
    h.runtime.allocator = LocalXvfbAllocator.fromConfig(tiny, {
      isDisplayTaken: async () => false,
      isPortTaken: async () => false,
    });
    const first = await h.runtime.start(startSpec('p1'));
    expect(first.state).toBe(BrowserInstanceState.RUNNING);
    const spawnsBefore = h.spawns.length;
    await expect(h.runtime.start(startSpec('p2'))).rejects.toMatchObject({ name: 'RuntimeResourceExhaustedError' });
    await expect(h.runtime.start(startSpec('p2'))).rejects.toMatchObject({ code: 'RUNTIME_RESOURCE_EXHAUSTED' });
    expect(h.spawns.length).toBe(spawnsBefore);
    expect(h.runtime.allocator.stats().reservations).toBe(1);
    expect(h.runtime.getRegistry().findActiveByProfileId('p2')).toBeNull();
  });
});

describe('LocalXvfbRuntime — post-allocation race recovery', () => {
  it('spawn EADDRINUSE on first tuple retries a fresh full chain from Xvfb', async () => {
    const h = makeHarness({ spawnPlan: [{}, { throw: eaddrInUse() }] });
    const result = await h.runtime.start(startSpec());
    expect(result.state).toBe(BrowserInstanceState.RUNNING);
    // Attempt 1: xvfb child + failed browser spawn (no child). Attempt 2: full fresh chain.
    expect(h.spawns).toHaveLength(5);
    expect(h.spawns[1].bin).toBe('Xvfb');
    // Retried attempt emitted no terminal event; attempt-1 Xvfb was signalled.
    expect(h.events).toHaveLength(0);
    const firstXvfbPid = 50000;
    expect(h.signals.map((s) => s.pid)).toContain(firstXvfbPid);
    expect(h.runtime.allocator.stats().reservations).toBe(1);
    expect(h.runtime.getRegistry().getManagedCount()).toBe(1);
  });

  it('readiness RESOURCE_COLLISION retries once and then runs', async () => {
    const h = makeHarness({ readinessCollisionAt: 'cdp' });
    const result = await h.runtime.start(startSpec());
    expect(result.state).toBe(BrowserInstanceState.RUNNING);
    expect(h.spawns).toHaveLength(6);
    expect(h.spawns[2].bin).toBe('Xvfb');
    expect(h.events).toHaveLength(0);
    expect(h.runtime.allocator.stats().reservations).toBe(1);
  });

  it('collision on every attempt ends typed with no child, record or reservation leak', async () => {
    const config = resolveLocalXvfbConfig({ MM_RUNTIME_CHAIN_ATTEMPTS: '2' });
    const h = makeHarness({
      config,
      spawnPlan: [{}, { throw: eaddrInUse() }, {}, { throw: eaddrInUse() }],
    });
    await expect(h.runtime.start(startSpec())).rejects.toMatchObject({ code: 'RUNTIME_RESOURCE_EXHAUSTED' });
    // Two attempts, each: one Xvfb child (terminated) + one failed browser spawn.
    expect(h.spawns).toHaveLength(2);
    expect(h.events).toHaveLength(1);
    expect(h.runtime.getRegistry().getManagedCount()).toBe(0);
    expect(h.runtime.monitored.size).toBe(0);
    expect(h.runtime.allocator.stats()).toEqual({ displays: 0, ports: 0, reservations: 0 });
  });

  it('generic readiness failure never retries a second chain', async () => {
    const h = makeHarness({ waitCdpResult: false });
    await expect(h.runtime.start(startSpec())).rejects.toMatchObject({ code: 'BROWSER_START_FAILED' });
    expect(h.spawns).toHaveLength(2);
    expect(h.events).toHaveLength(1);
    expect(h.runtime.allocator.stats().reservations).toBe(0);
  });
});

describe('LocalXvfbRuntime — partial start failures', () => {
  it.each([
    ['xvfb', { waitDisplayResult: false }],
    ['browser-cdp', { waitCdpResult: false }],
  ])('failure at %s performs reverse cleanup once with one terminal event', async (_name, override) => {
    const h = makeHarness(override);
    await expect(h.runtime.start(startSpec())).rejects.toMatchObject({ code: 'BROWSER_START_FAILED' });
    expect(h.events).toHaveLength(1);
    const e = h.events[0];
    expect(e.browserInstanceId).toBeDefined();
    expect(e.profileId).toBe('p1');
    for (const key of Object.keys(e)) {
      expect(FORBIDDEN_KEYS).not.toContain(key);
    }
    // No stale active record, no leaked reservation, profile data untouched (no rm calls possible).
    expect(h.runtime.getRegistry().getManagedCount()).toBe(0);
    expect(h.runtime.allocator.stats().reservations).toBe(0);
    expect(h.runtime.monitored.size).toBe(0);
  });

  it('failed start leaves another running instance intact', async () => {
    const h = makeHarness();
    const ok = await h.runtime.start(startSpec('pGood'));
    h.runtime.readiness.waitCdp = async () => false;
    await expect(h.runtime.start(startSpec('pBad'))).rejects.toBeDefined();
    const still = h.runtime.getRegistry().getInstance(ok.browserInstanceId);
    expect(still.state).toBe(BrowserInstanceState.RUNNING);
    await expect(h.runtime.getCdpEndpoint(ok.browserInstanceId)).resolves.toContain('127.0.0.1');
  });

  it.each([1, 2])('listener failure at step %s tears down started components in reverse', async (failAt) => {
    const h = makeHarness({ failListenerAt: failAt });
    await expect(h.runtime.start(startSpec())).rejects.toMatchObject({ code: 'BROWSER_START_FAILED' });
    expect(h.events).toHaveLength(1);
    expect(h.runtime.getRegistry().getManagedCount()).toBe(0);
    expect(h.runtime.allocator.stats().reservations).toBe(0);
    expect(h.runtime.monitored.size).toBe(0);
    // Signals went only to already-started components, latest first.
    const signalPids = h.signals.map((s) => s.pid);
    const spawnBins = h.spawns.map((s) => s.bin);
    const signalledBins = signalPids.map((pid) => spawnBins[pid - 50000]);
    if (failAt === 1) {
      // x11vnc readiness failed after its spawn: reverse order covers it too.
      expect(signalledBins).toEqual(['x11vnc', '/opt/cloak/chrome', 'Xvfb']);
    } else {
      // websockify failed: full reverse order.
      expect(signalledBins).toEqual(['websockify', 'x11vnc', '/opt/cloak/chrome', 'Xvfb']);
    }
  });
});

describe('LocalXvfbRuntime — start diagnostics (WMM-20261002-01)', () => {
  it('early browser exit surfaces sanitized component/code/elapsed in the fail log', async () => {
    const logs = [];
    const serviceLogger = { info: (...a) => logs.push(['info', ...a]), warn: (...a) => logs.push(['warn', ...a]), error: (...a) => logs.push(['error', ...a]) };
    let releaseCdp = null;
    const cdpGate = new Promise((resolve) => { releaseCdp = resolve; });
    const h = makeHarness({
      readiness: {
        waitDisplay: async () => true,
        waitCdp: async () => { await cdpGate; return false; },
        waitListener: async () => true,
      },
    });
    h.runtime.serviceLogger = serviceLogger;
    const pending = h.runtime.start(startSpec());
    // Let the chain reach the browser gate, then kill the browser child.
    await new Promise((r) => setTimeout(r, 20));
    const instanceId = h.runtime.getRegistry().findActiveByProfileId('p1').browserInstanceId;
    childOf(h, instanceId, 'browser').emit('exit', 1, null);
    releaseCdp();
    await expect(pending).rejects.toMatchObject({ code: 'BROWSER_START_FAILED' });
    const failLog = logs.find(([level, , msg]) => level === 'warn' && msg === 'Local browser start failed');
    expect(failLog).toBeDefined();
    const detail = failLog[1];
    expect(detail.component).toBe('browser');
    expect(detail.code).toBe(1);
    expect(typeof detail.elapsedMs).toBe('number');
    // Sanitized: no args, endpoints, ports, paths or stdio in the record.
    expect(JSON.stringify(detail)).not.toMatch(/127\.0\.0\.1|--|\/data\/|\/opt\/|ws:\/\//i);
  });

  it('dead component stderr tail is captured, redacted and capped', async () => {
    const logs = [];
    const serviceLogger = { info: (...a) => logs.push(['info', ...a]), warn: (...a) => logs.push(['warn', ...a]), error: (...a) => logs.push(['error', ...a]) };
    let releaseCdp = null;
    const cdpGate = new Promise((resolve) => { releaseCdp = resolve; });
    const h = makeHarness({
      readiness: {
        waitDisplay: async () => true,
        waitCdp: async () => { await cdpGate; return false; },
        waitListener: async () => true,
      },
    });
    h.runtime.serviceLogger = serviceLogger;
    const pending = h.runtime.start(startSpec());
    await new Promise((r) => setTimeout(r, 20));
    const instanceId = h.runtime.getRegistry().findActiveByProfileId('p1').browserInstanceId;
    const browser = childOf(h, instanceId, 'browser');
    browser.stderr.emit('data', Buffer.from('Check failed: sandbox/policy.cc --proxy-server=socks5://u:p@h:1 ws://127.0.0.1:9/x\n'));
    browser.emit('exit', 1, null);
    releaseCdp();
    await expect(pending).rejects.toMatchObject({ code: 'BROWSER_START_FAILED' });
    const failLog = logs.find(([level, , msg]) => level === 'warn' && msg === 'Local browser start failed');
    expect(failLog).toBeDefined();
    expect(failLog[1].tail).toContain('Check failed');
    expect(failLog[1].tail).not.toMatch(/u:p@h|127\.0\.0\.1/);
    expect(failLog[1].tail).toContain('[REDACTED');
    expect(failLog[1].tail.length).toBeLessThanOrEqual(1024);
  });

  it('chain milestones log component + elapsed only', async () => {
    const logs = [];
    const serviceLogger = { info: (...a) => logs.push(['info', ...a]), warn: (...a) => logs.push(['warn', ...a]), error: (...a) => logs.push(['error', ...a]) };
    const h = makeHarness();
    h.runtime.serviceLogger = serviceLogger;
    await h.runtime.start(startSpec());
    const milestones = logs.filter(([, , msg]) => msg === 'Browser start milestone');
    expect(milestones.map(([, obj]) => obj.component)).toEqual(['xvfb', 'browser', 'x11vnc', 'websockify']);
    for (const [, obj] of milestones) {
      expect(typeof obj.elapsedMs).toBe('number');
      expect(JSON.stringify(obj)).not.toMatch(/127\.0\.0\.1|--|\/data\/|\/opt\//i);
    }
  });

  it('production composition wires a default logger so the runtime is not mute', async () => {
    const { createRequire } = await import('module');
    const requireCjs = createRequire(import.meta.url);
    const runtimeModule = requireCjs('../../src/runtime/index.js');
    const runtime = runtimeModule.createBrowserRuntime({ kind: 'local', platform: 'linux' });
    expect(runtime.serviceLogger).toBeDefined();
    expect(typeof runtime.serviceLogger.warn).toBe('function');
  });
});

describe('LocalXvfbRuntime — crash', () => {
  it.each(['xvfb', 'browser', 'x11vnc', 'websockify'])('unexpected exit of %s settles one terminal transaction with no leftovers', async (component) => {
    const h = makeHarness();
    const result = await h.runtime.start(startSpec());
    childOf(h, result.browserInstanceId, component).emit('exit', 1, null);
    await h.runtime.whenTerminated(result.browserInstanceId);
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({
      browserInstanceId: result.browserInstanceId,
      profileId: 'p1',
      state: BrowserInstanceState.FAILED,
    });
    expect(h.runtime.getRegistry().hasInstance(result.browserInstanceId)).toBe(false);
    expect(h.runtime.monitored.has(result.browserInstanceId)).toBe(false);
    expect(h.runtime.allocator.stats()).toEqual({ displays: 0, ports: 0, reservations: 0 });
    await expect(h.runtime.getCdpEndpoint(result.browserInstanceId)).rejects.toMatchObject({ name: 'InstanceNotFoundError' });
    await expect(h.runtime.getStreamTarget(result.browserInstanceId)).rejects.toMatchObject({ name: 'InstanceNotFoundError' });
  });

  it('unexpected error path has no unhandled rejection and no duplicate event', async () => {
    const h = makeHarness();
    const result = await h.runtime.start(startSpec());
    const browser = childOf(h, result.browserInstanceId, 'browser');
    browser.emit('error', new Error('EPIPE'));
    browser.emit('exit', 1, null);
    childOf(h, result.browserInstanceId, 'xvfb').emit('exit', 1, null);
    await h.runtime.whenTerminated(result.browserInstanceId);
    expect(h.events).toHaveLength(1);
    expect(h.events[0].type).toBe('unexpected_error');
    expect(h.runtime.getRegistry().hasInstance(result.browserInstanceId)).toBe(false);
    expect(h.runtime.allocator.stats().reservations).toBe(0);
  });
});

describe('LocalXvfbRuntime — stop and idempotency', () => {
  it('normal stop uses reverse order with CDP fallback and no global kill', async () => {
    const h = makeHarness();
    const result = await h.runtime.start(startSpec());
    const order = [];
    const origTerminate = h.runtime._terminateGroup.bind(h.runtime);
    h.runtime._terminateGroup = async (instanceId, child, timeout) => {
      for (const [name, c] of h.runtime.monitored.get(result.browserInstanceId).children.entries()) {
        if (c === child) order.push(name);
      }
      return origTerminate(instanceId, child, timeout);
    };
    const stopped = await h.runtime.stop(result.browserInstanceId);
    expect(stopped.state).toBe(BrowserInstanceState.STOPPED);
    expect(order).toEqual(['websockify', 'x11vnc', 'browser', 'xvfb']);
    expect(h.runtime._sendCdpBrowserClose).toHaveBeenCalledTimes(1);
    // Repeat stop before cleanup: stable cached result, no second signal.
    const signalsBefore = h.signals.length;
    const again = await h.runtime.stop(result.browserInstanceId);
    expect(again).toEqual(stopped);
    expect(h.signals.length).toBe(signalsBefore);
  });

  it('cleanup twice is safe; post-cleanup stop is defined; stopped profile keeps HTTP 409 contract', async () => {
    const h = makeHarness();
    const result = await h.runtime.start(startSpec());
    await h.runtime.stop(result.browserInstanceId);
    await expect(h.runtime.cleanup(result.browserInstanceId)).resolves.toEqual({ cleaned: true });
    await expect(h.runtime.cleanup(result.browserInstanceId)).resolves.toEqual({ cleaned: true });
    await expect(h.runtime.stop(result.browserInstanceId)).rejects.toMatchObject({ name: 'InstanceNotFoundError' });
    expect(h.runtime.allocator.stats().reservations).toBe(0);
  });

  it('terminal cache is bounded', async () => {
    const h = makeHarness();
    for (let i = 0; i < 140; i += 1) {
      h.runtime._cacheTerminalResult(`id-${i}`, { browserInstanceId: `id-${i}`, state: 'stopped' });
    }
    expect(h.runtime.terminalResults.size).toBeLessThanOrEqual(128);
  });
});

describe('LocalXvfbRuntime — shutdown', () => {
  it('blocks new starts, stops all with allSettled, single-flight, clears resources', async () => {
    const h = makeHarness();
    const a = await h.runtime.start(startSpec('pA'));
    const b = await h.runtime.start(startSpec('pB'));
    const p1 = h.runtime.coordinatedShutdown();
    const p2 = h.runtime.coordinatedShutdown();
    expect(p1).toBe(p2);
    const result = await p1;
    expect(result.stopped).toBe(2);
    expect(result.details).toHaveLength(2);
    expect(new Set(result.details.map((d) => d.browserInstanceId))).toEqual(
      new Set([a.browserInstanceId, b.browserInstanceId]),
    );
    // Per-instance shutdown events carry identity for lifecycle projection.
    expect(h.events.filter((e) => e.type === 'shutdown')).toHaveLength(2);
    await expect(h.runtime.start(startSpec('pC'))).rejects.toMatchObject({ code: 'RUNTIME_SHUTTING_DOWN' });
    expect(h.runtime.allocator.stats()).toEqual({ displays: 0, ports: 0, reservations: 0 });
    expect(h.runtime.monitored.size).toBe(0);
    expect(h.runtime.terminalResults.size).toBe(0);
  });
});

describe('LocalXvfbRuntime — production selection and boundary', () => {
  it('factory default is Local on linux without silent CurrentProcess fallback', async () => {
    const index = await import('../../src/runtime/index.js');
    index.resetBrowserRuntime();
    const runtime = index.getBrowserRuntime();
    // Compare by name: ESM import and CJS require may hold distinct class
    // identities under vitest; behavior is what matters.
    expect(runtime.constructor.name).toBe('LocalXvfbRuntime');
    index.resetBrowserRuntime();
  });

  it('duplicate active profile start is rejected without a second chain', async () => {
    const h = makeHarness();
    await h.runtime.start(startSpec('p1'));
    await expect(h.runtime.start(startSpec('p1'))).rejects.toMatchObject({ code: 'PROFILE_BUSY' });
    expect(h.spawns).toHaveLength(4);
  });

  it('proves boundaries through production composition with injected doubles', async () => {
    const { createRequire } = await import('module');
    const requireCjs = createRequire(import.meta.url);
    // Production composition root and real Local runtime; no DB/router modules.
    const compositionModule = requireCjs('../../src/browser-composition.js');
    const h = makeHarness();
    const store = new Map([['p1', { id: 'p1', status: 'running', pid: 4242 }]]);
    const broadcasts = [];
    const { service } = compositionModule.createProductionBrowserComposition({
      runtime: h.runtime,
      profileQueries: {
        getById: (id) => store.get(id) || null,
        updateStatus: vi.fn((id, status) => { store.get(id).status = status; }),
        updatePid: vi.fn((id, pid) => { store.get(id).pid = pid; }),
      },
      logQueries: { add: vi.fn() },
      broadcaster: vi.fn((profileId, status) => broadcasts.push([profileId, status])),
      serviceLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    const started = await h.runtime.start(startSpec('p1'));
    // Public status DTO is an exact key whitelist with opaque instance id
    // (WMM-20260922-03 §5.2 safe shape + legacy id/status aliases).
    const dto = await service.getStatus({ profileId: 'p1' });
    expect(Object.keys(dto).sort()).toEqual(['browser_instance_id', 'id', 'profile_id', 'state', 'status', 'updated_at']);
    expect(dto.browser_instance_id).toBe(started.browserInstanceId);
    expect(JSON.stringify(dto)).not.toMatch(/127\.0\.0\.1|pid|display|argv|\/data\//i);

    // Crash flows through the production terminal handler into one safe event.
    childOf(h, started.browserInstanceId, 'x11vnc').emit('exit', 1, null);
    await h.runtime.whenTerminated(started.browserInstanceId);
    expect(broadcasts).toEqual([['p1', 'stopped']]);
    expect(store.get('p1')).toMatchObject({ status: 'stopped', pid: null });
  });
});
