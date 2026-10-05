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

// Collision signals: an allocated display/port turned out to be taken by an
// external process after our probe. Only these are retryable, and only
// before `running`. Generic browser/CDP/config errors never retry.
const COLLISION_MESSAGE_RE = /EADDRINUSE|already in use|address already in use|already active|server is already active|can't open display|cannot open display|display .* already/i;

/**
 * Strict allowlist for child process environments. Built from an empty
 * object; process.env is never cloned.
 *
 * - PATH: binary lookup for Xvfb/x11vnc/websockify (spawned by name).
 * - HOME: browser/fontconfig user-home resolution.
 * - LANG/LC_ALL/LC_CTYPE: browser locale rendering.
 * - TZ: browser timezone behavior.
 * - XDG_RUNTIME_DIR: X/socket runtime directory.
 * DISPLAY is never inherited; CloakBrowser and x11vnc receive the
 * instance-private value explicitly. The global process.env is untouched.
 */
const ALLOWED_ENV_KEYS = Object.freeze([
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'XDG_RUNTIME_DIR',
]);

function sanitizeEnv(extra = {}) {
  const env = {};
  for (const key of ALLOWED_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === 'string' && value.length > 0) {
      env[key] = value;
    }
  }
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
 * Decide whether a start failure is a retryable post-allocation resource
 * collision (external race), as opposed to a generic browser/CDP/config
 * error which must never retry.
 */
function isCollisionSignal(info) {
  if (!info) return false;
  if (info.code === 'EADDRINUSE' || info.code === 'RESOURCE_COLLISION') return true;
  const message = info.message || info.reason || '';
  return typeof message === 'string' && COLLISION_MESSAGE_RE.test(message);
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
   * @param {number} [deps.stopGraceMs] - natural-exit grace before SIGTERM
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
    /**
     * @type {Map<string, {children: Map<string, Object>, exited: Set<Object>,
     *   timers: Set<Object>, terminal: boolean, terminalPromise: Promise|null,
     *   donePromise: Promise, resolveDone: Function, startFailed: Object|null,
     *   earlyListeners: Array, crashListeners: Array, tails: Map<string, Buffer>,
     *   tailListeners: Array}>}
     */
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

  /**
   * Deterministic test seam: resolves when this instance's terminal
   * transaction (crash cleanup) or lifecycle release fully settles.
   * Resolves immediately when the instance is already gone.
   * @param {string} browserInstanceId
   * @returns {Promise<Object>}
   */
  whenTerminated(browserInstanceId) {
    const entry = this.monitored.get(browserInstanceId);
    if (!entry) {
      return Promise.resolve({ settled: true });
    }
    if (entry.terminalPromise) {
      return entry.terminalPromise;
    }
    return entry.donePromise;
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
      return;
    }
    // Production fallback: without an injected logger lifecycle events were
    // completely silent (milestones, failures). Log to the module logger so
    // browser start/stop diagnosis is possible from container logs.
    try {
      const fallback = require('../logger').logger;
      if (fallback && typeof fallback[level] === 'function') fallback[level]({ component: 'local-xvfb-runtime', ...obj }, msg);
    } catch { /* ignore */ }
  }

  _trackInstance(browserInstanceId) {
    let resolveDone = null;
    const donePromise = new Promise((resolve) => { resolveDone = resolve; });
    this.monitored.set(browserInstanceId, {
      children: new Map(),
      exited: new Set(),
      timers: new Set(),
      terminal: false,
      terminalPromise: null,
      donePromise,
      resolveDone,
      startFailed: null,
      earlyListeners: [],
      crashListeners: [],
      // WMM-20261002-01: bounded per-component stderr tail for start-failure
      // diagnosis (also drains piped stdio so a verbose child can never
      // block on a full pipe buffer mid-start). Cap 4 KiB per component.
      tails: new Map(),
    });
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
      browserInstanceId: (startSpec && startSpec.browserInstanceId) || null,
    });
    this._trackInstance(browserInstanceId);

    const startTimeoutMs = (startSpec && startSpec.cdpReadyTimeoutMs)
      || this.config.startTimeoutMs;
    const maxChainAttempts = this.config.chainAttempts || 3;
    const appArgs = stripInfrastructureArgs(args);

    let lastCollision = null;
    for (let attempt = 1; attempt <= maxChainAttempts; attempt += 1) {
      let resources = null;
      try {
        resources = await this.allocator.allocate(browserInstanceId);
      } catch {
        await this._failStart(browserInstanceId, profileId, 'No display/port capacity');
        throw new RuntimeResourceExhaustedError();
      }
      try {
        const deadline = Date.now() + startTimeoutMs;
        const result = await this._runChain(browserInstanceId, profileId, {
          browserPath, appArgs, resources, deadline,
        });
        return result;
      } catch (err) {
        // Snapshot the recorded early-exit detail BEFORE _abortAttempt clears
        // it — _failStart below would otherwise always see null.
        const recorded = this._checkStartFailed(browserInstanceId);
        // Tear down this attempt's children only; never reuse them.
        await this._abortAttempt(browserInstanceId);
        if (err && err.retryableCollision && attempt < maxChainAttempts) {
          lastCollision = err;
          continue;
        }
        if (err && err.retryableCollision) {
          await this._failStart(browserInstanceId, profileId, 'Display/port collision on every attempt', recorded);
          throw new RuntimeResourceExhaustedError();
        }
        const message = (err && err.message) || 'Browser start failed';
        await this._failStart(browserInstanceId, profileId, message, recorded);
        throw new BrowserStartFailedError(message, err);
      }
    }
    void lastCollision;
    await this._failStart(browserInstanceId, profileId, 'Display/port collision on every attempt');
    throw new RuntimeResourceExhaustedError();
  }

  /**
   * Run one full chain attempt on an already-allocated tuple.
   * Throws a plain Error on generic failure, or an Error flagged with
   * `retryableCollision` on a concrete external resource race.
   */
  async _runChain(browserInstanceId, profileId, { browserPath, appArgs, resources, deadline }) {
    const displaySpec = `:${resources.display}`;
    const displayEnv = { DISPLAY: displaySpec };
    // WMM-20261002-01: chain milestones. Sanitized by construction: only the
    // component name and elapsed ms are logged — never args, paths, ports,
    // URLs or child stdio.
    const chainStartMs = Date.now();
    const milestone = (component) => {
      this._log('info', { profileId, component, elapsedMs: Date.now() - chainStartMs }, 'Browser start milestone');
    };

    const spawnComponent = (component, bin, componentArgs, env) => {
      let child = null;
      try {
        child = this._spawnTracked(browserInstanceId, component, bin, componentArgs, { env });
      } catch (err) {
        throw this._asChainError(component, err);
      }
      return child;
    };

    // 1. Xvfb -> wait display readiness.
    spawnComponent('xvfb', this.config.xvfbBin, [
      displaySpec, '-screen', '0', this.config.screen, '-nolisten', 'tcp',
    ], sanitizeEnv());
    if (!await this._waitDisplay(resources.display, deadline, browserInstanceId)) {
      throw this._chainFailure(browserInstanceId, 'Xvfb display readiness timeout');
    }
    milestone('xvfb');

    // 2. CloakBrowser headful -> wait CDP readiness.
    spawnComponent('browser', browserPath, [
      ...appArgs,
      `--remote-debugging-port=${resources.cdpPort}`,
      '--remote-debugging-address=127.0.0.1',
    ], sanitizeEnv(displayEnv));
    if (!await this._waitCdp(resources.cdpPort, deadline, browserInstanceId)) {
      throw this._chainFailure(browserInstanceId, 'Browser CDP readiness timeout');
    }
    milestone('browser');

    // 3. x11vnc loopback-only -> wait listener readiness.
    spawnComponent('x11vnc', this.config.x11vncBin, [
      '-display', displaySpec,
      '-localhost',
      '-rfbport', String(resources.vncPort),
      '-forever',
      '-shared',
      '-nopw',
    ], sanitizeEnv(displayEnv));
    if (!await this._waitListener(resources.vncPort, deadline, browserInstanceId)) {
      throw this._chainFailure(browserInstanceId, 'x11vnc readiness timeout');
    }
    milestone('x11vnc');

    // 4. websockify loopback-only -> wait listener readiness.
    spawnComponent('websockify', this.config.websockifyBin, [
      `127.0.0.1:${resources.wsPort}`,
      `127.0.0.1:${resources.vncPort}`,
    ], sanitizeEnv());
    if (!await this._waitListener(resources.wsPort, deadline, browserInstanceId)) {
      throw this._chainFailure(browserInstanceId, 'websockify readiness timeout');
    }
    milestone('websockify');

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
    this._attachCrashMonitors(browserInstanceId);
    this.registry.markRunning(browserInstanceId);
    this._log('info', { profileId, browserInstanceId }, 'Browser instance running');

    const record = this.registry.getInstance(browserInstanceId);
    return {
      browserInstanceId,
      profileId,
      state: BrowserInstanceState.RUNNING,
      createdAt: record.createdAt,
      startedAt: record.startedAt,
    };
  }

  _asChainError(component, err) {
    const collision = isCollisionSignal(err)
      || isCollisionSignal({ message: `${component} spawn failed: ${(err && err.message) || ''}` });
    const wrapped = new Error(`${component} spawn failed: ${(err && err.message) || 'unknown'}`);
    if (collision) {
      wrapped.retryableCollision = true;
      wrapped.collisionComponent = component;
    }
    wrapped.cause = err;
    return wrapped;
  }

  /**
   * Build the chain error for a failed readiness wait, preserving any
   * recorded early child failure (including its collision signal).
   */
  _chainFailure(browserInstanceId, fallbackMessage) {
    const recorded = this._checkStartFailed(browserInstanceId);
    const message = (recorded && recorded.message) || fallbackMessage;
    const err = new Error(message);
    if (recorded && isCollisionSignal(recorded)) {
      err.retryableCollision = true;
      err.collisionComponent = recorded.component;
    }
    return err;
  }

  /**
   * Tear down one failed attempt silently: reverse-stop its children,
   * drop their listeners/timers and release the allocator tuple.
   * The registry record (STARTING) and monitored entry survive for retry.
   */
  async _abortAttempt(browserInstanceId) {
    try {
      await this._stopScoped(browserInstanceId, COMPONENT_STOP_TIMEOUT_MS);
    } catch { /* per-attempt best effort */ }
    const entry = this.monitored.get(browserInstanceId);
    if (entry) {
      this._removeEarlyListeners(browserInstanceId);
      entry.children.clear();
      entry.exited.clear();
      entry.startFailed = null;
    }
    this.allocator.release(browserInstanceId);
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
    this._log('info', { profileId, browserInstanceId }, 'Browser instance stopped');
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
      this._resolveDone(browserInstanceId);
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
      // Synchronous exit bookkeeping: the moment a child exits, teardown
      // never waits for an `exit` event that already happened.
      const markExited = () => {
        entry.exited.add(child);
      };
      // Early-start failure detection: while the record is STARTING, a child
      // exit/error is recorded (with its collision signal) for the pending
      // readiness wait instead of hanging.
      const onEarlyExit = (code, signal) => {
        markExited();
        entry.startFailed = entry.startFailed || {
          component,
          code: (typeof code === 'number') ? code : null,
          signal: signal || null,
          message: `${component} exited before readiness`,
        };
      };
      const onEarlyError = (err) => {
        markExited();
        entry.startFailed = entry.startFailed || {
          component,
          code: (err && err.code) || null,
          message: `${component} error before readiness: ${(err && err.message) || 'unknown'}`,
        };
      };
      if (child && typeof child.once === 'function') {
        child.once('exit', markExited);
        child.once('exit', onEarlyExit);
        child.once('error', onEarlyError);
        entry.earlyListeners.push({ child, markExited, onEarlyExit, onEarlyError });
        // Drain piped stdio into a bounded tail (see _trackInstance). Without
        // readers a verbose child stalls on a full pipe buffer; the tail also
        // preserves the browser's last words (CHECK failures print here).
        const feedTail = (chunk) => {
          try {
            const prev = entry.tails.get(component) || Buffer.alloc(0);
            entry.tails.set(component, Buffer.concat([prev, Buffer.from(chunk)]).subarray(-4096));
          } catch { /* tail is best-effort */ }
        };
        entry.tailListeners = entry.tailListeners || [];
        for (const stream of [child.stdout, child.stderr]) {
          if (stream && typeof stream.on === 'function' && typeof stream.removeListener === 'function') {
            stream.on('data', feedTail);
            entry.tailListeners.push({ stream, feedTail });
          }
        }
      }
    }
    return child;
  }

  /**
   * Redacted tail of a dead component's output for the fail log.
   * Secrets (proxy URLs, endpoint URLs) can never appear: they are scrubbed
   * before the slice, and the result is capped at 1 KiB.
   */
  _redactedTail(browserInstanceId, component) {
    try {
      const entry = this.monitored.get(browserInstanceId);
      const raw = entry && entry.tails ? entry.tails.get(component) : null;
      if (!raw || raw.length === 0) return null;
      return raw.toString('utf8')
        .replace(/--proxy-server=\S+/g, '--proxy-server=[REDACTED]')
        .replace(/wss?:\/\/\S+/g, '[REDACTED-URL]')
        .replace(/https?:\/\/\S+/g, '[REDACTED-URL]')
        .slice(-1024) || null;
    } catch {
      return null;
    }
  }

  _removeEarlyListeners(browserInstanceId) {
    const entry = this.monitored.get(browserInstanceId);
    if (!entry || !entry.earlyListeners) return;
    for (const { child, markExited, onEarlyExit, onEarlyError } of entry.earlyListeners) {
      try {
        if (child && typeof child.removeListener === 'function') {
          child.removeListener('exit', markExited);
          child.removeListener('exit', onEarlyExit);
          child.removeListener('error', onEarlyError);
        }
      } catch { /* ignore */ }
    }
    if (entry.tailListeners) {
      for (const { stream, feedTail } of entry.tailListeners) {
        try {
          if (stream && typeof stream.removeListener === 'function') {
            stream.removeListener('data', feedTail);
          }
        } catch { /* ignore */ }
      }
      entry.tailListeners = [];
    }
    entry.earlyListeners = [];
  }

  _checkStartFailed(browserInstanceId) {
    const entry = this.monitored.get(browserInstanceId);
    return (entry && entry.startFailed) || null;
  }

  _resolveDone(browserInstanceId) {
    const entry = this.monitored.get(browserInstanceId);
    if (entry && entry.resolveDone) {
      try {
        entry.resolveDone({ settled: true });
      } catch { /* ignore */ }
    }
  }

  async _waitDisplay(display, deadline, browserInstanceId) {
    if (this.readiness.waitDisplay) {
      return this._waitWithFailureRace(
        async (budgetMs) => {
          try {
            return await this.readiness.waitDisplay(display, budgetMs);
          } catch (err) {
            if (isCollisionSignal(err)) {
              const entry = this.monitored.get(browserInstanceId);
              if (entry) {
                entry.startFailed = entry.startFailed || {
                  component: 'xvfb', code: err.code || null, message: err.message,
                };
              }
            }
            throw err;
          }
        },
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
        async (budgetMs) => {
          try {
            return await this.readiness.waitCdp(port, budgetMs);
          } catch (err) {
            if (isCollisionSignal(err)) {
              const entry = this.monitored.get(browserInstanceId);
              if (entry) {
                entry.startFailed = entry.startFailed || {
                  component: 'browser', code: err.code || null, message: err.message,
                };
              }
            }
            throw err;
          }
        },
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
        async (budgetMs) => {
          try {
            return await this.readiness.waitListener(port, budgetMs);
          } catch (err) {
            if (isCollisionSignal(err)) {
              const entry = this.monitored.get(browserInstanceId);
              if (entry) {
                entry.startFailed = entry.startFailed || {
                  component: 'listener', code: err.code || null, message: err.message,
                };
              }
            }
            throw err;
          }
        },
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
        const ok = await probeFn(Math.max(0, deadline - Date.now()));
        return ok ? 'ready' : 'timeout';
      } catch (err) {
        if (isCollisionSignal(err)) {
          return 'collision';
        }
        return 'timeout';
      }
    })();
    const winner = await Promise.race([probe, failurePoll]);
    settled = true;
    if (winner === 'collision') {
      const recorded = this._checkStartFailed(browserInstanceId);
      const err = new Error((recorded && recorded.message) || 'Resource collision during readiness');
      err.retryableCollision = true;
      throw err;
    }
    return winner === 'ready' && !this._checkStartFailed(browserInstanceId);
  }

  /**
   * Attach permanent crash monitors after the instance is fully ready.
   * Unexpected exit/error of ANY component fails only its own instance,
   * emits exactly one identity-bearing terminal event and performs one
   * deterministic scoped cleanup transaction (see `whenTerminated`).
   */
  _attachCrashMonitors(browserInstanceId) {
    this._removeEarlyListeners(browserInstanceId);
    const entry = this.monitored.get(browserInstanceId);
    if (!entry) return;
    entry.crashListeners = [];
    for (const [component, child] of entry.children.entries()) {
      if (!child || typeof child.on !== 'function') continue;
      const onError = (err) => {
        this._handleComponentCrash(browserInstanceId, component, 'error', err);
      };
      const onExit = (code, signal) => {
        this._handleComponentCrash(browserInstanceId, component, 'exit', { code, signal });
      };
      child.on('error', onError);
      child.on('exit', onExit);
      entry.crashListeners.push({ child, onError, onExit });
    }
  }

  _handleComponentCrash(browserInstanceId, component, kind, info) {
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
    const profileId = record.profileId;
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
    // Exactly one deterministic terminal transaction. Teardown exits are
    // expected: the terminal flag suppresses any second event/cleanup.
    entry.terminalPromise = (async () => {
      try {
        await this._stopScoped(browserInstanceId, COMPONENT_STOP_TIMEOUT_MS);
      } catch { /* scoped best effort */ }
      this._releaseScoped(browserInstanceId, { keepReservation: false, removeRecord: true });
      return { settled: true };
    })();
  }

  async _failStart(browserInstanceId, profileId, message, recordedOverride = null) {
    // WMM-20261002-01: the recorded detail must arrive as a parameter —
    // _abortAttempt clears the monitored entry, so reading it here would
    // always see null. Sanitized: fixed component names, numeric code,
    // signal string, elapsed ms. Never args/paths/URLs/stdio.
    const recorded = recordedOverride || this._checkStartFailed(browserInstanceId);
    const detail = {
      profileId,
      component: (recorded && typeof recorded.component === 'string') ? recorded.component : null,
      code: (recorded && typeof recorded.code === 'number') ? recorded.code : null,
      signal: (recorded && typeof recorded.signal === 'string') ? recorded.signal : null,
      elapsedMs: null,
      tail: null,
    };
    try {
      const rec = this.registry.hasInstance(browserInstanceId)
        ? this.registry.getInstance(browserInstanceId)
        : null;
      if (rec && rec.createdAt) {
        const t = Date.parse(rec.createdAt);
        if (Number.isFinite(t)) detail.elapsedMs = Date.now() - t;
      }
    } catch { /* timing is best-effort */ }
    // The dead component's last words (redacted, capped). Read before
    // _abortAttempt/_releaseScoped drop listeners and tails below.
    if (detail.component) {
      detail.tail = this._redactedTail(browserInstanceId, detail.component);
    }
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
    this._log('warn', detail, 'Local browser start failed');
  }

  /**
   * Stop components in strict reverse order: websockify, x11vnc, browser
   * (bounded CDP Browser.close first, then TERM/KILL of its group), Xvfb.
   * Only process groups tracked for this instance are signalled.
   * Children already recorded as exited are never waited on.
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
        await this._terminateGroup(browserInstanceId, child, timeoutMs);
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

  _terminateGroup(browserInstanceId, child, timeoutMs) {
    const pid = child && child.pid;
    const entry = this.monitored.get(browserInstanceId);
    if (!pid) {
      return Promise.resolve();
    }
    // The emitting child was already recorded as exited: never wait for an
    // `exit` event that already happened.
    if ((entry && entry.exited.has(child)) || !this._isAlive(pid)) {
      return Promise.resolve();
    }
    return (async () => {
      // Brief grace for an already-initiated exit (e.g. after CDP close),
      // then SIGTERM promptly: auxiliaries never exit on their own.
      const exitedFast = await this._waitForChildExit(browserInstanceId, child, Math.min(this.stopGraceMs, timeoutMs));
      if (exitedFast || !this._isAlive(pid)) return;
      await this._sendSignal(pid, 'SIGTERM');
      const exitedAfterTerm = await this._waitForChildExit(browserInstanceId, child, SIGNAL_FALLBACK_TIMEOUT_MS);
      if (exitedAfterTerm || !this._isAlive(pid)) return;
      await this._sendSignal(pid, 'SIGKILL');
      await this._waitForChildExit(browserInstanceId, child, SIGNAL_FALLBACK_TIMEOUT_MS);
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

  _waitForChildExit(browserInstanceId, child, timeoutMs) {
    const entry = this.monitored.get(browserInstanceId);
    return new Promise((resolve) => {
      if (!child || !child.pid || (entry && entry.exited.has(child)) || !this._isAlive(child.pid)) {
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
      const onExit = () => {
        if (entry) {
          entry.exited.add(child);
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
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
      entry.exited.clear();
      this._resolveDone(browserInstanceId);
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
  ALLOWED_ENV_KEYS,
  sanitizeEnv,
  stripInfrastructureArgs,
  isCollisionSignal,
};
