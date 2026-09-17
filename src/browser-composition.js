'use strict';

const { getBrowserRuntime, createBrowserRuntime } = require('./runtime');
const { BrowserLifecycleService } = require('./services/browser-lifecycle');
const { getDatabase, createProfileQueries, createLogQueries } = require('./db');
const { createProfileLogger } = require('./logger');
const { broadcastStatus } = require('./core/websocket');

/**
 * Create production BrowserLifecycleService wired to runtime with terminal event handling.
 * This is the composition root that connects runtime events to DB projection.
 * @param {Object} [deps]
 * @returns {BrowserLifecycleService}
 */
function createBrowserLifecycleService(deps = {}) {
  const runtime = deps.runtime || getBrowserRuntime();

  // Wire terminal event handler for DB projection sync
  if (!runtime.onTerminalEvent) {
    runtime.onTerminalEvent = createTerminalEventHandler();
  }

  return new BrowserLifecycleService({
    runtime,
    cdpClient: deps.cdpClient || null,
    extensionsApi: deps.extensionsApi || null,
    cookieInject: deps.cookieInject || null,
    profileTabs: deps.profileTabs || null,
  });
}

/**
 * Creates a terminal event handler that syncs runtime state to DB projection.
 * Handles: unexpected_error, unexpected_exit.
 * Normal stop/shutdown are handled by lifecycle-owned coordination.
 * @returns {Function} handler(event)
 */
function createTerminalEventHandler() {
  return function handleTerminalEvent(event) {
    const { type, browserInstanceId, profileId, code, signal, error } = event;

    try {
      const db = getDatabase();
      const profileQueries = createProfileQueries(db);
      const logQueries = createLogQueries(db);
      const profile = profileQueries.getById(profileId);

      if (!profile) {
        // Profile deleted or unknown — nothing to sync
        return;
      }

      // Idempotent: only transition if not already stopped
      if (profile.status === 'stopped') {
        return;
      }

      profileQueries.updateStatus(profileId, 'stopped');
      profileQueries.updatePid(profileId, null);
      broadcastStatus(profileId, 'stopped');

      const reason = type === 'unexpected_exit'
        ? `Process exited (${code !== null ? `code=${code}` : `signal=${signal}`})`
        : `Process error: ${error || 'unknown'}`;

      logQueries.add(profileId, 'warn', `Terminal event: ${reason}`);
      createProfileLogger(profileId).warn({ profileId, terminalType: type }, 'Browser terminal event — projection reset to stopped');
    } catch (err) {
      // Don't throw from event handler — log and continue
      createProfileLogger(profileId).error({ profileId, error: err.message }, 'Terminal event handler failed');
    }
  };
}

module.exports = {
  createBrowserLifecycleService,
  createTerminalEventHandler,
};
