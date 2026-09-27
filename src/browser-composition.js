'use strict';

const { getBrowserRuntime, createBrowserRuntime } = require('./runtime');
const { BrowserLifecycleService } = require('./services/browser-lifecycle');

/**
 * Single production composition root for browser lifecycle.
 *
 * Owns: singleton runtime + lifecycle service + eager terminal-event wiring.
 * The terminal handler is assigned BEFORE the first runtime start and before
 * scheduler/server ready (called from bootstrap). It delegates to the
 * lifecycle-owned identity-safe `transitionProfileToStopped` helper, so a
 * late/foreign event can never stop a newer instance of the same profile.
 *
 * All production callers (HTTP routes, runtime-provider trusted adapter,
 * shutdown, automation) must use this composition — no parallel wiring paths.
 *
 * @param {Object} [deps]
 * @param {Object} [deps.runtime] - injected runtime (tests) or singleton
 * @param {Object} [deps.db] - injected DB (tests)
 * @param {Object} [deps.profileQueries] - injected profile queries (tests)
 * @param {Object} [deps.logQueries] - injected log queries (tests)
 * @param {Function} [deps.broadcaster] - injected broadcastStatus (tests)
 * @param {Object} [deps.serviceLogger] - injected logger (tests)
 * @param {Object} [deps.cdpClient]
 * @param {Object} [deps.extensionCatalogue]
 * @param {Object} [deps.cookieInject]
 * @param {Object} [deps.profileTabs]
 * @returns {{runtime: Object, service: BrowserLifecycleService, handleTerminalEvent: Function}}
 */
function createProductionBrowserComposition(deps = {}) {
  const runtime = deps.runtime || getBrowserRuntime();

  const service = new BrowserLifecycleService({
    runtime,
    cdpClient: deps.cdpClient || null,
    // Bootstrap provides the production catalogue after DB initialization.
    // Tests that construct only a runtime double keep lifecycle independent
    // from the database.
    extensionCatalogue: deps.extensionCatalogue || null,
    cookieInject: deps.cookieInject || null,
    profileTabs: deps.profileTabs || null,
    db: deps.db || null,
    profileQueries: deps.profileQueries || null,
    logQueries: deps.logQueries || null,
    broadcaster: deps.broadcaster || null,
    serviceLogger: deps.serviceLogger || null,
  });

  const handleTerminalEvent = (event) => {
    try {
      service.transitionProfileToStopped(event || {});
    } catch {
      // Never throw from the event handler path.
    }
  };

  // Eager wiring: the singleton production runtime always carries the handler
  // before any start/scheduler/server activity. Overwrite is intentional —
  // a stale handler from a previous composition must not survive.
  if (typeof runtime.setOnTerminalEvent === 'function') {
    runtime.setOnTerminalEvent(handleTerminalEvent);
  } else {
    runtime.onTerminalEvent = handleTerminalEvent;
  }

  return { runtime, service, handleTerminalEvent };
}

/**
 * Create production BrowserLifecycleService wired to runtime with terminal event handling.
 * Backward-compatible wrapper around the single composition root.
 * @param {Object} [deps]
 * @returns {BrowserLifecycleService}
 */
function createBrowserLifecycleService(deps = {}) {
  return createProductionBrowserComposition(deps).service;
}

/**
 * Creates a terminal event handler that syncs runtime state to DB projection.
 * Backward-compatible: creates its own service bound to the singleton runtime.
 * Prefer createProductionBrowserComposition for eager production wiring.
 * @param {Object} [deps] - injected db/profileQueries/logQueries/broadcaster/serviceLogger/runtime
 * @returns {Function} handler(event)
 */
function createTerminalEventHandler(deps = {}) {
  const { service, handleTerminalEvent } = createProductionBrowserComposition(deps);
  void service;
  return handleTerminalEvent;
}

module.exports = {
  createProductionBrowserComposition,
  createBrowserLifecycleService,
  createTerminalEventHandler,
  // Eager bootstrap helper: ensures the singleton runtime is wired exactly once
  // before scheduler/server start. Idempotent.
  ensureProductionBrowserWiring(deps = {}) {
    return createProductionBrowserComposition(deps);
  },
};
