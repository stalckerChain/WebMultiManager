'use strict';

const { BrowserRuntime, BrowserInstanceState } = require('./browser-runtime');
const { BrowserInstanceRegistry } = require('./registry');
const { CurrentProcessBrowserRuntime } = require('./current-process-runtime');

/**
 * Create the production BrowserRuntime instance.
 * Uses CurrentProcessBrowserRuntime as the temporary adapter.
 * @param {Object} [deps]
 * @returns {BrowserRuntime}
 */
function createBrowserRuntime(deps = {}) {
  const registry = deps.registry || new BrowserInstanceRegistry();
  const cdpClient = deps.cdpClient || null;

  return new CurrentProcessBrowserRuntime({
    registry,
    cdpClient,
    cdpConfig: deps.cdpConfig || {},
    onTerminalEvent: deps.onTerminalEvent || null,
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
  createBrowserRuntime,
  getBrowserRuntime,
  resetBrowserRuntime,
  getRuntime: getBrowserRuntime,
};
