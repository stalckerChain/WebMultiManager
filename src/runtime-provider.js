'use strict';

const { getBrowserRuntime, createBrowserRuntime } = require('./runtime');
const cdp = require('./cdp/client');

/**
 * Resolve the lifecycle service for trusted stop operations.
 * Uses the single production composition root so every stop path shares one
 * DB/event transition owner. Injectable for tests via opts.
 */
function _resolveLifecycleService(opts = {}) {
  if (opts.lifecycleService) {
    return opts.lifecycleService;
  }
  const { createProductionBrowserComposition } = require('./browser-composition');
  return createProductionBrowserComposition({
    runtime: opts.runtime || getBrowserRuntime(),
    cdpClient: opts.cdpClient || null,
    extensionCatalogue: opts.extensionCatalogue || null,
    cookieInject: opts.cookieInject || null,
    profileTabs: opts.profileTabs || null,
    db: opts.db || null,
    profileQueries: opts.profileQueries || null,
    logQueries: opts.logQueries || null,
    broadcaster: opts.broadcaster || null,
    serviceLogger: opts.serviceLogger || null,
  }).service;
}

/**
 * Get the CDP port for a profile via the runtime.
 * Used by profile-tabs, executor, and internal modules.
 * @param {string} profileId
 * @returns {number|null}
 */
function getCdpPort(profileId) {
  try {
    const runtime = getBrowserRuntime();
    const registry = runtime.getRegistry();
    const activeRecord = registry.findActiveByProfileId(profileId);
    if (activeRecord && activeRecord.cdpEndpoint) {
      return parseInt(new URL(activeRecord.cdpEndpoint).port, 10);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Create a CDP session for a profile.
 * @param {number} port - CDP port
 * @returns {Promise<{send: Function, close: Function}>}
 */
async function createCdpSession(port) {
  const wsUrl = await cdp.discoverWsUrl(port);
  const ws = await cdp.connect(wsUrl);

  const { targetInfos } = await cdp.call(ws, 'Target.getTargets');
  let targetId = null;
  if (targetInfos) {
    const page = targetInfos.find(t => t.type === 'page');
    if (page) targetId = page.targetId;
  }
  if (!targetId) {
    const result = await cdp.call(ws, 'Target.createTarget', { url: 'about:blank' });
    targetId = result.targetId;
  }

  const { sessionId } = await cdp.call(ws, 'Target.attachToTarget', { targetId, flatten: true });

  return {
    send(method, params) {
      return cdp.call(ws, method, params, { sessionId });
    },
    close() { ws.close(); },
  };
}

/**
 * Stop a profile via the single lifecycle service (thin trusted adapter).
 * No duplicated DB logic: the service owns runtime stop + stopped projection
 * + safe broadcast. Maps service errors to stable adapter statuses.
 * @param {string} profileId
 * @param {Object} [opts] - injected lifecycleService/runtime for tests
 * @returns {Promise<{status: string}>}
 */
async function stopProfile(profileId, opts = {}) {
  const service = _resolveLifecycleService(opts);
  try {
    await service.stop({ profileId });
    return { status: 'stopped' };
  } catch (err) {
    if (err && (err.name === 'ProfileNotFoundError' || err.code === 'PROFILE_NOT_FOUND')) {
      return { status: 'not_found' };
    }
    if (err && (err.name === 'ProfileBusyError' || err.code === 'PROFILE_BUSY')) {
      // Service throws ProfileBusy when the profile is already stopped.
      return { status: 'already_stopped' };
    }
    throw err;
  }
}

/**
 * Get the BrowserRuntime instance.
 * @returns {import('./runtime/browser-runtime').BrowserRuntime}
 */
function getRuntime() {
  return getBrowserRuntime();
}

/**
 * Check if browser is running for a profile.
 * @param {string} profileId
 * @returns {boolean}
 */
function isBrowserRunning(profileId) {
  const runtime = getBrowserRuntime();
  const registry = runtime.getRegistry();
  const activeRecord = registry.findActiveByProfileId(profileId);
  return activeRecord !== null;
}

module.exports = {
  getCdpPort,
  createCdpSession,
  stopProfile,
  getRuntime,
  getBrowserRuntime,
  isBrowserRunning,
};
