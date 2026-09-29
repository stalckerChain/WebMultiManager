'use strict';

const { spawn } = require('child_process');
const kill = require('tree-kill');
const { EventEmitter } = require('events');

const {
  BrowserRuntime,
  BrowserInstanceState,
  TerminalEventType,
  InstanceNotFoundError,
  BrowserStartFailedError,
  RuntimeShuttingDownError,
  ProfileBusyError,
} = require('./browser-runtime');
const { BrowserInstanceRegistry } = require('./registry');

const CDP_CLOSE_TIMEOUT_MS = 2000;
const PROCESS_EXIT_TIMEOUT_MS = 8000;
const SIGNAL_FALLBACK_TIMEOUT_MS = 5000;
// Server-owned fallback, kept equal to the lifecycle budget (WMM-20260930-03
// §4.2: 26s measured budget). The lifecycle always passes an explicit value;
// this fallback only preserves bounded behavior on direct runtime use.
const CDP_READY_TIMEOUT_MS = 26000;
const HEALTH_CHECK_INTERVAL_MS = 5000;
// Bounded terminal-result cache: prevents unbounded Map growth over process lifetime.
// Oldest entries are evicted FIFO; cache is also cleared on explicit cleanup/shutdown.
const MAX_TERMINAL_RESULTS = 128;

/**
 * Temporary process-based BrowserRuntime adapter.
 * Wraps existing process lifecycle (spawn, CDP, tree-kill).
 * This is NOT the target LocalXvfbRuntime — it preserves current behavior.
 */
class CurrentProcessBrowserRuntime extends BrowserRuntime {
  /**
   * @param {Object} [deps]
   * @param {BrowserInstanceRegistry} [deps.registry]
   * @param {Object} [deps.cdpClient] - CDP client module
   * @param {Object} [deps.cdpConfig] - CDP timeouts config
   * @param {Function} [deps.onTerminalEvent] - callback(TerminalEvent). See browser-runtime.js contract.
   */
  constructor(deps = {}) {
    super();
    this.registry = deps.registry || new BrowserInstanceRegistry();
    this.cdpClient = deps.cdpClient || null;
    this.cdpConfig = deps.cdpConfig || {};
    this.onTerminalEvent = deps.onTerminalEvent || null;
    this.shuttingDown = false;
    this.shutdownPromise = null;
    this.healthCheckTimer = null;
    /** @type {Map<string, {child: Object, onError: Function, onExit: Function}>} */
    this.monitoredProcesses = new Map();
    /** @type {Map<string, Object>} browserInstanceId -> terminal result for idempotent repeated stop */
    this.terminalResults = new Map();
  }

  /**
   * @returns {BrowserInstanceRegistry}
   */
  getRegistry() {
    return this.registry;
  }

  /**
   * Register (or replace) the terminal-event callback.
   * Used by the production composition root to wire lifecycle eagerly.
   * @param {Function|null} fn - callback(TerminalEvent)
   */
  setOnTerminalEvent(fn) {
    this.onTerminalEvent = fn || null;
  }

  /**
   * Cache a terminal result with bounded FIFO eviction.
   * @param {string} browserInstanceId
   * @param {Object} result
   */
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

  /**
   * {@inheritdoc}
   */
  async start(startSpec) {
    if (this.shuttingDown) {
      throw new RuntimeShuttingDownError();
    }

    const { profileId, browserPath, args = [] } = startSpec;
    const ownerType = startSpec.ownerType || null;
    const ownerId = startSpec.ownerId || null;
    const maxRetries = startSpec.maxRetries || 3;
    const retryDelayMs = startSpec.retryDelayMs || 2000;
    const cdpReadyTimeoutMs = startSpec.cdpReadyTimeoutMs || CDP_READY_TIMEOUT_MS;
    const { profileLogger = console, logQueries = null } = startSpec.loggers || {};

    // Concurrent start guard — check for existing active instance
    const existing = this.registry.findActiveByProfileId(profileId);
    if (existing) {
      throw new ProfileBusyError(profileId);
    }

    // Reserve instance in registry (reuse durable ID when provided)
    const browserInstanceId = this.registry.createInstance(profileId, {
      ownerType,
      ownerId,
      browserInstanceId: startSpec.browserInstanceId || null,
    });

    try {
      const { child, cdpPort } = await this._spawnWithCdp({
        browserPath,
        args,
        profileId,
        browserInstanceId,
        profileLogger,
        logQueries,
        maxRetries,
        retryDelayMs,
        cdpReadyTimeoutMs,
      });

      // Store internal data on the instance record
      this.registry.setInternalData(browserInstanceId, {
        processIdentity: { pid: child.pid },
        cdpEndpoint: `http://127.0.0.1:${cdpPort}`,
      });

      // Register lifecycle listeners
      const onError = (err) => {
        this._handleUnexpectedError(browserInstanceId, profileId, err, logQueries, profileLogger);
      };
      const onExit = (code, signal) => {
        this._handleUnexpectedExit(browserInstanceId, profileId, code, signal, logQueries, profileLogger);
      };

      child.on('error', onError);
      child.on('exit', onExit);

      // Track for health monitoring
      this.monitoredProcesses.set(browserInstanceId, { child, onError, onExit });

      // Start health monitor if not running
      this._startHealthCheck();

      // Mark running
      this.registry.markRunning(browserInstanceId);

      return {
        browserInstanceId,
        profileId,
        state: BrowserInstanceState.RUNNING,
        createdAt: this.registry.getInstance(browserInstanceId).createdAt,
        startedAt: this.registry.getInstance(browserInstanceId).startedAt,
      };
    } catch (err) {
      // Scoped cleanup on failure
      this.registry.markFailed(browserInstanceId, 'SPAWN_FAILED', err.message);
      this._cleanupMonitored(browserInstanceId);
      throw new BrowserStartFailedError(err.message, err);
    }
  }

  /**
   * {@inheritdoc}
   */
  /**
   * Stop a browser instance.
   * Normal stop does NOT emit a terminal event: the lifecycle service performs
   * the explicit DB/event transition after this method resolves.
   * Repeat stop BEFORE explicit cleanup returns the cached terminal result
   * without a second signal. After explicit cleanup the record and cache are
   * gone and stop throws InstanceNotFoundError (defined post-cleanup behavior).
   */
  async stop(browserInstanceId, stopOptions = {}) {
    // Check cached terminal result for idempotent repeated stop (before cleanup)
    const cachedResult = this.terminalResults.get(browserInstanceId);
    if (cachedResult) {
      return cachedResult;
    }

    const record = this.registry.getInstance(browserInstanceId);
    const profileId = record.profileId;
    const isForce = stopOptions.force === true;
    const timeoutMs = stopOptions.timeoutMs || PROCESS_EXIT_TIMEOUT_MS;

    // Idempotent: already stopped
    if (record.state === BrowserInstanceState.STOPPED) {
      return {
        browserInstanceId,
        profileId,
        state: BrowserInstanceState.STOPPED,
        stoppedAt: record.stoppedAt,
      };
    }

    // Already stopping — return current state (idempotent)
    if (record.state === BrowserInstanceState.STOPPING) {
      return {
        browserInstanceId,
        profileId,
        state: BrowserInstanceState.STOPPING,
      };
    }

    this.registry.markStopping(browserInstanceId);

    const monitored = this.monitoredProcesses.get(browserInstanceId);
    if (monitored && monitored.child && monitored.child.pid) {
      await this._gracefulClose(monitored.child, profileId, timeoutMs, isForce);
    }

    this.registry.markStopped(browserInstanceId);

    // Capture stoppedAt BEFORE cleanup removes the record
    const stoppedAt = this.registry.getInstance(browserInstanceId).stoppedAt;

    const result = {
      browserInstanceId,
      profileId,
      state: BrowserInstanceState.STOPPED,
      stoppedAt,
    };

    // Cache terminal result (bounded) for idempotent repeated stop
    this._cacheTerminalResult(browserInstanceId, result);

    this._cleanupMonitored(browserInstanceId);

    return result;
  }

  /**
   * {@inheritdoc}
   */
  async getStatus(browserInstanceId) {
    const record = this.registry.getInstance(browserInstanceId);
    return this._toRuntimeStatus(record);
  }

  /**
   * {@inheritdoc}
   */
  async getCdpEndpoint(browserInstanceId) {
    const record = this.registry.getInstance(browserInstanceId);
    if (record.state !== BrowserInstanceState.RUNNING) {
      throw new InstanceNotFoundError(browserInstanceId);
    }
    return record.cdpEndpoint;
  }

  /**
   * {@inheritdoc}
   */
  async getStreamTarget(browserInstanceId) {
    const record = this.registry.getInstance(browserInstanceId);
    if (record.state !== BrowserInstanceState.RUNNING) {
      throw new InstanceNotFoundError(browserInstanceId);
    }
    // Temporary runtime — noVNC/stream target not available
    return record.streamTarget || null;
  }

  /**
   * Idempotent cleanup for active, terminal and already-cleaned instances.
   * Active instances are stopped first (scoped); terminal cache entry is
   * removed so post-cleanup stop has defined behavior (InstanceNotFoundError).
   * {@inheritdoc}
   */
  async cleanup(browserInstanceId) {
    // If record doesn't exist (already cleaned up), that's fine — idempotent
    if (!this.registry.hasInstance(browserInstanceId)) {
      this.terminalResults.delete(browserInstanceId);
      return { cleaned: true };
    }

    const record = this.registry.getInstance(browserInstanceId);
    if (record.state === BrowserInstanceState.RUNNING
      || record.state === BrowserInstanceState.STARTING
      || record.state === BrowserInstanceState.STOPPING) {
      // Must stop first (scoped to this instance)
      await this.stop(browserInstanceId);
    } else {
      // Terminal record still present (STOPPED/FAILED): release scoped resources.
      this._cleanupMonitored(browserInstanceId);
    }
    // Remove terminal result cache — post-cleanup stop is a defined miss.
    this.terminalResults.delete(browserInstanceId);
    return { cleaned: true };
  }

  /**
   * {@inheritdoc}
   */
  async reconcile() {
    // On startup, we don't have persistent OS-process recovery.
    // In-memory registry starts empty — no reconciliation needed.
    // Profile projection reset is handled at DB layer.
    return { resetCount: 0 };
  }

  /**
   * Perform bounded coordinated shutdown.
   * Blocks new starts, takes a snapshot of managed instances, performs scoped
   * stop for each, emits an explicit shutdown terminal event per instance
   * BEFORE destroying identity records, then clears registry/timer/cache.
   * The lifecycle layer also applies explicit stopped transitions for each
   * returned detail; duplicate notifications are safe (idempotent helper).
   * Single-flight: parallel calls share one promise.
   * @returns {Promise<{stopped: number, details: Array<{browserInstanceId: string, profileId: string}>}>}
   */
  async coordinatedShutdown() {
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
        this._stopHealthCheck();
        return { stopped: 0, details: [] };
      }

      const closePromises = managed.map(async (record) => {
        const { browserInstanceId, profileId } = record;
        const monitored = this.monitoredProcesses.get(browserInstanceId);
        if (monitored && monitored.child && monitored.child.pid) {
          try {
            await this._gracefulClose(monitored.child, profileId, PROCESS_EXIT_TIMEOUT_MS, false);
          } catch {
            // Best effort — ignore errors during shutdown
          }
        }
        if (this.registry.hasInstance(browserInstanceId)) {
          try {
            this.registry.markStopped(browserInstanceId);
          } catch {
            // already removed — ignore
          }
        }
        // Explicit shutdown terminal event BEFORE identity record is destroyed.
        if (this.onTerminalEvent) {
          try {
            this.onTerminalEvent({
              type: TerminalEventType.SHUTDOWN,
              browserInstanceId,
              profileId,
              state: BrowserInstanceState.STOPPED,
              reason: 'Runtime shutdown',
            });
          } catch {
            // Event handler must never break shutdown
          }
        }
        this._cleanupListeners(browserInstanceId);
        if (this.registry.hasInstance(browserInstanceId)) {
          this.registry.removeInstance(browserInstanceId);
        }
      });

      await Promise.allSettled(closePromises);
      this.registry.clear();
      this.terminalResults.clear();
      this._stopHealthCheck();

      return { stopped: managed.length, details };
    })();

    return this.shutdownPromise;
  }

  /**
   * Check if runtime is shutting down.
   * @returns {boolean}
   */
  isShuttingDown() {
    return this.shuttingDown;
  }

  // --- Internal methods ---

  async _spawnWithCdp({
    browserPath,
    args,
    profileId,
    browserInstanceId,
    profileLogger,
    logQueries,
    maxRetries,
    retryDelayMs,
    cdpReadyTimeoutMs,
  }) {
    let attempt = 0;
    let child = null;
    let cdpPort = null;
    let cdpTimeoutTimer = null;
    let settled = false;
    let stderrBuffer = '';

    const removeListeners = (c) => {
      if (!c) return;
      c.removeAllListeners('error');
      c.removeAllListeners('exit');
      c.stderr?.removeAllListeners('data');
    };

    const cleanupFailed = () => {
      if (cdpTimeoutTimer) {
        clearTimeout(cdpTimeoutTimer);
        cdpTimeoutTimer = null;
      }
      if (child && child.pid) {
        try {
          kill(child.pid, 'SIGKILL', () => {});
        } catch {
          // already dead
        }
      }
      if (child) {
        removeListeners(child);
        child = null;
      }
      this.registry.markFailed(browserInstanceId, 'SPAWN_FAILED', 'Cleaned up failed child');
    };

    return new Promise((resolve, reject) => {
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanupFailed();
        reject(err);
      };

      const succeed = () => {
        if (settled) return;
        settled = true;
        if (cdpTimeoutTimer) {
          clearTimeout(cdpTimeoutTimer);
          cdpTimeoutTimer = null;
        }
        removeListeners(child);
        resolve({ child, cdpPort });
      };

      const onChildError = (err) => {
        if (settled) return;
        const isAddressInUse = err && err.message && err.message.includes('ERR_ADDRESS_IN_USE');
        if (isAddressInUse && attempt < maxRetries) {
          attempt++;
          logQueries?.add(profileId, 'warn', `ERR_ADDRESS_IN_USE, attempt ${attempt}/${maxRetries}`);
          cleanupFailed();
          setTimeout(spawnAttempt, retryDelayMs);
          return;
        }
        fail(new Error(`Browser start error: ${err.message}`));
      };

      const onChildExit = (code, signal) => {
        if (settled) return;
        const info = code !== null ? `code=${code}` : `signal=${signal}`;
        fail(new Error(`Browser exited before CDP ready (${info})`));
      };

      const onStderrData = (currentChild) => (data) => {
        if (currentChild !== child) return;
        const chunk = data.toString();
        stderrBuffer += chunk;
        const match = stderrBuffer.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);
        if (match) {
          cdpPort = parseInt(match[1], 10);
          logQueries?.add(profileId, 'info', `CDP port detected: ${cdpPort}`);
          succeed();
        }
      };

      const spawnAttempt = () => {
        if (settled) return;
        try {
          child = spawn(browserPath, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (err) {
          const isAddressInUse = err.message && err.message.includes('ERR_ADDRESS_IN_USE');
          if (isAddressInUse && attempt < maxRetries) {
            attempt++;
            logQueries?.add(profileId, 'warn', `ERR_ADDRESS_IN_USE, attempt ${attempt}/${maxRetries}`);
            setTimeout(spawnAttempt, retryDelayMs);
            return;
          }
          fail(new Error(`Browser spawn failed: ${err.message}`));
          return;
        }

        child.on('error', onChildError);
        child.on('exit', onChildExit);
        child.stderr.on('data', onStderrData(child));

        cdpTimeoutTimer = setTimeout(() => {
          fail(new Error('CDP port timeout'));
        }, cdpReadyTimeoutMs);
      };

      spawnAttempt();
    });
  }

  async _gracefulClose(child, profileId, timeoutMs, isForce) {
    if (!child || !child.pid) return;

    const pid = child.pid;

    if (!this._isProcessAlive(pid)) return;

    // 1. Try CDP Browser.close if we have the endpoint
    const monitored = Array.from(this.monitoredProcesses.entries()).find(
      ([, m]) => m.child === child
    );
    if (monitored) {
      const [browserInstanceId] = monitored;
      const record = this.registry.getInstance(browserInstanceId);
      if (record.cdpEndpoint) {
        try {
          await this._sendCdpBrowserClose(record.cdpEndpoint);
        } catch {
          // CDP may already be gone — non-fatal
        }
      }
    }

    if (isForce) {
      // Force mode: SIGKILL immediately
      await this._sendSignal(pid, 'SIGKILL', profileId);
      return;
    }

    // 2. Wait for natural exit
    const exited = await this._waitForExit(child, timeoutMs);
    if (exited) return;

    // 3. Graceful signal
    await this._sendSignal(pid, 'SIGTERM', profileId);
    const exitedAfterTerm = await this._waitForExit(child, SIGNAL_FALLBACK_TIMEOUT_MS);
    if (exitedAfterTerm) return;

    // 4. Force kill
    await this._sendSignal(pid, 'SIGKILL', profileId);
  }

  async _sendCdpBrowserClose(cdpEndpoint) {
    if (!this.cdpClient) return;
    const wsUrl = await this.cdpClient.discoverWsUrlFromEndpoint
      ? this.cdpClient.discoverWsUrlFromEndpoint(cdpEndpoint)
      : this.cdpClient.discoverWsUrl(parseInt(new URL(cdpEndpoint).port, 10));
    const ws = await this.cdpClient.connect(wsUrl, { timeout: CDP_CLOSE_TIMEOUT_MS });
    try {
      this.cdpClient.send(ws, 'Browser.close');
    } finally {
      try { ws.close(); } catch { /* ignore */ }
    }
  }

  _sendSignal(pid, signal, profileId) {
    return new Promise((resolve) => {
      kill(pid, signal, (err) => {
        if (err) {
          // Process may already be dead — non-fatal
        }
        resolve();
      });
    });
  }

  _waitForExit(child, timeoutMs) {
    return new Promise((resolve) => {
      if (!child || !child.pid || !this._isProcessAlive(child.pid)) {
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
      child.once('exit', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(true);
        }
      });
    });
  }

  _isProcessAlive(pid) {
    if (!pid || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return e.code === 'EPERM';
    }
  }

  _startHealthCheck() {
    if (this.healthCheckTimer) return;
    this.healthCheckTimer = setInterval(() => {
      for (const [browserInstanceId, monitored] of this.monitoredProcesses.entries()) {
        if (monitored.child && monitored.child.pid && !this._isProcessAlive(monitored.child.pid)) {
          const record = this.registry.getInstance(browserInstanceId);
          this._handleUnexpectedExit(
            browserInstanceId,
            record.profileId,
            null,
            'health-check',
            null,
            console,
          );
        }
      }
      if (this.monitoredProcesses.size === 0) {
        this._stopHealthCheck();
      }
    }, HEALTH_CHECK_INTERVAL_MS);
    this.healthCheckTimer.unref();
  }

  _stopHealthCheck() {
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
      this.healthCheckTimer = null;
    }
  }

  _handleUnexpectedError(browserInstanceId, profileId, err, logQueries, profileLogger) {
    if (this.registry.hasInstance(browserInstanceId)) {
      try {
        this.registry.markFailed(browserInstanceId, 'PROCESS_ERROR', err.message);
      } catch {
        // already removed — ignore
      }
    }

    const safeReason = 'Browser process error';
    // Cache terminal result BEFORE cleanup (bounded, for idempotent repeated stop)
    this._cacheTerminalResult(browserInstanceId, {
      browserInstanceId,
      profileId,
      state: BrowserInstanceState.FAILED,
      failure: { code: 'PROCESS_ERROR', message: err.message },
    });

    logQueries?.add(profileId, 'error', `Browser process error: ${err.message}`);
    profileLogger?.error({ profileId, error: err.message }, 'Browser process error');

    // Notify lifecycle service for DB projection sync BEFORE cleanup removes record
    // so the handler can prove event identity against the active registry record.
    if (this.onTerminalEvent) {
      try {
        this.onTerminalEvent({
          type: TerminalEventType.UNEXPECTED_ERROR,
          browserInstanceId,
          profileId,
          state: BrowserInstanceState.FAILED,
          reason: safeReason,
        });
      } catch {
        // handler failures must not break runtime cleanup
      }
    }

    this._cleanupMonitored(browserInstanceId);
  }

  _handleUnexpectedExit(browserInstanceId, profileId, code, signal, logQueries, profileLogger) {
    if (!this.registry.hasInstance(browserInstanceId)) {
      return;
    }

    const record = this.registry.getInstance(browserInstanceId);

    if (record.state === BrowserInstanceState.STOPPING) {
      // Expected exit during normal stop — only remove listeners, leave record for stop()
      this._cleanupListeners(browserInstanceId);
      return;
    }

    if (record.state !== BrowserInstanceState.STOPPED && record.state !== BrowserInstanceState.FAILED) {
      this.registry.markFailed(browserInstanceId, 'UNEXPECTED_EXIT', code !== null ? `code=${code}` : `signal=${signal}`);
      logQueries?.add(profileId, 'warn', `Browser process exited unexpectedly (${code !== null ? `code=${code}` : `signal=${signal}`})`);
      profileLogger?.warn({ profileId }, 'Browser process exited unexpectedly');

      const safeReason = code !== null ? `Process exited (code=${code})` : `Process exited (signal=${signal})`;
      // Cache BEFORE cleanup so repeated stop is stable; notify BEFORE cleanup
      // so the handler can prove identity against the active record.
      this._cacheTerminalResult(browserInstanceId, {
        browserInstanceId,
        profileId,
        state: BrowserInstanceState.FAILED,
        failure: { code: 'UNEXPECTED_EXIT', message: safeReason },
      });

      // Notify lifecycle service for DB projection sync
      if (this.onTerminalEvent) {
        try {
          this.onTerminalEvent({
            type: TerminalEventType.UNEXPECTED_EXIT,
            browserInstanceId,
            profileId,
            state: BrowserInstanceState.FAILED,
            reason: safeReason,
            code: code ?? null,
            signal: signal ?? null,
          });
        } catch {
          // ignore handler errors
        }
      }
    } else {
      this._cacheTerminalResult(browserInstanceId, {
        browserInstanceId,
        profileId,
        state: record.state,
      });
    }
    this._cleanupMonitored(browserInstanceId);
  }

  _cleanupListeners(browserInstanceId) {
    const monitored = this.monitoredProcesses.get(browserInstanceId);
    if (monitored) {
      const { child, onError, onExit } = monitored;
      if (child) {
        child.removeListener('error', onError);
        child.removeListener('exit', onExit);
      }
      this.monitoredProcesses.delete(browserInstanceId);
    }
  }

  _cleanupMonitored(browserInstanceId) {
    const monitored = this.monitoredProcesses.get(browserInstanceId);
    if (monitored) {
      const { child, onError, onExit } = monitored;
      if (child) {
        child.removeListener('error', onError);
        child.removeListener('exit', onExit);
      }
      this.monitoredProcesses.delete(browserInstanceId);
    }
    this.registry.removeInstance(browserInstanceId);
  }

  _toRuntimeStatus(record) {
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
}

module.exports = { CurrentProcessBrowserRuntime, MAX_TERMINAL_RESULTS };
