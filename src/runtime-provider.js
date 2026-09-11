'use strict';

const { getBrowserRuntime, createBrowserRuntime } = require('./runtime');
const { getDatabase, createProfileQueries, createLogQueries } = require('./db');
const { logger, createProfileLogger } = require('./logger');
const cdp = require('./cdp/client');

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
 * Stop a profile via the runtime service.
 * @param {string} profileId
 * @returns {Promise<{status: string}>}
 */
async function stopProfile(profileId) {
  const runtime = getBrowserRuntime();
  const registry = runtime.getRegistry();
  const activeRecord = registry.findActiveByProfileId(profileId);

  if (!activeRecord) {
    const db = getDatabase();
    const profileQueries = createProfileQueries(db);
    const profile = profileQueries.getById(profileId);
    if (!profile) {
      return { status: 'not_found' };
    }
    if (profile.status === 'stopped') {
      return { status: 'already_stopped' };
    }
    return { status: 'not_found' };
  }

  await runtime.stop(activeRecord.browserInstanceId, { timeoutMs: 8000 });

  const db = getDatabase();
  const profileQueries = createProfileQueries(db);
  const logQueries = createLogQueries(db);
  profileQueries.updateStatus(profileId, 'stopped');
  profileQueries.updatePid(profileId, null);
  logQueries.add(profileId, 'info', 'Профиль остановлен (via runtime)');

  return { status: 'stopped' };
}

/**
 * Get the BrowserRuntime instance.
 * @returns {import('../runtime/browser-runtime').BrowserRuntime}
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
