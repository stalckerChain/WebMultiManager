'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const { getDatabase, createProfileQueries, createLogQueries } = require('../db');
const { getBrowserDataDir } = require('../core/profile-path');
const { logger, createProfileLogger } = require('../logger');
const { humanType } = require('../typing');
const { validate, browserTypeSchema } = require('./validate');
const { notFound, conflict, badGateway, badRequest, serviceUnavailable, serverError, asyncHandler } = require('./errors');
const cdp = require('../cdp/client');
const { getRuntime, getCdpPort, stopProfile } = require('../runtime-provider');
const { createBrowserLifecycleService } = require('../browser-composition');

const router = express.Router();

// Test seams for backward compatibility
let profileTabsModule = null;
let cdpClient = cdp;
let extensionsApi = null;
let cookieInject = null;

function getProfileTabsModule() {
  if (!profileTabsModule) profileTabsModule = require('../cdp/profile-tabs');
  return profileTabsModule;
}

function getExtensionsApi() {
  if (!extensionsApi) extensionsApi = require('./extensions');
  return extensionsApi;
}

function getCookieInject() {
  if (!cookieInject) cookieInject = require('../cookie/inject');
  return cookieInject;
}

function setProfileTabsForTesting(mod) { profileTabsModule = mod; }
function setCdpClientForTesting(mod) { cdpClient = mod == null ? cdp : mod; }
function setExtensionsApiForTesting(mod) { extensionsApi = mod == null ? require('./extensions') : mod; }
function setCookieInjectForTesting(mod) { cookieInject = mod == null ? require('../cookie/inject') : mod; }

function tryParseJson(json) {
  try { return JSON.parse(json); } catch { return []; }
}

async function getBrowserPath() {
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

// --- Routes ---

function mapLifecycleError(err) {
  if (!err) return null;
  if (err.code === 'PROFILE_NOT_FOUND' || err.name === 'ProfileNotFoundError') {
    return notFound('Профиль');
  }
  if (err.code === 'PROFILE_BUSY' || err.name === 'ProfileBusyError') {
    return conflict('Профиль уже запущен');
  }
  if (err.code === 'PROFILE_DIR_NOT_FOUND' || err.name === 'ProfileDirNotFoundError') {
    return badRequest('Директория профиля не найдена');
  }
  if (err.code === 'BROWSER_NOT_INSTALLED' || err.name === 'BrowserNotInstalledError') {
    return badRequest('CloakBrowser не установлен');
  }
  if (err.code === 'BROWSER_START_FAILED' || err.name === 'BrowserStartFailedError') {
    return badGateway('Ошибка запуска браузера', err.message);
  }
  if (err.code === 'RUNTIME_SHUTTING_DOWN' || err.name === 'RuntimeShuttingDownError') {
    return serverError('Runtime завершает работу', err.message);
  }
  if (err.code === 'RUNTIME_UNSUPPORTED_PLATFORM' || err.name === 'RuntimeUnsupportedPlatformError') {
    return serviceUnavailable('Browser runtime не поддерживается на этой платформе');
  }
  if (err.code === 'RUNTIME_RESOURCE_EXHAUSTED' || err.name === 'RuntimeResourceExhaustedError') {
    return serviceUnavailable('Нет свободных ресурсов для запуска браузера');
  }
  return null;
}

router.post('/:id/start', asyncHandler(async (req, res) => {
  const db = getDatabase();
  const profileQueries = createProfileQueries(db);
  const profile = profileQueries.getById(req.params.id);

  if (!profile) {
    throw notFound('Профиль');
  }

  const service = createBrowserLifecycleService({
    cdpClient,
    extensionsApi: getExtensionsApi(),
    cookieInject: getCookieInject(),
    profileTabs: getProfileTabsModule(),
  });

  try {
    const result = await service.start({
      profileId: req.params.id,
      ownerType: 'manual',
      body: req.body,
      query: req.query,
      mmPort: req.socket.localPort,
    });
    res.json(result);
  } catch (err) {
    const mapped = mapLifecycleError(err);
    if (mapped) throw mapped;
    throw err;
  }
}));

router.post('/:id/stop', asyncHandler(async (req, res) => {
  const result = await stopProfile(req.params.id);
  if (result.status === 'not_found') {
    throw notFound('Профиль');
  }
  if (result.status === 'already_stopped') {
    throw conflict('Профиль уже остановлен');
  }
  res.json({ status: 'stopped' });
}));

router.get('/:id/status', asyncHandler(async (req, res) => {
  const service = createBrowserLifecycleService();
  try {
    const result = await service.getStatus({ profileId: req.params.id });
    res.json(result);
  } catch (err) {
    const mapped = mapLifecycleError(err);
    if (mapped) throw mapped;
    throw err;
  }
}));

router.post('/:id/clean', asyncHandler(async (req, res) => {
  const db = getDatabase();
  const profileQueries = createProfileQueries(db);
  const profile = profileQueries.getById(req.params.id);
  if (!profile) {
    throw notFound('Профиль');
  }
  if (profile.status !== 'stopped') {
    throw conflict('Невозможно очистить кэш запущенного профиля');
  }
  const profileDir = getBrowserDataDir(profile);
  const cacheDirs = ['Cache', 'Code Cache', 'GPUCache'];
  for (const dir of cacheDirs) {
    const cachePath = path.join(profileDir, dir);
    try {
      await fs.promises.rm(cachePath, { recursive: true, force: true });
    } catch { /* non-fatal */ }
  }
  res.json({ status: 'cleaned' });
}));

router.get('/profile-windows', (req, res) => {
  const runtime = getRuntime();
  const registry = runtime.getRegistry();
  const result = [];
  for (const record of registry.getAllInstances()) {
    if (record.processIdentity?.pid) {
      result.push({
        profileId: record.profileId,
        pid: record.processIdentity.pid,
      });
    }
  }
  res.json(result);
});

// CDP session creation for trusted callers (type, zerion-login)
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

router.post('/:id/type', validate(browserTypeSchema), asyncHandler(async (req, res) => {
  const db = getDatabase();
  const profileQueries = createProfileQueries(db);
  const logQueries = createLogQueries(db);
  const { text } = req.body;
  const profile = profileQueries.getById(req.params.id);
  if (!profile) {
    throw notFound('Профиль');
  }
  if (profile.status !== 'running') {
    throw conflict('Профиль не запущен');
  }
  const cdpPort = getCdpPort(req.params.id);
  if (!cdpPort) {
    throw badGateway('CDP порт не найден');
  }
  let session;
  try {
    session = await createCdpSession(cdpPort);
  } catch (err) {
    logQueries.add(req.params.id, 'error', `Ошибка CDP подключения: ${err.message}`);
    throw badGateway('Ошибка подключения к CDP', err.message);
  }
  try {
    await humanType(session, text);
    logQueries.add(req.params.id, 'info', `Введен текст: ${text.length} символов`);
    res.json({ status: 'success' });
  } catch (err) {
    logQueries.add(req.params.id, 'error', `Ошибка ввода текста: ${err.message}`);
    throw serverError('Ошибка ввода текста', err.message);
  } finally {
    session.close();
  }
}));

router.post('/:id/zerion-login', asyncHandler(async (req, res) => {
  const db = getDatabase();
  const profileQueries = createProfileQueries(db);
  const logQueries = createLogQueries(db);
  const profile = profileQueries.getById(req.params.id);
  if (!profile) throw notFound('Профиль');
  if (profile.status !== 'running') throw conflict('Профиль не запущен');
  const cdpPort = getCdpPort(req.params.id);
  if (!cdpPort) throw badGateway('CDP порт не найден');
  const walletPassword = profile.wallet_password;
  if (!walletPassword) throw badRequest('Не задан wallet_password в профиле');
  const catalogue = new (require('../services/extension-catalogue').ExtensionCatalogue)({ db });
  const extIds = tryParseJson(profile.extensions);
  const folderName = extIds.length > 0 ? extIds[0] : null;
  if (!folderName) throw badRequest('Не найдено расширение Zerion в профиле');
  const resolved = await catalogue.resolve([folderName]);
  const extPath = resolved[0] && resolved[0].path;
  if (!extPath) throw badRequest('Не найдено включённое расширение Zerion в профиле');
  const profileDir = getBrowserDataDir(profile);
  const zerionExtId = await getExtensionsApi().resolveRuntimeId(extPath, profileDir);
  if (!zerionExtId) throw badRequest('Не удалось определить runtime ID расширения Zerion');
  logger.info({ profileId: req.params.id, cdpPort, hasPassword: !!walletPassword, zerionExtId }, 'zerion-login: starting');
  try {
    await zerionLogin(cdpPort, walletPassword, zerionExtId);
    logger.info({ profileId: req.params.id }, 'zerion-login: success');
    logQueries.add(req.params.id, 'info', 'Zerion auto-login успешен');
    res.json({ status: 'success' });
  } catch (err) {
    logger.error({ profileId: req.params.id, error: err.message }, 'zerion-login: failed');
    logQueries.add(req.params.id, 'error', `Zerion login failed: ${err.message}`);
    throw serverError('Zerion login failed', err.message);
  }
}));

router.post('/shutdown', asyncHandler(async (req, res) => {
  const db = getDatabase();
  const logQueries = createLogQueries(db);
  const runtime = getRuntime();
  const result = await runtime.coordinatedShutdown();
  logQueries.add(null, 'info', `Runtime shutdown: stopped ${result.stopped} browsers`);
  res.json({ stopped: result.stopped });
}));

// --- Internal functions preserved for backward compat ---

async function zerionLogin(port, password, extensionId) {
  const LOGIN_URL = `chrome-extension://${extensionId}/popup.8e8f209b.html?windowType=dialog#/login`;
  const wsUrl = await cdpClient.discoverWsUrl(port);
  logger.info({ port, hasPassword: !!password }, 'zerionLogin: connecting to CDP');
  const ws = await cdpClient.connect(wsUrl);
  try {
    const { targetInfos } = await cdpClient.call(ws, 'Target.getTargets');
    let targetId = null;
    if (targetInfos) {
      const existing = targetInfos.find(t => t.url && t.url.includes(extensionId) && t.url.includes('#/login'));
      if (existing) targetId = existing.targetId;
    }
    if (!targetId) {
      logger.info({ port }, 'zerionLogin: creating new Zerion tab');
      const result = await cdpClient.call(ws, 'Target.createTarget', { url: LOGIN_URL });
      targetId = result.targetId;
    } else {
      logger.info({ port, targetId }, 'zerionLogin: found existing Zerion tab');
    }
    const { sessionId } = await cdpClient.call(ws, 'Target.attachToTarget', { targetId, flatten: true });
    logger.info({ port, targetId, sessionId }, 'zerionLogin: attached to target');
    await new Promise(r => setTimeout(r, 1000));
    await removeOverlay(ws, sessionId);
    logger.info({ port }, 'zerionLogin: overlay removed');
    await waitForSelector(ws, sessionId, "input[type='password']", 15000);
    logger.info({ port }, 'zerionLogin: password input found');
    await cdpClient.call(ws, 'Runtime.evaluate', {
      expression: `document.querySelector("input[type='password']").click()`,
    }, { sessionId });
    await cdpClient.call(ws, 'Runtime.evaluate', {
      expression: `document.querySelector("input[type='password']").value = ${JSON.stringify(password)}`,
    }, { sessionId });
    await cdpClient.call(ws, 'Runtime.evaluate', {
      expression: `(function(){var btn=document.querySelector('button[form]');if(btn)btn.click();})()`,
    }, { sessionId });
    logger.info({ port }, 'zerionLogin: unlock button clicked');
    await waitForSelectorHidden(ws, sessionId, "input[type='password']", 10000);
    logger.info({ port }, 'zerionLogin: login complete');
  } finally {
    ws.close();
  }
}

async function removeOverlay(ws, sessionId, attempts = 3) {
  for (let i = 0; i < attempts; i++) {
    const result = await cdpClient.call(ws, 'Runtime.evaluate', {
      expression: `(function(){var el=document.querySelector('dialog._3ANLXG_dialog');if(el){el.remove();return true;}return false;})()`,
    }, { sessionId });
    if (!result?.result?.value) break;
    await new Promise(r => setTimeout(r, 500));
  }
}

async function waitForSelector(ws, sessionId, selector, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const result = await cdpClient.call(ws, 'Runtime.evaluate', {
      expression: `document.querySelector(${JSON.stringify(selector)}) !== null`,
    }, { sessionId });
    if (result && result.result && result.result.value) return;
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Timeout waiting for selector: ${selector}`);
}

async function waitForSelectorHidden(ws, sessionId, selector, timeout = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    await cdpClient.call(ws, 'Runtime.evaluate', {
      expression: `(function(){var o=document.querySelector('dialog._3ANLXG_dialog');if(o)o.remove();})()`,
    }, { sessionId });
    const result = await cdpClient.call(ws, 'Runtime.evaluate', {
      expression: `(function(){var el=document.querySelector(${JSON.stringify(selector)});return el===null||el.offsetParent===null||el.style.display==='none';})()`,
    }, { sessionId });
    if (result && result.result && result.result.value) return;
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Timeout waiting for selector to hide: ${selector}`);
}

// --- Exports for backward compatibility ---

module.exports = router;
module.exports.getCdpPort = getCdpPort;
module.exports.createCdpSession = createCdpSession;
module.exports.stopProfile = stopProfile;
module.exports.getProfileWindows = () => {
  const runtime = getRuntime();
  const registry = runtime.getRegistry();
  const result = [];
  for (const record of registry.getAllInstances()) {
    if (record.processIdentity?.pid) {
      result.push({ profileId: record.profileId, pid: record.processIdentity.pid });
    }
  }
  return result;
};
module.exports.applyProfileCookies = async (profileId, cdpPort, profileLogger = null, logQueries = null) => {
  const { createProfileLogger } = require('../logger');
  const logger = profileLogger || createProfileLogger(profileId);
  try {
    const applied = await getCookieInject().applyCookiesToCdp(profileId, cdpPort);
    if (applied > 0) {
      if (logQueries) logQueries.add(profileId, 'info', `Применено cookies через CDP: ${applied}`);
      logger.info({ profileId, cookieCount: applied }, 'Cookies применены через CDP');
    }
    return applied;
  } catch (err) {
    if (logQueries) logQueries.add(profileId, 'warn', `Ошибка применения cookies через CDP: ${err.message}`);
    logger.warn({ profileId, error: err.message }, 'Ошибка применения cookies через CDP');
    return 0;
  }
};
module.exports.getProfileCookiesViaCdp = async (profileId) => {
  const port = getCdpPort(profileId);
  if (!port) return null;
  return getCookieInject().getCookiesFromCdp(port);
};
module.exports.runManualAutologin = async (profileId, profile, cdpPort) => {
  const tabs = getProfileTabsModule();
  try {
    await tabs.resetToSingleBlankTab(profileId);
  } catch (err) {
    const { createProfileLogger } = require('../logger');
    const profileLogger = createProfileLogger(profileId);
    profileLogger.warn({ profileId, error: err.message }, 'Tab reset failed');
  }
};
module.exports.openProfileInfoTab = async (profileId, cdpPort, mmPort) => {
  const { getDatabase, createLogQueries } = require('../db');
  const db = getDatabase();
  const logQueries = createLogQueries(db);
  const { createProfileLogger } = require('../logger');
  const profileLogger = createProfileLogger(profileId);
  if (!cdpPort) {
    logQueries.add(profileId, 'warn', 'Информационная вкладка не создана: CDP порт недоступен');
    return;
  }
  if (!mmPort) {
    logQueries.add(profileId, 'warn', 'Информационная вкладка не создана: порт сервера недоступен');
    return;
  }
  let ws;
  try {
    const wsUrl = await cdpClient.discoverWsUrl(cdpPort);
    ws = await cdpClient.connect(wsUrl);
    const infoUrl = `http://127.0.0.1:${mmPort}/profile-info/${encodeURIComponent(profileId)}`;
    const { targetInfos = [] } = await cdpClient.call(ws, 'Target.getTargets');
    const blankTarget = targetInfos.find(
      (t) => t.type === 'page' && (t.url || '').split('#')[0] === 'about:blank'
    );
    if (blankTarget) {
      const { sessionId } = await cdpClient.call(ws, 'Target.attachToTarget', {
        targetId: blankTarget.targetId,
        flatten: true,
      });
      await cdpClient.call(ws, 'Page.navigate', { url: infoUrl }, { sessionId });
      logQueries.add(profileId, 'info', 'Информационная вкладка профиля открыта в существующей вкладке');
    } else {
      await cdpClient.call(ws, 'Target.createTarget', { url: infoUrl });
      logQueries.add(profileId, 'info', 'Информационная вкладка профиля создана');
    }
  } catch {
    logQueries.add(profileId, 'warn', 'Информационная вкладка не создана: ошибка CDP');
    profileLogger.warn({ profileId, error: 'CDP' }, 'Info tab not created');
  } finally {
    if (ws) {
      try { ws.close(); } catch { /* ignore */ }
    }
  }
};
module.exports.setProfileTabsForTesting = setProfileTabsForTesting;
module.exports.setCdpClientForTesting = setCdpClientForTesting;
module.exports.setExtensionsApiForTesting = setExtensionsApiForTesting;
module.exports.setCookieInjectForTesting = setCookieInjectForTesting;
module.exports.setCdpPortForTesting = () => {};
module.exports.gracefulCloseBrowser = async (child, profileId) => {
  const runtime = getRuntime();
  const registry = runtime.getRegistry();
  const activeRecord = registry.findActiveByProfileId(profileId);
  if (activeRecord) {
    await runtime.stop(activeRecord.browserInstanceId);
  }
};
module.exports.stoppingProfiles = new Map();
