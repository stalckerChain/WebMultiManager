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
const { getDatabase, createProfileQueries, createProxyQueries, createLogQueries } = require('../db');
const { getBrowserDataDir, getExtensionsFromProfileDir } = require('../core/profile-path');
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
    this.extensionsApi = deps.extensionsApi || null;
    this.cookieInject = deps.cookieInject || null;
    this.profileTabs = deps.profileTabs || null;
    this._injectedDb = deps.db || null;
    this._injectedProfileQueries = deps.profileQueries || null;
    this._injectedLogQueries = deps.logQueries || null;
    this._injectedProxyQueries = deps.proxyQueries || null;
    this._broadcaster = deps.broadcaster || null;
    this._serviceLogger = deps.serviceLogger || null;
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
    const { profileId } = context;
    const ownerType = context.ownerType || 'manual';
    const ownerId = context.ownerId || null;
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

    if (profile.status === 'running') {
      throw new ProfileBusyError(profileId);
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
            this._resetProjectionToStopped(profileId, profileLogger, logQueries);
            logQueries.add(profileId, 'error', 'Ошибка ротации прокси', { error: err.message });
            throw new BrowserStartFailedError(`Ошибка ротации прокси: ${err.message}`, err);
          }
        }

        const checkResult = await checkProxy({
          type: proxy.type,
          host: proxy.host,
          port: proxy.port,
          username: proxy.username,
          password: proxy.password,
        });

        if (!checkResult.ok) {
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
      this._resetProjectionToStopped(profileId, profileLogger, logQueries);
      logQueries.add(profileId, 'error', `Внешний профиль не найден: ${userDataDir}`);
      profileLogger.error({ profileId, path: userDataDir }, 'External profile directory not found');
      throw new ProfileDirNotFoundError(profileId);
    }

    // Build args
    const args = this._buildArgs(profile, proxyQueries, timezone, profileQueries, logQueries);

    const browserPath = await this._getBrowserPath();

    if (!browserPath || !fs.existsSync(browserPath)) {
      profileLogger.error({ profileId, browserPath }, 'CloakBrowser не найден');
      this._resetProjectionToStopped(profileId, profileLogger, logQueries);
      logQueries.add(profileId, 'info', 'CloakBrowser не установлен');
      throw new BrowserNotInstalledError();
    }

    // Update status to starting
    profileQueries.updateStatus(profileId, 'starting');
    broadcastStatus(profileId, 'starting');
    logQueries.add(profileId, 'info', 'Запуск профиля...');
    profileLogger.info({ profileId }, 'Начало запуска профиля');

    let browserInstanceId = null;

    try {
      // Start via runtime
      const startResult = await this.runtime.start({
        profileId,
        browserPath,
        args,
        ownerType,
        ownerId,
        maxRetries: 3,
        retryDelayMs: 2000,
        cdpReadyTimeoutMs: 15000,
        loggers: { profileLogger, logQueries },
      });

      browserInstanceId = startResult.browserInstanceId;

      // Update DB projection
      profileQueries.updateStatus(profileId, 'running');
      broadcastStatus(profileId, 'running');
      logQueries.add(profileId, 'info', `Браузер запущен, instance: ${browserInstanceId}`);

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
      // runtime.start() failed AFTER we set state to 'starting'
      // Reset projection to stopped, clear PID, emit event
      this._resetProjectionToStopped(profileId, profileLogger, logQueries);
      logQueries.add(profileId, 'error', `Start failed: ${err.message}`);
      profileLogger.error({ profileId, error: err.message }, 'Runtime start failed');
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
    const { profileId } = context;

    const { profileQueries } = this._resolveQueries();
    const profile = profileQueries.getById(profileId);

    if (!profile) {
      throw new ProfileNotFoundError(profileId);
    }

    if (profile.status === 'stopped') {
      throw new ProfileBusyError(profileId); // already stopped → conflict
    }

    // Find active instance for this profile
    const registry = this.runtime.getRegistry();
    const activeRecord = registry.findActiveByProfileId(profileId);

    let stoppedInstanceId = activeRecord ? activeRecord.browserInstanceId : null;
    if (activeRecord) {
      const stopResult = await this.runtime.stop(activeRecord.browserInstanceId);
      stoppedInstanceId = stopResult.browserInstanceId;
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

    const registry = this.runtime.getRegistry();
    const activeRecord = registry.findActiveByProfileId(profileId);

    return {
      id: profile.id,
      status: profile.status,
      browser_instance_id: activeRecord ? activeRecord.browserInstanceId : null,
    };
  }

  // --- Private methods ---

  _buildArgs(profile, proxyQueries, timezone, profileQueries, logQueries) {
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
    ];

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
    const enabledExtPaths = [];

    if (profile.profile_path) {
      const externalExts = getExtensionsFromProfileDir(getBrowserDataDir(profile));
      enabledExtPaths.push(...externalExts);
    }

    if (extIds.length > 0 && this.extensionsApi) {
      const extDir = this.extensionsApi.getExtensionsDir();
      for (const id of extIds) {
        const extPath = path.join(extDir, id);
        try {
          fs.accessSync(extPath);
          fs.accessSync(path.join(extPath, '.enabled'));
          enabledExtPaths.push(extPath);
        } catch {
          // extension not available
        }
      }
    }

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
    if (!this.extensionsApi || !this.cdpClient) return;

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

      for (const extId of extIds) {
        const extPath = path.join(this.extensionsApi.getExtensionsDir(), extId);
        try {
          const result = await sc('Runtime.evaluate', {
            expression: `(async()=>{try{await chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true});await chrome.developerPrivate.loadUnpacked({path:${JSON.stringify(extPath)}});return{ok:true}}catch(e){return{ok:false,error:e.message}}})()`,
            awaitPromise: true,
          });
          if (result?.result?.value?.ok) {
            logQueries.add(profileId, 'info', `Extension loaded via CDP: ${path.basename(extPath)}`);
            profileLogger.info({ profileId, extPath }, 'Extension loaded via CDP');
          } else {
            const errorDetail = result?.result?.value?.error || 'unknown';
            logQueries.add(profileId, 'warn', `CDP load failed: ${errorDetail}`);
          }
        } catch (err) {
          logQueries.add(profileId, 'warn', `CDP load error: ${err.message}`);
        }
      }
      ws.close();
    } catch (err) {
      profileLogger.warn({ profileId, error: err.message }, 'CDP extension loading unavailable');
    }
  }

  async _runManualAutologin(profileId, profile, cdpPort, profileLogger, logQueries) {
    if (!this.profileTabs || !this.cdpClient || !this.extensionsApi) return;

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

module.exports = { BrowserLifecycleService };
