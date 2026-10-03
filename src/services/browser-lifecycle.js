'use strict';

const {
  BrowserRuntime,
  BrowserInstanceState,
  RuntimeErrorCode,
  ProfileNotFoundError,
  ProfileBusyError,
  ProfileDirNotFoundError,
  BrowserNotInstalledError,
  BrowserStartFailedError,
  RuntimeShuttingDownError,
} = require('../runtime/browser-runtime');
const { getDatabase, createProfileQueries, createProxyQueries, createLogQueries, createBrowserLifecycleQueries } = require('../db');
const { getBrowserDataDir, getExtensionsFromProfileDir } = require('../core/profile-path');
const crypto = require('crypto');

function safeFailureForStart(err) {
  const code = (err && (err.code || err.name)) || '';
  if (code === 'PROFILE_DIR_NOT_FOUND' || code === 'ProfileDirNotFoundError'
    || code === 'BROWSER_NOT_INSTALLED' || code === 'BrowserNotInstalledError') {
    return { code: 'BROWSER_START_REJECTED', message: 'Browser launch configuration is invalid' };
  }
  return { code: 'BROWSER_START_FAILED', message: 'Browser failed to start' };
}

// Server-owned bounded CDP readiness budget (WMM-20260930-03 §4.2).
// Measured on the approved Linux Docker host with fresh no-cache images:
// 10 independent fresh first-start samples gave min 3303ms, max 20280ms
// (9 ready, 1 bounded BROWSER_START_FAILED under the prior 15s budget).
// Formula: ceil(observed_max_s) + safety_margin_s = ceil(20.28) + 5 = 26s.
// 26s is strictly above the observed maximum, carries an explicit 5s jitter
// margin, stays below the control-plane gateway start bound (45s) and stays
// consistent with the automation fixture timeout (30s, sequential phase
// after browser start). Lifecycle-owned only; never client input and never
// overridden by scripts.
const BROWSER_CDP_READY_TIMEOUT_MS = 26000;

// Process-wide concurrency guards (module state is shared by every service
// instance in this runtime process; per-instance maps would not serialize
// concurrent HTTP requests, which each build their own service).
//
// - profileChains: serializes Start/Stop for one profile in-process; the
//   SQLite lease PK remains the authoritative cross-process guard.
// - runtimeStartQueue: serializes runtime.start() calls process-wide. The
//   runtime allocator probes OS state asynchronously and reserves only
//   afterwards (probe-then-add), so two interleaved allocations can hand
//   out the same display/port; the loser then dies with a generic
//   early-exit that the collision detector cannot recognize (no retry).
//   Serializing the launch window removes the duplicate-allocation class
//   without touching the runtime. Stops never allocate and stay outside
//   this lock (idempotent concurrent stops are required). Lock order is
//   always profile -> runtime-start, never the reverse, so no cycle exists.
const profileChains = new Map();
let runtimeStartQueue = Promise.resolve();

function chainOn(previous, fn) {
  let release = null;
  const current = new Promise((resolve) => { release = resolve; });
  const chained = previous.catch(() => {}).then(() => fn()).finally(() => {
    release();
  });
  return { chained, current, release };
}

function withProfileLock(profileId, fn) {
  const prev = profileChains.get(profileId) || Promise.resolve();
  const { chained, current } = chainOn(prev, fn);
  profileChains.set(profileId, current);
  const done = chained.finally(() => {
    if (profileChains.get(profileId) === current) {
      profileChains.delete(profileId);
    }
  });
  return done;
}

function withRuntimeStartLock(fn) {
  const prev = runtimeStartQueue;
  const { chained, current } = chainOn(prev, fn);
  runtimeStartQueue = current;
  return chained;
}
const { logger, createProfileLogger } = require('../logger');
const { broadcastStatus } = require('../core/websocket');
const { checkProxy, rotateProxy, getTimezoneByIp } = require('../proxy');
const fs = require('fs');
const path = require('path');

/**
 * Browser lifecycle application service.
 * Coordinates start/stop/status/cleanup and post-start actions.
 * Express-independent: receives all dependencies via method parameters.
 */
class BrowserLifecycleService {
  /**
   * @param {Object} deps
   * @param {BrowserRuntime} deps.runtime - BrowserRuntime implementation
   * @param {Object} [deps.cdpClient] - CDP client module
   * @param {Object} [deps.extensionsApi] - Extensions API module
   * @param {Object} [deps.cookieInject] - Cookie inject module
   * @param {Object} [deps.profileTabs] - Profile tabs module
   * @param {Object} [deps.db] - Injected database (tests)
   * @param {Object} [deps.profileQueries] - Injected profile queries (tests)
   * @param {Object} [deps.logQueries] - Injected log queries (tests)
   * @param {Function} [deps.broadcaster] - Injected broadcastStatus(profileId, status) (tests)
   * @param {Object} [deps.serviceLogger] - Injected logger with info/warn/error (tests)
   */
  constructor(deps = {}) {
    if (!deps.runtime) {
      throw new Error('BrowserLifecycleService requires a runtime');
    }
    this.runtime = deps.runtime;
    this.cdpClient = deps.cdpClient || null;
    this.extensionCatalogue = deps.extensionCatalogue || null;
    this.cookieInject = deps.cookieInject || null;
    this.profileTabs = deps.profileTabs || null;
    this._injectedDb = deps.db || null;
    this._injectedProfileQueries = deps.profileQueries || null;
    this._injectedLogQueries = deps.logQueries || null;
    this._injectedProxyQueries = deps.proxyQueries || null;
    this._broadcaster = deps.broadcaster || null;
    this._serviceLogger = deps.serviceLogger || null;
    this._injectedLifecycleQueries = deps.lifecycleQueries || null;
  }

  _resolveLifecycleQueries() {
    if (this._injectedLifecycleQueries) return this._injectedLifecycleQueries;
    try {
      const db = this._injectedDb || getDatabase();
      try {
        require('../db/browser-instances').ensureTables(db);
      } catch { /* table may already exist */ }
      return createBrowserLifecycleQueries(db);
    } catch {
      return null;
    }
  }

  _withProfileLock(profileId, fn) {
    return withProfileLock(profileId, fn);
  }

  _withRuntimeStartLock(fn) {
    return withRuntimeStartLock(fn);
  }

  _resolveQueries() {
    if (this._injectedProfileQueries && this._injectedLogQueries) {
      return { profileQueries: this._injectedProfileQueries, logQueries: this._injectedLogQueries };
    }
    const db = this._injectedDb || getDatabase();
    return {
      profileQueries: createProfileQueries(db),
      logQueries: createLogQueries(db),
    };
  }

  _emitStatus(profileId, status) {
    if (this._broadcaster) {
      this._broadcaster(profileId, status);
      return;
    }
    broadcastStatus(profileId, status);
  }

  _serviceLog(level, obj, msg) {
    if (this._serviceLogger && typeof this._serviceLogger[level] === 'function') {
      this._serviceLogger[level](obj, msg);
      return;
    }
    const profileLogger = (obj && obj.profileId)
      ? createProfileLogger(obj.profileId)
      : logger;
    if (profileLogger && typeof profileLogger[level] === 'function') {
      profileLogger[level](obj, msg);
    }
  }

  /**
   * Single owner of every DB/event transition to stopped.
   * Used by start failure, unexpected terminal events, normal stop and shutdown.
   * Identity-safe: a late/foreign event whose browserInstanceId does not match
   * the current active registry record for the profile is logged as stale and
   * performs no DB/event mutation. Duplicate notifications are safe: an
   * already-stopped profile produces no second broadcast.
   * Never writes PID/CDP/VNC/argv/paths/credentials to events or logs.
   * @param {Object} event - {type, browserInstanceId?, profileId}
   * @returns {{transitioned?: boolean, stale?: boolean, alreadyStopped?: boolean, notFound?: boolean}}
   */
  transitionProfileToStopped(event = {}) {
    const { browserInstanceId = null, profileId, type = 'unknown' } = event;
    if (!profileId) {
      return { notFound: true };
    }
    const { profileQueries, logQueries } = this._resolveQueries();

    // Identity guard: prove the event belongs to the current managed instance.
    // PID is never used for identity.
    if (browserInstanceId && this.runtime && typeof this.runtime.getRegistry === 'function') {
      try {
        const active = this.runtime.getRegistry().findActiveByProfileId(profileId);
        if (active && active.browserInstanceId !== browserInstanceId) {
          this._serviceLog('warn', { profileId, terminalType: type }, 'Stale terminal event ignored');
          try {
            logQueries.add(profileId, 'warn', `Stale terminal event ignored (${type})`);
          } catch { /* ignore */ }
          return { stale: true };
        }
      } catch { /* registry unavailable — fall through to DB guard */ }
    }

    let profile = null;
    try {
      profile = profileQueries.getById(profileId);
    } catch {
      return { notFound: true };
    }
    if (!profile) {
      return { notFound: true };
    }
    if (profile.status === 'stopped') {
      return { alreadyStopped: true };
    }

    profileQueries.updateStatus(profileId, 'stopped');
    profileQueries.updatePid(profileId, null);
    // Durable terminal settlement: crash/shutdown paths converge here.
    // Stopped for orderly types, failed for unexpected terminal events.
    try {
      const lc = this._resolveLifecycleQueries();
      if (lc && browserInstanceId) {
        const terminal = (type === 'unexpected_error' || type === 'unexpected_exit') ? 'failed' : 'stopped';
        lc.settleTerminal(browserInstanceId, terminal === 'failed'
          ? { state: 'failed', failureCode: 'BROWSER_START_FAILED', failureMessage: 'Browser terminated unexpectedly' }
          : { state: 'stopped' });
      } else if (lc && !browserInstanceId) {
        const active = lc.getActiveForProfile(profileId);
        if (active) {
          lc.settleTerminal(active.browser_instance_id,
            (type === 'unexpected_error' || type === 'unexpected_exit')
              ? { state: 'failed', failureCode: 'BROWSER_START_FAILED', failureMessage: 'Browser terminated unexpectedly' }
              : { state: 'stopped' });
        }
      }
    } catch { /* durable settlement is best effort here */ }
    // Safe event: status only, no PID/CDP/VNC/argv/path/stack.
    this._emitStatus(profileId, 'stopped');
    try {
      logQueries.add(profileId, 'info', `Profile stopped (${type})`);
    } catch { /* ignore */ }
    this._serviceLog('info', { profileId, terminalType: type }, 'Profile projection transitioned to stopped');
    return { transitioned: true };
  }

  /**
   * Reset profile projection to stopped and emit status event.
   * Used for start-failure and terminal-event transitions.
   * @param {string} profileId
   * @param {Object} profileLogger
   * @param {Object} logQueries
   */
  _resetProjectionToStopped(profileId, profileLogger, logQueries) {
    // Delegate to the single identity-safe helper. Extra logger args are kept
    // for backward compatibility but the helper owns DB/event transitions.
    void profileLogger;
    void logQueries;
    return this.transitionProfileToStopped({ type: 'start_failure', profileId });
  }

  /**
   * Start a browser instance for a profile.
   * @param {Object} context
   * @param {string} context.profileId
   * @param {string} [context.ownerType='manual']
   * @param {string} [context.ownerId]
   * @param {Object} [context.body] - Request body (run_id, wallet_setup)
   * @param {Object} [context.query] - Request query (run_id)
   * @param {number} [context.mmPort] - HTTP server port for profile-info tab
   * @returns {Promise<{status: string, profile_id: string, browser_instance_id: string}>}
   */
  async start(context) {
    if (!context || !context.profileId) {
      const { ProfileNotFoundError: PNF } = require('../runtime/browser-runtime');
      throw new PNF('unknown');
    }
    // Fast path: a conflicting/retried Start returns PROFILE_BUSY
    // immediately, without spawning, allocating or touching the lease.
    // The authoritative recheck + atomic acquire happen inside the lock;
    // the SQLite lease PK backs both.
    try {
      const lcFast = this._resolveLifecycleQueries();
      const lease = lcFast && lcFast.getLease(context.profileId);
      if (lease && !(context.preReserved === true
        && lease.owner_type === context.ownerType
        && lease.owner_id === context.ownerId
        && lease.browser_instance_id === context.browserInstanceId)) {
        const { ProfileBusyError: PBE } = require('../runtime/browser-runtime');
        throw new PBE(context.profileId);
      }
    } catch (err) {
      if (err && (err.code === 'PROFILE_BUSY' || err.name === 'ProfileBusyError')) throw err;
      // Lookup unavailable — fall through to the locked path.
    }
    return this._withProfileLock(context.profileId, () => this._startDurable(context));
  }

  async _startDurable(context) {
    const { profileId } = context;
    const ownerType = context.ownerType || 'manual';
    const body = context.body || {};
    const query = context.query || {};
    const runId = body.run_id || query.run_id || null;
    const walletSetup = body.wallet_setup === true;
    const mmPort = context.mmPort || null;

    const hasInjectedQueries = !!(this._injectedProfileQueries && this._injectedLogQueries);
    const db = hasInjectedQueries ? (this._injectedDb || null) : getDatabase();
    const resolved = this._resolveQueries();
    const profileQueries = resolved.profileQueries;
    const logQueries = resolved.logQueries;
    let proxyQueries = this._injectedProxyQueries || null;
    if (!proxyQueries) {
      try {
        proxyQueries = createProxyQueries(db || getDatabase());
      } catch {
        proxyQueries = { getById: () => null, updateLastIp: () => {} };
      }
    }
    const profile = profileQueries.getById(profileId);
    const profileLogger = this._serviceLogger || createProfileLogger(profileId);

    if (!profile) {
      throw new ProfileNotFoundError(profileId);
    }

    if (profile.status === 'running' || profile.status === 'starting') {
      throw new ProfileBusyError(profileId);
    }

    // Durable manual lease (WMM-20260922-03 §4): one DB transaction validates
    // local ownership, creates the starting instance and acquires the lease
    // BEFORE any spawn/allocator work. A conflicting lease (including an
    // automation-shaped fixture) yields 409 PROFILE_BUSY with no side effect.
    const lc = this._resolveLifecycleQueries();
    const ownerId = typeof context.ownerId === 'string' && context.ownerId.length > 0
      ? context.ownerId.slice(0, 200)
      : `manual:${crypto.randomUUID()}`;
    const durableInstanceId = context.browserInstanceId || crypto.randomUUID();
    const preReserved = context.preReserved === true;
    let durable = preReserved;
    const failDurable = (err) => {
      if (durable && lc) {
        try {
          const safe = safeFailureForStart(err);
          lc.settleTerminal(durableInstanceId, { state: 'failed', failureCode: safe.code, failureMessage: safe.message });
        } catch { /* ignore */ }
      }
      durable = false;
    };
    if (lc && preReserved) {
      const lease = lc.getLease(profileId);
      if (!lease || lease.owner_type !== ownerType || lease.owner_id !== ownerId
        || lease.browser_instance_id !== durableInstanceId) {
        throw new ProfileBusyError(profileId);
      }
    } else if (lc) {
      const existingLease = lc.getLease(profileId);
      if (existingLease) {
        throw new ProfileBusyError(profileId);
      }
      try {
        const registry = this.runtime && typeof this.runtime.getRegistry === 'function'
          ? this.runtime.getRegistry()
          : null;
        const activeRecord = registry ? registry.findActiveByProfileId(profileId) : null;
        if (activeRecord) {
          throw new ProfileBusyError(profileId);
        }
      } catch (err) {
        if (err && (err.code === 'PROFILE_BUSY' || err.name === 'ProfileBusyError')) throw err;
        // Registry unavailable — fall through to DB guard.
      }
      try {
        lc.acquire(profileId, { ownerType, ownerId, browserInstanceId: durableInstanceId, runtimeType: 'LocalXvfbRuntime' });
        durable = true;
      } catch (err) {
        if (err && (err.code === 'PROFILE_BUSY' || err.name === 'ProfileBusyError')) throw err;
        throw new ProfileBusyError(profileId);
      }
    }

    // Proxy check
    if (profile.proxy_id) {
      const proxy = proxyQueries.getById(profile.proxy_id);
      if (proxy) {
        if (proxy.proxy_rotation_url) {
          try {
            await rotateProxy(proxy.proxy_rotation_url);
            await new Promise(resolve => setTimeout(resolve, 3000));
            logQueries.add(profileId, 'info', 'Ротация прокси выполнена');
          } catch (err) {
            if (durable && lc) {
              try { lc.settleTerminal(durableInstanceId, { state: 'failed', failureCode: 'BROWSER_START_FAILED', failureMessage: 'Browser failed to start' }); } catch { /* ignore */ }
              durable = false;
            }
            this._resetProjectionToStopped(profileId, profileLogger, logQueries);
            logQueries.add(profileId, 'error', 'Ошибка ротации прокси', { error: err.message });
            throw new BrowserStartFailedError(`Ошибка ротации прокси: ${err.message}`, err);
          }
        }

        // WMM-20260926-02 rev3: the owner proxy pair from the same runtime
        // SQLite is passed to the internal check only. Values never reach
        // logs: the failure record below carries a static message.
        const checkResult = await checkProxy({
          type: proxy.type,
          host: proxy.host,
          port: proxy.port,
          username: proxy.username,
          password: proxy.password,
        });

        if (!checkResult.ok) {
          if (durable && lc) {
            try { lc.settleTerminal(durableInstanceId, { state: 'failed', failureCode: 'BROWSER_START_FAILED', failureMessage: 'Browser failed to start' }); } catch { /* ignore */ }
            durable = false;
          }
          this._resetProjectionToStopped(profileId, profileLogger, logQueries);
          logQueries.add(profileId, 'error', 'Прокси недоступен', { error: checkResult.error });
          throw new BrowserStartFailedError('Прокси недоступен');
        }

        proxyQueries.updateLastIp(profile.proxy_id, checkResult.ip);
        if (checkResult.detectedType && checkResult.detectedType !== proxy.type && db) {
          db.prepare('UPDATE proxies SET type = ? WHERE id = ?').run(checkResult.detectedType, profile.proxy_id);
        }
        logQueries.add(profileId, 'info', `Прокси проверен, IP: ${checkResult.ip}`);
      }
    }

    // GeoIP timezone
    let timezone = profile.timezone || 'Asia/Bishkek';
    if (profile.proxy_id) {
      const proxyForGeoip = proxyQueries.getById(profile.proxy_id);
      if (proxyForGeoip && proxyForGeoip.last_ip) {
        try {
          const geoResult = await getTimezoneByIp(proxyForGeoip.last_ip);
          if (geoResult.ok && geoResult.timezone) {
            timezone = geoResult.timezone;
            profileLogger.info({ profileId, timezone, ip: proxyForGeoip.last_ip }, 'Timezone определён по GeoIP');
            logQueries.add(profileId, 'info', `GeoIP timezone: ${timezone}`);
          }
        } catch (err) {
          profileLogger.warn({ profileId, error: err.message }, 'GeoIP timezone detection failed');
        }
      }
    }

    const userDataDir = getBrowserDataDir(profile);

    if (profile.profile_path && !fs.existsSync(userDataDir)) {
      if (durable && lc) {
        try { lc.settleTerminal(durableInstanceId, { state: 'failed', failureCode: 'BROWSER_START_REJECTED', failureMessage: 'Browser launch configuration is invalid' }); } catch { /* ignore */ }
        durable = false;
      }
      this._resetProjectionToStopped(profileId, profileLogger, logQueries);
      logQueries.add(profileId, 'error', `Внешний профиль не найден: ${userDataDir}`);
      profileLogger.error({ profileId }, 'External profile directory not found');
      throw new ProfileDirNotFoundError(profileId);
    }

    // Build args
    const args = await this._buildArgs(profile, proxyQueries, timezone, profileQueries, logQueries);

    const browserPath = await this._getBrowserPath();

    if (!browserPath || !fs.existsSync(browserPath)) {
      profileLogger.error({ profileId }, 'CloakBrowser не найден');
      if (durable && lc) {
        try { lc.settleTerminal(durableInstanceId, { state: 'failed', failureCode: 'BROWSER_START_REJECTED', failureMessage: 'Browser launch configuration is invalid' }); } catch { /* ignore */ }
        durable = false;
      }
      this._resetProjectionToStopped(profileId, profileLogger, logQueries);
      logQueries.add(profileId, 'info', 'CloakBrowser не установлен');
      throw new BrowserNotInstalledError();
    }

    // Update status to starting
    profileQueries.updateStatus(profileId, 'starting');
    broadcastStatus(profileId, 'starting');
    logQueries.add(profileId, 'info', 'Запуск профиля...');
    profileLogger.info({ profileId }, 'Начало запуска профиля');

    let browserInstanceId = durable && lc ? durableInstanceId : null;

    try {
      // Start via runtime (durable ID reused so DB and registry agree).
      // Serialized process-wide: the runtime allocator probes OS state
      // asynchronously and reserves only afterwards, so interleaved
      // allocations can hand out the same display/port (the loser then
      // dies with a generic early exit the collision detector cannot
      // recognize, hence no retry). Stops never allocate and stay outside.
      const startResult = await this._withRuntimeStartLock(() => this.runtime.start({
        profileId,
        browserPath,
        args,
        ownerType,
        ownerId,
        browserInstanceId: durable && lc ? durableInstanceId : undefined,
        maxRetries: 3,
        retryDelayMs: 2000,
        cdpReadyTimeoutMs: BROWSER_CDP_READY_TIMEOUT_MS,
        loggers: { profileLogger, logQueries },
      }));

      browserInstanceId = startResult.browserInstanceId;

      // Update DB projection + durable running (lease acquiring -> active).
      if (lc) {
        try { lc.markRunning(browserInstanceId); } catch { /* ignore */ }
        durable = false;
      }
      profileQueries.updateStatus(profileId, 'running');
      broadcastStatus(profileId, 'running');
      logQueries.add(profileId, 'info', 'Браузер запущен');

      // Post-start actions
      try {
        const cdpEndpoint = await this.runtime.getCdpEndpoint(browserInstanceId);
        const cdpPort = parseInt(new URL(cdpEndpoint).port, 10);

        // Apply cookies
        await this._applyProfileCookies(profileId, cdpPort, profileLogger, logQueries);

        // Load extensions
        await this._loadExtensionsViaCDP(profileId, runId, profile, cdpPort, profileLogger, logQueries);

        // Manual autologin (only for manual start without run_id)
        if (!runId && !walletSetup) {
          await this._runManualAutologin(profileId, profile, cdpPort, profileLogger, logQueries);
        }

        // Profile info tab
        if (mmPort) {
          await this._openProfileInfoTab(profileId, cdpPort, mmPort, profileLogger, logQueries);
        }
      } catch (err) {
        // Post-start errors don't stop the browser — log and continue
        profileLogger.warn({ profileId, error: err.message }, 'Post-start action failed (non-fatal)');
      }

      return {
        status: 'success',
        profile_id: profileId,
        browser_instance_id: browserInstanceId,
      };
    } catch (err) {
      // runtime.start() failed AFTER we set state to 'starting'.
      // Reverse-order scoped cleanup is owned by the runtime chain; here we
      // best-effort release any half-created registry record, write the
      // durable failed row, release the lease and reset the projection.
      // Profile data is preserved; a later Start is permitted.
      if (browserInstanceId) {
        try {
          if (this.runtime && typeof this.runtime.cleanup === 'function') {
            await this.runtime.cleanup(browserInstanceId);
          }
        } catch { /* scoped best effort */ }
      }
      if (lc && (durable || browserInstanceId)) {
        try {
          const safe = safeFailureForStart(err);
          const id = browserInstanceId || durableInstanceId;
          lc.settleTerminal(id, { state: 'failed', failureCode: safe.code, failureMessage: safe.message });
        } catch { /* ignore */ }
        durable = false;
      }
      try { failDurable(err); } catch { /* ignore */ }
      this._resetProjectionToStopped(profileId, profileLogger, logQueries);
      logQueries.add(profileId, 'error', 'Start failed');
      profileLogger.error({ profileId }, 'Runtime start failed');
      // Internal throw preserves the original error identity/message for the
      // trusted in-runtime callers and legacy router mapping. Safe stable
      // public codes/messages (BROWSER_START_REJECTED/FAILED) are assigned
      // at the narrow adapter + control-plane serializer boundary, never
      // by relaying this raw error.
      throw err;
    }
  }

  /**
   * Stop a browser instance.
   * @param {Object} context
   * @param {string} context.profileId
   * @returns {Promise<{status: string}>}
   */
  async stop(context) {
    if (!context || !context.profileId) {
      throw new ProfileNotFoundError('unknown');
    }
    return this._withProfileLock(context.profileId, () => this._stopDurable(context));
  }

  async _stopDurable(context) {
    const { profileId } = context;

    const { profileQueries } = this._resolveQueries();
    const profile = profileQueries.getById(profileId);

    if (!profile) {
      throw new ProfileNotFoundError(profileId);
    }

    const lc = this._resolveLifecycleQueries();
    const lease = lc ? lc.getLease(profileId) : null;
    // An automation run can only stop the browser instance it owns. Manual
    // callers must not stop an automation lease.
    const expectedOwner = context.expectedOwner || ((context.expectedOwnerType || context.expectedOwnerId)
      ? { ownerType: context.expectedOwnerType, ownerId: context.expectedOwnerId }
      : null);
    if (expectedOwner) {
      const owned = lease || (lc ? lc.getActiveForProfile(profileId) : null);
      if (!owned || (expectedOwner.ownerType !== undefined && owned.owner_type !== expectedOwner.ownerType)
        || (expectedOwner.ownerId !== undefined && owned.owner_id !== expectedOwner.ownerId)) {
        throw new ProfileBusyError(profileId);
      }
    } else if (lease && lease.owner_type === 'automation') {
      throw new ProfileBusyError(profileId);
    }
    let activeRecord = null;
    try {
      const registry = this.runtime.getRegistry();
      activeRecord = registry.findActiveByProfileId(profileId);
    } catch { activeRecord = null; }

    if (profile.status === 'stopped' && !lease && !activeRecord) {
      throw new ProfileBusyError(profileId); // already stopped → conflict
    }

    // Durable stopping: lease -> releasing, instance -> stopping, then scoped
    // runtime cleanup, then terminal commit + lease release in one txn.
    const targetId = (activeRecord && activeRecord.browserInstanceId)
      || (lease && lease.browser_instance_id)
      || (lc && lc.getActiveForProfile(profileId) && lc.getActiveForProfile(profileId).browser_instance_id)
      || null;
    if (lc && targetId) {
      try { lc.markStopping(targetId); } catch { /* ignore */ }
    }

    let stoppedInstanceId = targetId;
    if (activeRecord) {
      const stopResult = await this.runtime.stop(activeRecord.browserInstanceId);
      stoppedInstanceId = stopResult.browserInstanceId;
    } else if (lc && targetId) {
      // Orphaned durable record (e.g. after restart): scoped best-effort
      // cleanup of this profile's resources only; never global kill.
      try {
        if (this.runtime && typeof this.runtime.cleanup === 'function') {
          await this.runtime.cleanup(targetId);
        }
      } catch { /* ignore */ }
    }

    if (lc && stoppedInstanceId) {
      try { lc.settleTerminal(stoppedInstanceId, { state: 'stopped' }); } catch { /* ignore */ }
    } else if (lc && lease) {
      try { lc.settleTerminal(lease.browser_instance_id, { state: 'stopped' }); } catch { /* ignore */ }
      stoppedInstanceId = lease.browser_instance_id;
    }

    // Single lifecycle-owned transition (identity-safe, duplicate-safe).
    this.transitionProfileToStopped({
      type: 'normal_stop',
      browserInstanceId: stoppedInstanceId,
      profileId,
    });

    return { status: 'stopped' };
  }

  /**
   * Get status for a profile.
   * @param {Object} context
   * @param {string} context.profileId
   * @returns {Promise<{id: string, status: string, browser_instance_id: string|null}>}
   */
  async getStatus(context) {
    const { profileId } = context;

    const { profileQueries } = this._resolveQueries();
    const profile = profileQueries.getById(profileId);

    if (!profile) {
      throw new ProfileNotFoundError(profileId);
    }

    // Safe durable DTO (WMM-20260922-03 §5.2): never exposes process/display/
    // ports/CDP/VNC/websockify, paths, argv, credentials or raw errors.
    const lc = this._resolveLifecycleQueries();
    const activeRow = lc ? lc.getActiveForProfile(profileId) : null;
    if (!lc) {
      // No durable store (unit-test seam): derive from the registry only.
      let activeRecord = null;
      try {
        activeRecord = this.runtime.getRegistry().findActiveByProfileId(profileId);
      } catch { activeRecord = null; }
      if (activeRecord) {
        return {
          profile_id: profile.id,
          browser_instance_id: activeRecord.browserInstanceId,
          state: activeRecord.state === 'running' ? 'running' : 'starting',
          updated_at: new Date().toISOString(),
          id: profile.id,
          status: activeRecord.state === 'running' ? 'running' : 'starting',
        };
      }
      return {
        profile_id: profile.id,
        browser_instance_id: null,
        state: 'stopped',
        updated_at: new Date().toISOString(),
        id: profile.id,
        status: 'stopped',
      };
    }
    if (activeRow) {
      const state = activeRow.state === 'orphaned' ? 'starting'
        : ['starting', 'running', 'stopping'].includes(activeRow.state) ? activeRow.state : 'starting';
      const dto = {
        profile_id: profile.id,
        browser_instance_id: activeRow.browser_instance_id,
        state,
        updated_at: activeRow.updated_at || activeRow.started_at,
      };
      // Legacy aliases for the inherited runtime router/tests.
      dto.id = profile.id;
      dto.status = state === 'stopped' ? 'stopped' : state === 'running' ? 'running' : 'starting';
      return dto;
    }
    const latest = lc ? lc.getLatestForProfile(profileId) : null;
    if (latest && latest.state === 'failed') {
      const dto = {
        profile_id: profile.id,
        browser_instance_id: latest.browser_instance_id,
        state: 'failed',
        updated_at: latest.updated_at || latest.started_at,
        failure: { code: latest.failure_code || 'BROWSER_START_FAILED', message: 'Browser failed to start' },
      };
      // Legacy aliases for the inherited runtime router/tests.
      dto.id = profile.id;
      dto.status = 'stopped';
      return dto;
    }
    return {
      profile_id: profile.id,
      browser_instance_id: null,
      state: 'stopped',
      updated_at: profile.updated_at || new Date().toISOString(),
      // Legacy aliases for the inherited runtime router/tests.
      id: profile.id,
      status: 'stopped',
    };
  }

  /**
   * Boot/restart reconciliation (WMM-20260922-03 §4.3). Loads every
   * non-terminal instance/lease row, proves expected process ownership via
   * the runtime registry identity (never row age or bare PID), restores a
   * proven-healthy instance to running, otherwise performs recorded scoped
   * cleanup, writes a safe terminal state and releases the lease. Idempotent;
   * never uses pkill, broad scans, wildcard deletion or lock-file deletion.
   * Container recreation keeps /data and /logs, not processes.
   */
  async reconcile() {
    const lc = this._resolveLifecycleQueries();
    if (!lc) {
      return { reconciled: 0, restored: 0 };
    }
    const { profileQueries } = this._resolveQueries();
    const rows = lc.listNonTerminalInstances();
    let reconciled = 0;
    let restored = 0;
    for (const row of rows) {
      let healthy = false;
      try {
        const registry = this.runtime && typeof this.runtime.getRegistry === 'function'
          ? this.runtime.getRegistry()
          : null;
        if (registry && typeof registry.hasInstance === 'function' && registry.hasInstance(row.browser_instance_id)) {
          const rec = registry.getInstance(row.browser_instance_id);
          healthy = rec && (rec.state === 'running' || rec.state === 'starting') && rec.profileId === row.profile_id;
        }
      } catch { healthy = false; }
      if (healthy) {
        try {
          lc.markRunning(row.browser_instance_id);
          try { profileQueries.updateStatus(row.profile_id, 'running'); } catch { /* ignore */ }
        } catch { /* ignore */ }
        restored += 1;
        continue;
      }
      // Proven dead or unprovable ownership: scoped cleanup of this
      // instance only, terminal failed state, lease release.
      try {
        if (this.runtime && typeof this.runtime.cleanup === 'function') {
          await this.runtime.cleanup(row.browser_instance_id);
        }
      } catch { /* scoped best effort */ }
      try {
        lc.settleTerminal(row.browser_instance_id, {
          state: 'failed',
          failureCode: 'BROWSER_START_FAILED',
          failureMessage: 'Browser failed to start',
        });
      } catch { /* ignore */ }
      try { profileQueries.updateStatus(row.profile_id, 'stopped'); } catch { /* ignore */ }
      try { profileQueries.updatePid(row.profile_id, null); } catch { /* ignore */ }
      reconciled += 1;
    }
    return { reconciled, restored };
  }

  // --- Private methods ---

  async _buildArgs(profile, proxyQueries, timezone, profileQueries, logQueries) {
    // Application-owned launch args only. Infrastructure flags
    // (--remote-debugging-port/address, --display, headful mode) are owned
    // exclusively by the BrowserRuntime (LocalXvfbRuntime sanitizes and sets
    // them per instance); the service never sets them here.
    const args = [
      '--fingerprint=' + profile.fingerprint_seed,
      '--resolution=' + profile.screen_resolution,
      '--cores=' + profile.hardware_cores,
      '--memory=' + profile.hardware_memory,
      `--user-data-dir=${getBrowserDataDir(profile)}`,
      '--lang=en-US',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-session-crashed-bubble',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
      `--fingerprint-timezone=${timezone}`,
      '--fingerprint-storage-quota=10240',
      // WMM-20261002-01: disable the crash reporter. Late-run evidence shows
      // the Crashpad handler failing to start (--database error + socket
      // reset) with the browser aborting SIGTRAP ~1.7s later. Crash uploads
      // serve no product purpose and could exfiltrate memory contents
      // (cookies/secrets) past the redaction boundary. These flags do not
      // touch fingerprinting, sandbox or CDP.
      '--disable-crash-reporter',
      '--no-crash-upload',
    ];

    // WMM-20260926-02 rev3: exact proven Phase-0 inline CloakBrowser
    // argument. With credentials the complete credentialed URL goes only to
    // the private child process argument; it is never logged and never
    // exposed through API/runtime events. Never substitute an untested
    // wrapper or invented auth transport here.
    if (profile.proxy_id) {
      const proxy = proxyQueries.getById(profile.proxy_id);
      if (proxy) {
        const proxyUrl = proxy.username
          ? `${proxy.type}://${proxy.username}:${proxy.password}@${proxy.host}:${proxy.port}`
          : `${proxy.type}://${proxy.host}:${proxy.port}`;
        args.push(`--proxy-server=${proxyUrl}`);
      }
    }

    // Extensions
    const extIds = this._tryParseJson(profile.extensions);
    const enabledExtPaths = this.extensionCatalogue
      ? (await this.extensionCatalogue.resolve(extIds)).map((entry) => entry.path)
      : [];

    if (enabledExtPaths.length > 0) {
      args.push(`--load-extension=${enabledExtPaths.join(',')}`);
      logQueries.add(profile.id, 'info', `Загружено расширений: ${enabledExtPaths.length}`);
    }

    return args;
  }

  async _getBrowserPath() {
    const platform = process.platform;
    const home = process.env.USERPROFILE || process.env.HOME || '';

    if (!home) {
      logger.warn('getBrowserPath: HOME/USERPROFILE not set');
      return null;
    }

    if (platform === 'win32' || platform === 'darwin' || platform === 'linux') {
      const cacheDir = path.join(home, '.cloakbrowser');
      try {
        const versions = (await fs.promises.readdir(cacheDir))
          .filter(d => d.startsWith('chromium-'))
          .sort()
          .reverse();
        for (const ver of versions) {
          const bin = platform === 'win32'
            ? path.join(cacheDir, ver, 'chrome.exe')
            : path.join(cacheDir, ver, 'chrome');
          try {
            await fs.promises.access(bin);
            return bin;
          } catch { /* not found */ }
        }
      } catch { /* failed */ }
    }

    return null;
  }

  async _applyProfileCookies(profileId, cdpPort, profileLogger, logQueries) {
    if (!this.cookieInject) return;
    try {
      const applied = await this.cookieInject.applyCookiesToCdp(profileId, cdpPort);
      if (applied > 0) {
        logQueries.add(profileId, 'info', `Применено cookies через CDP: ${applied}`);
        profileLogger.info({ profileId, cookieCount: applied }, 'Cookies применены через CDP');
      }
    } catch (err) {
      logQueries.add(profileId, 'warn', `Ошибка применения cookies: ${err.message}`);
      profileLogger.warn({ profileId, error: err.message }, 'Cookie apply failed');
    }
  }

  async _loadExtensionsViaCDP(profileId, runId, profile, cdpPort, profileLogger, logQueries) {
    if (!this.extensionCatalogue || !this.cdpClient) return;

    const extIds = this._tryParseJson(profile.extensions);
    if (extIds.length === 0) return;

    try {
      const port = cdpPort;
      const wsUrl = await this.cdpClient.discoverWsUrl(port);
      const ws = await this.cdpClient.connect(wsUrl);

      const { targetId } = await this.cdpClient.call(ws, 'Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await this.cdpClient.call(ws, 'Target.attachToTarget', { targetId, flatten: true });

      const sc = (method, params) => this.cdpClient.call(ws, method, params, { sessionId });

      await sc('Page.enable');
      await sc('Page.navigate', { url: 'chrome://extensions' });
      await new Promise(r => setTimeout(r, 1500));

      for (const extension of await this.extensionCatalogue.resolve(extIds)) {
        const extPath = extension.path;
        try {
          const result = await sc('Runtime.evaluate', {
            expression: `(async()=>{try{await chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true});await chrome.developerPrivate.loadUnpacked({path:${JSON.stringify(extPath)}});return{ok:true}}catch(e){return{ok:false,error:e.message}}})()`,
            awaitPromise: true,
          });
          if (result?.result?.value?.ok) {
            logQueries.add(profileId, 'info', 'Extension loaded via CDP');
            profileLogger.info({ profileId, extensionId: extension.id }, 'Extension loaded via CDP');
          } else {
            logQueries.add(profileId, 'warn', 'CDP extension load failed');
          }
        } catch (err) {
          logQueries.add(profileId, 'warn', 'CDP extension load error');
        }
      }
      ws.close();
    } catch (err) {
      profileLogger.warn({ profileId }, 'CDP extension loading unavailable');
    }
  }

  async _runManualAutologin(profileId, profile, cdpPort, profileLogger, logQueries) {
    if (!this.profileTabs || !this.cdpClient) return;

    try {
      await this.profileTabs.resetToSingleBlankTab(profileId);
    } catch (err) {
      profileLogger.warn({ profileId, error: err.message }, 'Tab reset failed');
    }
  }

  async _openProfileInfoTab(profileId, cdpPort, mmPort, profileLogger, logQueries) {
    if (!this.cdpClient) return;

    try {
      const wsUrl = await this.cdpClient.discoverWsUrl(cdpPort);
      const ws = await this.cdpClient.connect(wsUrl);

      const infoUrl = `http://127.0.0.1:${mmPort}/profile-info/${encodeURIComponent(profileId)}`;
      const { targetInfos = [] } = await this.cdpClient.call(ws, 'Target.getTargets');
      const blankTarget = targetInfos.find(
        (t) => t.type === 'page' && (t.url || '').split('#')[0] === 'about:blank'
      );

      if (blankTarget) {
        const { sessionId } = await this.cdpClient.call(ws, 'Target.attachToTarget', {
          targetId: blankTarget.targetId,
          flatten: true,
        });
        await this.cdpClient.call(ws, 'Page.navigate', { url: infoUrl }, { sessionId });
        logQueries.add(profileId, 'info', 'Информационная вкладка профиля открыта в существующей вкладке');
      } else {
        await this.cdpClient.call(ws, 'Target.createTarget', { url: infoUrl });
        logQueries.add(profileId, 'info', 'Информационная вкладка профиля создана');
      }
      ws.close();
    } catch (err) {
      logQueries.add(profileId, 'warn', 'Информационная вкладка не создана: ошибка CDP');
      profileLogger.warn({ profileId, error: 'CDP' }, 'Info tab not created');
    }
  }

  _tryParseJson(json) {
    try { return JSON.parse(json); } catch { return []; }
  }
}

module.exports = { BrowserLifecycleService, BROWSER_CDP_READY_TIMEOUT_MS };
