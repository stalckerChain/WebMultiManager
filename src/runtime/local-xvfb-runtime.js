'use strict';

const { spawn } = require('child_process');
const kill = require('tree-kill');
const net = require('net');
const fs = require('fs');
const path = require('path');

const {
  BrowserRuntime,
  BrowserInstanceState,
  TerminalEventType,
  InstanceNotFoundError,
  BrowserStartFailedError,
  RuntimeShuttingDownError,
  RuntimeUnsupportedPlatformError,
  RuntimeResourceExhaustedError,
  ProfileBusyError,
} = require('./browser-runtime');
const { BrowserInstanceRegistry } = require('./registry');
const {
  resolveLocalXvfbConfig,
  preflightLocalXvfb,
  isExecutable,
} = require('./local-xvfb-config');
const { LocalXvfbAllocator } = require('./local-xvfb-allocator');

const CDP_CLOSE_TIMEOUT_MS = 2000;
const COMPONENT_STOP_TIMEOUT_MS = 5000;
const SIGNAL_FALLBACK_TIMEOUT_MS = 3000;
// Bounded terminal-result cache: same policy as CurrentProcessBrowserRuntime.
const MAX_TERMINAL_RESULTS = 128;

const COMPONENTS = Object.freeze(['xvfb', 'browser', 'x11vnc', 'websockify']);

/**
 * Strip server secret keys from a spawned component environment.
 * Allowlisted base + explicit secret removal; DISPLAY is set per-component
 * by the caller and the global process.env.DISPLAY is never mutated.
 */
function sanitizeEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/TOKEN|SECRET|PASSWORD|PRIVATE_KEY|SEED|COOKIE/i.test(key)) {
      delete env[key];
    }
  }
  delete env.API_TOKEN;
  // DISPLAY is never inherited: each component that needs it receives the
  // instance-private value explicitly; the global process.env is untouched.
  delete env.DISPLAY;
  return { ...env, ...extra };
}

/**
 * Remove runtime-owned infrastructure flags from application args.
 * The runtime is the sole owner of the effective CDP port/address,
 * display selection and headful mode.
 *
 * @param {string[]} args
 * @returns {string[]} sanitized copy
 */
function stripInfrastructureArgs(args) {
  return (args || []).filter((a) => {
    if (typeof a !== 'string') return false;
    if (a.startsWith('--remote-debugging-port')) return false;
    if (a.startsWith('--remote-debugging-address')) return false;
    if (a === '--headless' || a.startsWith('--headless=')) return false;
    if (a.startsWith('--display=')) return false;
    if (a === '--no-sandbox' || a === '--disable-gpu') return false;
    return true;
  });
}

/**
 * Poll until `check()` resolves true or the deadline passes.
 * @param {Function} check - async () => boolean
 * @param {number} deadline - Date.now() budget end
 * @param {number} intervalMs
 * @returns {Promise<boolean>} true when ready, false on timeout
 */
async function pollUntil(check, deadline, intervalMs = 100) {
  for (;;) {
    let ok = false;
    try {
      ok = await check();
    } catch {
      ok = false;
    }
    if (ok) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/**
 * Linux-only production BrowserRuntime.
 *
 * Per `start()` exactly one isolated chain is created:
 *   Xvfb (private display)
 *     -> CloakBrowser headful (same DISPLAY, private loopback CDP)
 *     -> x11vnc (loopback-only VNC on private port)
 *     -> websockify (loopback-only WebSocket target on private port)
 *
 * `running` is reported only after all four readiness probes succeed.
 * All bindings are loopback-only; no CDP/VNC/WS address, PID, display,
 * argv, profile path or credential ever leaves via public DTO/event/log.
 */
class LocalXvfbRuntime extends BrowserRuntime {
  /**
   * @param {Object} [deps]
   * @param {BrowserInstanceRegistry} [deps.registry]
   * @param {Object} [deps.config] - resolved local-xvfb config
   * @param {LocalXvfbAllocator} [deps.allocator]
   * @param {Function} [deps.spawnFn] - (bin, args, opts) => child
   * @param {Object} [deps.cdpClient]
   * @param {Object} [deps.readiness] - { waitDisplay, waitCdp, waitListener }
   * @param {string} [deps.platform] - defaults to process.platform
   * @param {Function} [deps.isExecutable]
   * @param {Function} [deps.isDisplayTaken]
   * @param {Function} [deps.isPortTaken]
   * @param {Function} [deps.onTerminalEvent]
   * @param {Object} [deps.logger]
   */
  constructor(deps = {}) {
    super();
    this.registry = deps.registry || new BrowserInstanceRegistry();
    this.config = deps.config || resolveLocalXvfbConfig();
    this.allocator = deps.allocator || LocalXvfbAllocator.fromConfig(this.config, {
      isDisplayTaken: deps.isDisplayTaken,
      isPortTaken: deps.isPortTaken,
    });
    this.spawnFn = deps.spawnFn || ((bin, args, opts) => spawn(bin, args, opts));
    this.cdpClient = deps.cdpClient || null;
    this.readiness = deps.readiness || {};
    this.platform = deps.platform || process.platform;
    this.isExecutable = deps.isExecutable || isExecutable;
    this.onTerminalEvent = deps.onTerminalEvent || null;
    this.serviceLogger = deps.logger || null;
    this.stopGraceMs = deps.stopGraceMs !== undefined ? deps.stopGraceMs : 1000;
    this.shuttingDown = false;
    this.shutdownPromise = null;
    /** @type {Map<string, {children: Map<string, Object>, timers: Set<Object>, terminal: boolean}>} */
    this.monitored = new Map();
    /** @type {Map<string, Object>} */
    this.terminalResults = new Map();
  }

  getRegistry() {
    return this.registry;
  }

  setOnTerminalEvent(fn) {
    this.onTerminalEvent = fn || null;
  }

  isShuttingDown() {
    return this.shuttingDown;
  }

  _cacheTerminalResult(browserInstanceId, result) {
    if (this.terminalResults.has(browserInstanceId)) {
      this.terminalResults.delete(browserInstanceId);
    }
    while (this.terminalResults.size >= MAX_TERMINAL_RESULTS) {
      const oldest = this.terminalResults.keys().next().value;
      this.terminalResults.delete(oldest);
    }
    this.terminalResults.set(browserInstanceId, result);
  }

  _log(level, obj, msg) {
    if (this.serviceLogger && typeof this.serviceLogger[level] === 'function') {
      this.serviceLogger[level](obj, msg);
    }
  }

  async start(startSpec) {
    if (this.shuttingDown) {
      throw new RuntimeShuttingDownError();
    }
    if (this.platform !== 'linux') {
      throw new RuntimeUnsupportedPlatformError(this.platform);
    }
    const {
      profileId,
      browserPath,
      args = [],
    } = startSpec || {};
    if (!profileId || typeof profileId !== 'string') {
      throw new BrowserStartFailedError('startSpec.profileId is required');
    }
    if (!browserPath || typeof browserPath !== 'string' || !path.isAbsolute(browserPath)) {
      throw new BrowserStartFailedError('Server-resolved browser binary path is required');
    }
    if (!this.isExecutable(browserPath)) {
      throw new BrowserStartFailedError('Browser binary is not executable');
    }

    const existing = this.registry.findActiveByProfileId(profileId);
    if (existing) {
      throw new ProfileBusyError(profileId);
    }

    const preflight = preflightLocalXvfb({
      platform: this.platform,
      config: this.config,
      browserPath,
      isExecutable: this.isExecutable,
      isBrowserExecutable: this.isExecutable,
    });
    if (!preflight.ok) {
      throw new BrowserStartFailedError(`Runtime preflight failed: ${preflight.errors.join(',')}`);
    }

    const browserInstanceId = this.registry.createInstance(profileId, {
      ownerType: (startSpec && startSpec.ownerType) || null,
      ownerId: (startSpec && startSpec.ownerId) || null,
    });
    this.monitored.set(browserInstanceId, {
      children: new Map(),
      timers: new Set(),
      terminal: false,
    });

    const fail = async (message, cause) => {
      await this._failStart(browserInstanceId, profileId, message);
      throw new BrowserStartFailedError(message, cause);
    };

    let resources = null;
    try {
      resources = await this.allocator.allocate(browserInstanceId);
    } catch (err) {
      await this._failStart(browserInstanceId, profileId, 'No display/port capacity');
      if (err && err.code === 'RUNTIME_RESOURCE_EXHAUSTED') {
        throw new RuntimeResourceExhaustedError();
      }
      throw new RuntimeResourceExhaustedError();
    }

    const startTimeoutMs = (startSpec && startSpec.cdpReadyTimeoutMs)
      || this.config.startTimeoutMs;
    const deadline = Date.now() + startTimeoutMs;
    const displaySpec = `:${resources.display}`;
    const displayEnv = { DISPLAY: displaySpec };
    const appArgs = stripInfrastructureArgs(args);

    try {
      // 1. Xvfb -> wait display readiness.
      this._spawnTracked(browserInstanceId, 'xvfb', this.config.xvfbBin, [
        displaySpec, '-screen', '0', this.config.screen, '-nolisten', 'tcp',
      ], { env: sanitizeEnv() });
      const displayReady = await this._waitDisplay(resources.display, deadline, browserInstanceId);
      if (!displayReady) {
        await fail('Xvfb display readiness timeout');
      }

      // 2. CloakBrowser headful -> wait CDP readiness.
      const browserArgs = [
        ...appArgs,
        `--remote-debugging-port=${resources.cdpPort}`,
        '--remote-debugging-address=127.0.0.1',
      ];
      const browser = this._spawnTracked(browserInstanceId, 'browser', browserPath, browserArgs, {
        env: sanitizeEnv(displayEnv),
      });
      void browser;
      const cdpReady = await this._waitCdp(resources.cdpPort, deadline, browserInstanceId);
      if (!cdpReady) {
        await fail('Browser CDP readiness timeout');
      }

      // 3. x11vnc loopback-only -> wait listener readiness.
      const vnc = this._spawnTracked(browserInstanceId, 'x11vnc', this.config.x11vncBin, [
        '-display', displaySpec,
        '-localhost',
        '-rfbport', String(resources.vncPort),
        '-forever',
        '-shared',
        '-nopw',
      ], { env: sanitizeEnv(displayEnv) });
      void vnc;
      const vncReady = await this._waitListener(resources.vncPort, deadline, browserInstanceId);
      if (!vncReady) {
        await fail('x11vnc readiness timeout');
      }

      // 4. websockify loopback-only -> wait listener readiness.
      const ws = this._spawnTracked(browserInstanceId, 'websockify', this.config.websockifyBin, [
        `127.0.0.1:${resources.wsPort}`,
        `127.0.0.1:${resources.vncPort}`,
      ], { env: sanitizeEnv() });
      void ws;
      const wsReady = await this._waitListener(resources.wsPort, deadline, browserInstanceId);
      if (!wsReady) {
        await fail('websockify readiness timeout');
      }

      // All components ready: publish internal endpoints and mark running.
      const pids = {};
      for (const [name, child] of this.monitored.get(browserInstanceId).children.entries()) {
        pids[name] = (child && child.pid) || null;
      }
      this.registry.setInternalData(browserInstanceId, {
        processIdentity: { components: pids, display: resources.display },
        cdpEndpoint: `http://127.0.0.1:${resources.cdpPort}`,
        streamTarget: `ws://127.0.0.1:${resources.wsPort}`,
      });
      this._attachCrashMonitors(browserInstanceId, profileId);
      this.registry.markRunning(browserInstanceId);

      const record = this.registry.getInstance(browserInstanceId);
      return {
        browserInstanceId,
        profileId,
        state: BrowserInstanceState.RUNNING,
        createdAt: record.createdAt,
        startedAt: record.startedAt,
      };
    } catch (err) {
      if (err instanceof BrowserStartFailedError || err instanceof RuntimeResourceExhaustedError) {
        throw err;
      }
      await this._failStart(browserInstanceId, profileId, (err && err.message) || 'Browser start failed');
      throw new BrowserStartFailedError((err && err.message) || 'Browser start failed', err);
    }
  }

  /**
   * Stop: running -> stopping -> stopped with strict reverse order
   * (websockify, x11vnc, browser via bounded CDP close then TERM/KILL, Xvfb).
   * No global kill; only this instance's process groups are signalled.
   * Repeat stop before cleanup returns the cached StopResult with no signal.
   */
  async stop(browserInstanceId, stopOptions = {}) {
    const cached = this.terminalResults.get(browserInstanceId);
    if (cached) {
      return cached;
    }
    const record = this.registry.getInstance(browserInstanceId);
    const profileId = record.profileId;

    if (record.state === BrowserInstanceState.STOPPED) {
      return {
        browserInstanceId,
        profileId,
        state: BrowserInstanceState.STOPPED,
        stoppedAt: record.stoppedAt,
      };
    }
    if (record.state === BrowserInstanceState.STOPPING) {
      return {
        browserInstanceId,
        profileId,
        state: BrowserInstanceState.STOPPING,
      };
    }

    this.registry.markStopping(browserInstanceId);
    const timeoutMs = stopOptions.timeoutMs || this.config.stopTimeoutMs;

    try {
      await this._stopScoped(browserInstanceId, timeoutMs);
    } catch {
      // Best effort: scoped stop never throws; record still transitions.
    }

    this.registry.markStopped(browserInstanceId);
    const stoppedAt = this.registry.getInstance(browserInstanceId).stoppedAt;
    const result = {
      browserInstanceId,
      profileId,
      state: BrowserInstanceState.STOPPED,
      stoppedAt,
    };
    this._cacheTerminalResult(browserInstanceId, result);
    this._releaseScoped(browserInstanceId, { keepReservation: false, removeRecord: true });
    return result;
  }

  async getStatus(browserInstanceId) {
    const record = this.registry.getInstance(browserInstanceId);
    return {
      browserInstanceId: record.browserInstanceId,
      profileId: record.profileId,
      state: record.state,
      createdAt: record.createdAt,
      startedAt: record.startedAt,
      stoppedAt: record.stoppedAt,
      failure: record.failure,
    };
  }

  async getCdpEndpoint(browserInstanceId) {
    const record = this.registry.getInstance(browserInstanceId);
    if (record.state !== BrowserInstanceState.RUNNING) {
      throw new InstanceNotFoundError(browserInstanceId);
    }
    return record.cdpEndpoint;
  }

  async getStreamTarget(browserInstanceId) {
    const record = this.registry.getInstance(browserInstanceId);
    if (record.state !== BrowserInstanceState.RUNNING) {
      throw new InstanceNotFoundError(browserInstanceId);
    }
    return record.streamTarget;
  }

  /**
   * Idempotent cleanup for active, terminal and already-cleaned instances.
   * Releases only this instance's reservations/listeners/timers/cache.
   * Post-cleanup stop has defined behavior (InstanceNotFoundError).
   */
  async cleanup(browserInstanceId) {
    if (!this.registry.hasInstance(browserInstanceId)) {
      this.terminalResults.delete(browserInstanceId);
      this.allocator.release(browserInstanceId);
      this.monitored.delete(browserInstanceId);
      return { cleaned: true };
    }
    const record = this.registry.getInstance(browserInstanceId);
    if (record.state === BrowserInstanceState.RUNNING
      || record.state === BrowserInstanceState.STARTING
      || record.state === BrowserInstanceState.STOPPING) {
      await this.stop(browserInstanceId);
    } else {
      this._releaseScoped(browserInstanceId, { keepReservation: false, removeRecord: true });
    }
    this.terminalResults.delete(browserInstanceId);
    return { cleaned: true };
  }

  async reconcile() {
    return { resetCount: 0 };
  }

  /**
   * Bounded single-flight coordinated shutdown.
   * Blocks new starts, snapshots managed instances, stops each with
   * allSettled, preserves per-instance details for lifecycle projection,
   * clears allocator/registry/timers/cache. Never closes DB.
   */
  coordinatedShutdown() {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.shuttingDown = true;
    this.shutdownPromise = (async () => {
      const managed = this.registry.getManagedInstances();
      const details = managed.map((r) => ({
        browserInstanceId: r.browserInstanceId,
        profileId: r.profileId,
      }));
      if (managed.length === 0) {
        this.terminalResults.clear();
        this.allocator.clear();
        return { stopped: 0, details: [] };
      }
      const tasks = managed.map(async (record) => {
        const { browserInstanceId, profileId } = record;
        try {
          if (this.registry.hasInstance(browserInstanceId)) {
            const current = this.registry.getInstance(browserInstanceId);
            if (current.state === BrowserInstanceState.RUNNING
              || current.state === BrowserInstanceState.STARTING) {
              try {
                this.registry.markStopping(browserInstanceId);
              } catch { /* removed concurrently */ }
              await this._stopScoped(browserInstanceId, this.config.stopTimeoutMs);
            }
            if (this.registry.hasInstance(browserInstanceId)) {
              try {
                this.registry.markStopped(browserInstanceId);
              } catch { /* ignore */ }
            }
          }
        } catch { /* best effort per instance */ }
        if (this.onTerminalEvent) {
          try {
            this.onTerminalEvent({
              type: TerminalEventType.SHUTDOWN,
              browserInstanceId,
              profileId,
              state: BrowserInstanceState.STOPPED,
              reason: 'Runtime shutdown',
            });
          } catch { /* handler must never break shutdown */ }
        }
        this._releaseScoped(browserInstanceId, { keepReservation: false, removeRecord: true });
      });
      await Promise.allSettled(tasks);
      this.registry.clear();
      this.terminalResults.clear();
      this.allocator.clear();
      return { stopped: managed.length, details };
    })();
    return this.shutdownPromise;
  }

  // --- Internal spawn/monitor/stop ---

  _spawnTracked(browserInstanceId, component, bin, args, opts) {
    const child = this.spawnFn(bin, args, {
      shell: false,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...opts,
    });
    const entry = this.monitored.get(browserInstanceId);
    if (entry) {
      entry.children.set(component, child);
      // Early-start failure detection: while the record is STARTING, a child
      // exit/error rejects the pending readiness wait instead of hanging.
      const onEarlyExit = () => {
        entry.startFailed = entry.startFailed || {
          component,
          message: `${component} exited before readiness`,
        };
      };
      const onEarlyError = (err) => {
        entry.startFailed = entry.startFailed || {
          component,
          message: `${component} error before readiness: ${(err && err.message) || 'unknown'}`,
        };
      };
      if (child && typeof child.once === 'function') {
        child.once('exit', onEarlyExit);
        child.once('error', onEarlyError);
        entry.earlyListeners = entry.earlyListeners || [];
        entry.earlyListeners.push({ child, onEarlyExit, onEarlyError });
      }
    }
    return child;
  }

  _removeEarlyListeners(browserInstanceId) {
    const entry = this.monitored.get(browserInstanceId);
    if (!entry || !entry.earlyListeners) return;
    for (const { child, onEarlyExit, onEarlyError } of entry.earlyListeners) {
      try {
        if (child && typeof child.removeListener === 'function') {
          child.removeListener('exit', onEarlyExit);
          child.removeListener('error', onEarlyError);
        }
      } catch { /* ignore */ }
    }
    entry.earlyListeners = [];
  }

  _checkStartFailed(browserInstanceId) {
    const entry = this.monitored.get(browserInstanceId);
    return (entry && entry.startFailed) || null;
  }

  async _waitDisplay(display, deadline, browserInstanceId) {
    if (this.readiness.waitDisplay) {
      return this._waitWithFailureRace(
        () => this.readiness.waitDisplay(display, Math.max(0, deadline - Date.now())),
        browserInstanceId,
        deadline,
      );
    }
    return pollUntil(async () => {
      const failed = this._checkStartFailed(browserInstanceId);
      if (failed) return true;
      try {
        fs.accessSync(`/tmp/.X11-unix/X${display}`);
        return true;
      } catch {
        return false;
      }
    }, deadline).then((ok) => ok && !this._checkStartFailed(browserInstanceId));
  }

  async _waitCdp(port, deadline, browserInstanceId) {
    if (this.readiness.waitCdp) {
      return this._waitWithFailureRace(
        () => this.readiness.waitCdp(port, Math.max(0, deadline - Date.now())),
        browserInstanceId,
        deadline,
      );
    }
    return pollUntil(async () => {
      const failed = this._checkStartFailed(browserInstanceId);
      if (failed) return true;
      if (!this.cdpClient) return false;
      try {
        const wsUrl = await this.cdpClient.discoverWsUrl(port);
        if (!wsUrl) return false;
        const ws = await this.cdpClient.connect(wsUrl, { timeout: 2000 });
        try { ws.close(); } catch { /* ignore */ }
        return true;
      } catch {
        return false;
      }
    }, deadline).then((ok) => ok && !this._checkStartFailed(browserInstanceId));
  }

  async _waitListener(port, deadline, browserInstanceId) {
    if (this.readiness.waitListener) {
      return this._waitWithFailureRace(
        () => this.readiness.waitListener(port, Math.max(0, deadline - Date.now())),
        browserInstanceId,
        deadline,
      );
    }
    return pollUntil(async () => {
      const failed = this._checkStartFailed(browserInstanceId);
      if (failed) return true;
      const open = await new Promise((resolve) => {
        const socket = net.connect({ host: '127.0.0.1', port }, () => {
          socket.destroy();
          resolve(true);
        });
        socket.on('error', () => {
          socket.destroy();
          resolve(false);
        });
        socket.setTimeout(300, () => {
          socket.destroy();
          resolve(false);
        });
      });
      return open;
    }, deadline).then((ok) => ok && !this._checkStartFailed(browserInstanceId));
  }

  async _waitWithFailureRace(probeFn, browserInstanceId, deadline) {
    let settled = false;
    const failurePoll = (async () => {
      for (;;) {
        if (settled) return 'done';
        if (this._checkStartFailed(browserInstanceId)) return 'failed';
        if (Date.now() >= deadline) return 'timeout';
        await new Promise((r) => setTimeout(r, 25));
      }
    })();
    const probe = (async () => {
      try {
        const ok = await probeFn();
        return ok ? 'ready' : 'timeout';
      } catch {
        return 'timeout';
      }
    })();
    const winner = await Promise.race([probe, failurePoll]);
    settled = true;
    return winner === 'ready' && !this._checkStartFailed(browserInstanceId);
  }

  /**
   * Attach permanent crash monitors after the instance is fully ready.
   * Unexpected exit/error of ANY component fails only its own instance,
   * emits exactly one identity-bearing terminal event and performs scoped
   * reverse cleanup. A second exit during cleanup is expected and ignored.
   */
  _attachCrashMonitors(browserInstanceId, profileId) {
    this._removeEarlyListeners(browserInstanceId);
    const entry = this.monitored.get(browserInstanceId);
    if (!entry) return;
    entry.crashListeners = [];
    for (const [component, child] of entry.children.entries()) {
      if (!child || typeof child.on !== 'function') continue;
      const onError = (err) => {
        this._handleComponentCrash(browserInstanceId, profileId, component, 'error', err);
      };
      const onExit = (code, signal) => {
        this._handleComponentCrash(browserInstanceId, profileId, component, 'exit', { code, signal });
      };
      child.on('error', onError);
      child.on('exit', onExit);
      entry.crashListeners.push({ child, onError, onExit });
    }
  }

  _handleComponentCrash(browserInstanceId, profileId, component, kind, info) {
    const entry = this.monitored.get(browserInstanceId);
    if (!entry || entry.terminal) {
      return;
    }
    let record = null;
    try {
      record = this.registry.getInstance(browserInstanceId);
    } catch {
      return;
    }
    if (record.state === BrowserInstanceState.STOPPING
      || record.state === BrowserInstanceState.STOPPED) {
      // Expected during normal stop/shutdown: drop only this child's listeners.
      this._removeChildListeners(browserInstanceId, component);
      return;
    }
    if (record.state !== BrowserInstanceState.RUNNING
      && record.state !== BrowserInstanceState.STARTING) {
      return;
    }
    entry.terminal = true;
    const safeReason = `Component ${component} failed`;
    try {
      this.registry.markFailed(browserInstanceId, 'COMPONENT_FAILED', safeReason);
    } catch { /* ignore */ }
    this._cacheTerminalResult(browserInstanceId, {
      browserInstanceId,
      profileId,
      state: BrowserInstanceState.FAILED,
      failure: { code: 'COMPONENT_FAILED', message: safeReason },
    });
    if (this.onTerminalEvent) {
      try {
        this.onTerminalEvent({
          type: kind === 'error' ? TerminalEventType.UNEXPECTED_ERROR : TerminalEventType.UNEXPECTED_EXIT,
          browserInstanceId,
          profileId,
          state: BrowserInstanceState.FAILED,
          reason: safeReason,
        });
      } catch { /* handler must never break cleanup */ }
    }
    void info;
    // Scoped reverse cleanup without blocking the event loop caller.
    Promise.resolve()
      .then(() => this._stopScoped(browserInstanceId, COMPONENT_STOP_TIMEOUT_MS))
      .catch(() => {})
      .then(() => {
        this._releaseScoped(browserInstanceId, { keepReservation: false, removeRecord: true });
      });
  }

  async _failStart(browserInstanceId, profileId, message) {
    try {
      if (this.registry.hasInstance(browserInstanceId)) {
        this.registry.markFailed(browserInstanceId, 'START_FAILED', message);
      }
    } catch { /* ignore */ }
    // Exactly one identity-bearing terminal event before identity is discarded.
    if (this.onTerminalEvent) {
      try {
        this.onTerminalEvent({
          type: TerminalEventType.UNEXPECTED_EXIT,
          browserInstanceId,
          profileId,
          state: BrowserInstanceState.FAILED,
          reason: 'Browser start failed',
        });
      } catch { /* ignore */ }
    }
    try {
      await this._stopScoped(browserInstanceId, COMPONENT_STOP_TIMEOUT_MS);
    } catch { /* ignore */ }
    this._releaseScoped(browserInstanceId, { keepReservation: false, removeRecord: true });
    this._log('warn', { profileId }, 'Local browser start failed');
  }

  /**
   * Stop components in strict reverse order: websockify, x11vnc, browser
   * (bounded CDP Browser.close first, then TERM/KILL of its group), Xvfb.
   * Only process groups tracked for this instance are signalled.
   */
  async _stopScoped(browserInstanceId, timeoutMs) {
    const entry = this.monitored.get(browserInstanceId);
    if (!entry) return;
    const order = ['websockify', 'x11vnc', 'browser', 'xvfb'];
    for (const component of order) {
      const child = entry.children.get(component);
      if (!child || !child.pid) continue;
      try {
        if (component === 'browser') {
          await this._sendCdpBrowserClose(browserInstanceId);
        }
        await this._terminateGroup(child, timeoutMs);
      } catch { /* per-component best effort */ }
    }
  }

  async _sendCdpBrowserClose(browserInstanceId) {
    if (!this.cdpClient) return;
    let endpoint = null;
    try {
      endpoint = this.registry.getInstance(browserInstanceId).cdpEndpoint;
    } catch {
      return;
    }
    if (!endpoint) return;
    try {
      const port = parseInt(new URL(endpoint).port, 10);
      const wsUrl = await this.cdpClient.discoverWsUrl(port);
      if (!wsUrl) return;
      const ws = await this.cdpClient.connect(wsUrl, { timeout: CDP_CLOSE_TIMEOUT_MS });
      try {
        if (typeof this.cdpClient.send === 'function') {
          this.cdpClient.send(ws, 'Browser.close');
        } else if (typeof this.cdpClient.call === 'function') {
          await this.cdpClient.call(ws, 'Browser.close', {}, { timeout: CDP_CLOSE_TIMEOUT_MS });
        }
      } finally {
        // Give the browser a moment to exit gracefully before signals.
        await new Promise((r) => setTimeout(r, 300));
        try { ws.close(); } catch { /* ignore */ }
      }
    } catch { /* CDP may already be gone — fall through to signals */ }
  }

  _terminateGroup(child, timeoutMs) {
    const pid = child && child.pid;
    if (!pid || !this._isAlive(pid)) {
      return Promise.resolve();
    }
    return (async () => {
      // Brief grace for an already-initiated exit (e.g. after CDP close),
      // then SIGTERM promptly: auxiliaries never exit on their own.
      const exitedFast = await this._waitForChildExit(child, Math.min(this.stopGraceMs, timeoutMs));
      if (exitedFast || !this._isAlive(pid)) return;
      await this._sendSignal(pid, 'SIGTERM');
      const exitedAfterTerm = await this._waitForChildExit(child, SIGNAL_FALLBACK_TIMEOUT_MS);
      if (exitedAfterTerm || !this._isAlive(pid)) return;
      await this._sendSignal(pid, 'SIGKILL');
      await this._waitForChildExit(child, SIGNAL_FALLBACK_TIMEOUT_MS);
    })();
  }

  _sendSignal(pid, signal) {
    return new Promise((resolve) => {
      try {
        kill(pid, signal, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  _waitForChildExit(child, timeoutMs) {
    return new Promise((resolve) => {
      if (!child || !child.pid || !this._isAlive(child.pid)) {
        resolve(true);
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      }, timeoutMs);
      if (timer.unref) timer.unref();
      const tracked = this.monitoredTimer(timer);
      const onExit = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.untrackTimer(tracked);
          resolve(true);
        }
      };
      try {
        child.once('exit', onExit);
      } catch {
        clearTimeout(timer);
        resolve(true);
      }
    });
  }

  monitoredTimer(timer) {
    return timer;
  }

  untrackTimer(timer) {
    void timer;
  }

  _isAlive(pid) {
    if (!pid || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return e.code === 'EPERM';
    }
  }

  _removeChildListeners(browserInstanceId, component) {
    const entry = this.monitored.get(browserInstanceId);
    if (!entry) return;
    const child = entry.children.get(component);
    if (!child) return;
    if (entry.crashListeners) {
      const remaining = [];
      for (const tracked of entry.crashListeners) {
        if (tracked.child === child) {
          try {
            child.removeListener('error', tracked.onError);
            child.removeListener('exit', tracked.onExit);
          } catch { /* ignore */ }
        } else {
          remaining.push(tracked);
        }
      }
      entry.crashListeners = remaining;
    }
  }

  /**
   * Release scoped listeners/timers/record/reservation for one instance only.
   */
  _releaseScoped(browserInstanceId, opts = {}) {
    const { removeRecord = true } = opts;
    const entry = this.monitored.get(browserInstanceId);
    if (entry) {
      this._removeEarlyListeners(browserInstanceId);
      if (entry.crashListeners) {
        for (const { child, onError, onExit } of entry.crashListeners) {
          try {
            child.removeListener('error', onError);
            child.removeListener('exit', onExit);
          } catch { /* ignore */ }
        }
        entry.crashListeners = [];
      }
      if (entry.timers) {
        for (const t of entry.timers) {
          try { clearTimeout(t); } catch { /* ignore */ }
        }
        entry.timers.clear();
      }
      entry.children.clear();
      this.monitored.delete(browserInstanceId);
    }
    this.allocator.release(browserInstanceId);
    if (removeRecord && this.registry.hasInstance(browserInstanceId)) {
      try {
        this.registry.removeInstance(browserInstanceId);
      } catch { /* ignore */ }
    }
  }
}

module.exports = {
  LocalXvfbRuntime,
  MAX_TERMINAL_RESULTS,
  COMPONENTS,
  sanitizeEnv,
  stripInfrastructureArgs,
};
