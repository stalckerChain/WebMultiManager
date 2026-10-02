'use strict';

const { BrowserRuntime, BrowserInstanceState } = require('./browser-runtime');
const { BrowserInstanceRegistry } = require('./registry');
const { CurrentProcessBrowserRuntime } = require('./current-process-runtime');
const { LocalXvfbRuntime } = require('./local-xvfb-runtime');
const { resolveLocalXvfbConfig } = require('./local-xvfb-config');
const { LocalXvfbAllocator } = require('./local-xvfb-allocator');

/**
 * Create the production BrowserRuntime instance.
 *
 * Production Linux default is LocalXvfbRuntime (real Xvfb + headful
 * CloakBrowser + loopback x11vnc/websockify chain).
 * CurrentProcessBrowserRuntime remains exported only for compatibility
 * and focused legacy tests; it is never a silent fallback.
 *
 * @param {Object} [deps]
 * @param {string} [deps.kind] - 'local' | 'current-process' (tests)
 * @param {string} [deps.platform] - override for tests
 * @returns {BrowserRuntime}
 */
function createBrowserRuntime(deps = {}) {
  const registry = deps.registry || new BrowserInstanceRegistry();
  const cdpClient = deps.cdpClient !== undefined
    ? deps.cdpClient
    : (() => { try { return require('../cdp/client'); } catch { return null; } })();

  if (deps.kind === 'current-process') {
    return new CurrentProcessBrowserRuntime({
      registry,
      cdpClient,
      cdpConfig: deps.cdpConfig || {},
      onTerminalEvent: deps.onTerminalEvent || null,
    });
  }

  const config = deps.config || resolveLocalXvfbConfig();
  const allocator = deps.allocator || LocalXvfbAllocator.fromConfig(config, {
    isDisplayTaken: deps.isDisplayTaken,
    isPortTaken: deps.isPortTaken,
  });

  return new LocalXvfbRuntime({
    registry,
    config,
    allocator,
    spawnFn: deps.spawnFn,
    cdpClient,
    readiness: deps.readiness,
    platform: deps.platform,
    isExecutable: deps.isExecutable,
    onTerminalEvent: deps.onTerminalEvent || null,
    // WMM-20261002-01: production default logger. Without it the runtime is
    // mute (all _log calls no-op) and start-failure detail is lost — exactly
    // the diagnostic gap behind the late-run BROWSER_START_FAILED cliff.
    logger: deps.logger || (() => { try { return require('../logger').logger; } catch { return null; } })(),
  });
}

/**
 * Get the singleton runtime instance.
 * Lazy-initialized on first call.
 * @param {Object} [deps]
 * @returns {BrowserRuntime}
 */
let runtimeInstance = null;
function getBrowserRuntime(deps = {}) {
  if (!runtimeInstance) {
    runtimeInstance = createBrowserRuntime(deps);
  }
  return runtimeInstance;
}

/**
 * Reset the singleton (for testing).
 */
function resetBrowserRuntime() {
  runtimeInstance = null;
}

module.exports = {
  BrowserRuntime,
  BrowserInstanceState,
  BrowserInstanceRegistry,
  CurrentProcessBrowserRuntime,
  LocalXvfbRuntime,
  createBrowserRuntime,
  getBrowserRuntime,
  resetBrowserRuntime,
  getRuntime: getBrowserRuntime,
};
