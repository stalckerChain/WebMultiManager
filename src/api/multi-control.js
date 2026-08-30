const express = require('express');
const { exec, spawn } = require('child_process');
const { promisify } = require('util');
const { controller } = require('../multi-control');
const { cdpManager } = require('../multi-control/cdp-manager');
const { inputCapture, windowTracker } = require('../os-input');
const { getCdpPort } = require('./browser');
const path = require('path');
const { getDatabase, createProfileQueries } = require('../db');
const { logger } = require('../logger');
const extensionsApi = require('./extensions');
const { getBrowserDataDir } = require('../core/profile-path');

const execAsync = promisify(exec);

// PowerShell через spawn + -EncodedCommand — см. подробный комментарий
// в window-arranger.js. Кратко: Add-Type + here-string ломается при чтении
// скрипта из stdin (`-Command -`), а execAsync упирается в лимит длины
// командной строки cmd.exe (~8191 символов) для больших encoded-скриптов.
function toPSEncoded(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function runPowerShellScript(script) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', toPSEncoded(script),
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`PowerShell exited with code ${code}: ${stderr || 'unknown error'}`));
    });
  });
}

const router = express.Router();

controller.cdp = cdpManager;

const attachedMasterTabs = new Set();

// Состояние обычного/new-tab/extension-tab sync (единственный источник правды):
// masterTabStates — актуальный URL/тип мастера + revision,
// pendingTabSyncs — не более одного Promise на пару masterTargetId:slaveId,
// createdSyncTargets — targets, созданные обычным sync (не найденные native),
//   значение { targetId, url } — url, с которым target был создан (для решения
//   о повторной navigation),
// pairAppliedRevision — revision, уже применённая для пары.
const masterTabStates = new Map(); // masterTargetId -> { url, type, revision }
const pendingTabSyncs = new Map(); // `${masterTargetId}:${slaveId}` -> Promise
const createdSyncTargets = new Map(); // `${masterTargetId}:${slaveId}` -> { targetId, url }
const pairAppliedRevision = new Map(); // `${masterTargetId}:${slaveId}` -> revision

// Двухфазное закрытие master-вкладки (Ctrl+W и mouse-close).
const CLOSE_ACTIVATION_FALLBACK_MS = 500;
const pendingMasterTabClosures = new Map(); // masterTargetId -> { prevTabId, nextTabId, slaveTargets, fallbackTimer }

// Zerion popup reconciliation state
const pendingPopupReconciliations = new Map(); // key `${masterTargetId}:${slaveId}` -> entry
const createdPopupFallbackTargets = new Map(); // key `${masterTargetId}:${slaveId}` -> slaveTargetId — defensive, остаётся пустой пока fallback для Zerion запрещён (см. TASK Риски)
const POPUP_INITIAL_WAIT_MS = 2500;
const POPUP_POLL_INTERVAL_MS = 200;
const POPUP_RECONCILIATION_EXTRA_MS = 5500;
const runtimeIdCache = new Map(); // profileId -> { id, fetchedAt }
const RUNTIME_ID_CACHE_TTL_MS = 5000;

// PID foreground-окна мастера для фильтрации источника в /os-keyboard.
// Кэшируется до смены masterId: при stop() controller.masterId становится null,
// поэтому повторный старт (даже с тем же профилем) пересчитает значение.
let masterKeyboardPidCache = { masterId: null, pid: null };

function getMasterKeyboardPid() {
  const masterId = controller.masterId;
  if (masterKeyboardPidCache.masterId !== masterId) {
    let pid = null;
    if (masterId) {
      const db = getDatabase();
      const pq = createProfileQueries(db);
      const profile = pq.getById(masterId);
      pid = profile?.pid ?? null;
    }
    masterKeyboardPidCache = { masterId, pid };
  }
  return masterKeyboardPidCache.pid;
}

function getChromeExtensionInfo(url) {
  if (!url || typeof url !== 'string' || !url.startsWith('chrome-extension://')) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'chrome-extension:') return null;
    const extId = u.hostname;
    if (!/^[a-z]{32}$/.test(extId)) return null;
    return { extId, pathname: u.pathname || '/' };
  } catch {
    return null;
  }
}

/**
 * Физическая клавиша R независимо от раскладки: достаточно совпадения по
 * нормализованному `event.key` ИЛИ физическому `event.code` (KeyR).
 */
function isPhysicalR(event) {
  const key = (event.key || '').toLowerCase();
  const code = (event.code || '').toLowerCase();
  return key === 'r' || code === 'keyr';
}

/**
 * Служебные URL новой/пустой вкладки браузера (Ctrl+T, about:blank и варианты,
 * которые отдаёт используемый антидетект-браузер CloakBrowser/Chromium).
 * Такие вкладки не должны классифицироваться как расширение: для них нужен
 * собственный flow создания/mapping в slave.
 */
function isNewTabUrl(url) {
  if (!url || typeof url !== 'string') return false;
  if (url.startsWith('about:blank')) return true;
  if (url === 'about:newtab' || url === 'about:home') return true;
  if (url.startsWith('chrome://newtab')) return true;
  if (url.startsWith('chrome://new-tab-page')) return true;
  if (url.startsWith('edge://newtab')) return true;
  if (url.startsWith('brave://newtab')) return true;
  return false;
}

async function getZerionRuntimeIdForProfile(profileId) {
  const cached = runtimeIdCache.get(profileId);
  if (cached && Date.now() - cached.fetchedAt < RUNTIME_ID_CACHE_TTL_MS) return cached.id;
  let resolved = null;
  try {
    const db = getDatabase();
    const pq = createProfileQueries(db);
    const profile = pq.getById(profileId);
    if (!profile) {
      runtimeIdCache.set(profileId, { id: null, fetchedAt: Date.now() });
      return null;
    }
    let extIds;
    try {
      extIds = JSON.parse(profile.extensions || '[]');
    } catch {
      runtimeIdCache.set(profileId, { id: null, fetchedAt: Date.now() });
      return null;
    }
    if (!Array.isArray(extIds) || extIds.length === 0) {
      runtimeIdCache.set(profileId, { id: null, fetchedAt: Date.now() });
      return null;
    }
    const folder = extIds[0];
    if (typeof folder !== 'string' || !folder) {
      runtimeIdCache.set(profileId, { id: null, fetchedAt: Date.now() });
      return null;
    }
    const extPath = path.join(extensionsApi.getExtensionsDir(), folder);
    const profileDir = getBrowserDataDir(profile);
    const runtimeId = await extensionsApi.resolveRuntimeId(extPath, profileDir);
    if (runtimeId && /^[a-z]{32}$/.test(runtimeId)) resolved = runtimeId;
    runtimeIdCache.set(profileId, { id: resolved, fetchedAt: Date.now() });
    return resolved;
  } catch (err) {
    logger.warn({ profileId, error: err.message }, 'Failed to resolve Zerion runtime ID');
    runtimeIdCache.set(profileId, { id: null, fetchedAt: Date.now() });
    return null;
  }
}

function parseChromeExtensionUrl(url) {
  if (!url || typeof url !== 'string' || !url.startsWith('chrome-extension://')) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'chrome-extension:') return null;
    const extId = u.hostname;
    if (!/^[a-z]{32}$/.test(extId)) return null;
    return {
      extId,
      pathname: u.pathname || '/',
      searchParams: u.searchParams,
      hash: u.hash || '',
      href: u.href,
    };
  } catch {
    return null;
  }
}

/**
 * Семантическая классификация master URL. Правила выполняются строго по
 * порядку после разбора через URL:
 *
 * 1. protocol не chrome-extension → browser/http правила.
 * 2. hostname != runtime ID Zerion master → `other-extension` (не создавать/навигировать).
 * 3. windowType=tab, либо appMode=onboarding, либо hash начинается с
 *    `#/onboarding/` → `zerion-tab`.
 * 4. windowType = dialog|popup → `zerion-popup`.
 * 5. windowType отсутствует и pathname = /^\/popup(?:\.[a-z0-9]+)?\.html$/i → `zerion-popup`.
 * 6. любой другой URL подтверждённого Zerion runtime → `zerion-tab`.
 *
 * Имя файла `popup.*.html` никогда не переопределяет явный `windowType=tab`.
 */
async function classifyMasterUrl(url) {
  if (!url || typeof url !== 'string') return 'http';
  if (isNewTabUrl(url)) return 'new-tab';
  if (url.startsWith('chrome-extension://')) {
    const ext = parseChromeExtensionUrl(url);
    if (!ext) return 'other-extension';
    try {
      const runtimeId = await getZerionRuntimeIdForProfile(controller.masterId);
      if (!runtimeId) {
        logger.warn({ masterId: controller.masterId }, 'Could not resolve Zerion runtime ID for master');
        return 'other-extension';
      }
      if (ext.extId !== runtimeId) return 'other-extension';
      const windowType = ext.searchParams.get('windowType');
      const appMode = ext.searchParams.get('appMode');
      if (windowType === 'tab' || appMode === 'onboarding' || ext.hash.startsWith('#/onboarding/')) return 'zerion-tab';
      if (windowType === 'dialog' || windowType === 'popup') return 'zerion-popup';
      if (!windowType && /^\/popup(?:\.[a-z0-9]+)?\.html$/i.test(ext.pathname)) return 'zerion-popup';
      return 'zerion-tab';
    } catch (err) {
      logger.warn({ error: err.message }, 'Failed to classify chrome-extension URL');
      return 'other-extension';
    }
  }
  return 'http';
}

/** Убрать только пустой завершающий `#` (нормализация URL для identity). */
function normalizeUrl(url) {
  if (!url || typeof url !== 'string') return url;
  return url.replace(/#$/, '');
}

/** Заменить hostname chrome-extension URL на runtime ID slave, сохранив pathname/query/hash. */
function translateExtensionUrl(masterUrl, slaveRuntimeId) {
  const u = new URL(masterUrl);
  u.hostname = slaveRuntimeId;
  return u.href;
}

/** /profile-info/<masterId> → /profile-info/<encodeURIComponent(slaveId)>; origin/query сохраняются. */
function translateProfileInfoUrl(masterUrl, slaveId) {
  const u = new URL(masterUrl);
  const segments = u.pathname.split('/').filter(Boolean);
  if (segments.length > 0) {
    segments[segments.length - 1] = encodeURIComponent(slaveId);
    u.pathname = '/' + segments.join('/');
  }
  return u.href;
}

/**
 * Ожидаемый URL slave для пары по правилам identity:
 * - http(s): полный master URL после удаления пустого завершающего `#`;
 * - /profile-info/<masterId>: последний path segment → encodeURIComponent(slaveId);
 * - zerion-tab: hostname → runtime ID этого slave, pathname/query/hash сохраняются;
 * - new-tab: null (создаётся about:blank).
 * Возвращает null, если URL вычислить нельзя (runtime slave не разрешён).
 */
async function _expectedSlaveUrl(slaveId, masterUrl, type) {
  if (type === 'new-tab') return null;
  if (type === 'zerion-tab') {
    const slaveRuntimeId = await getZerionRuntimeIdForProfile(slaveId);
    if (!slaveRuntimeId) return null;
    return translateExtensionUrl(masterUrl, slaveRuntimeId);
  }
  let normalized = normalizeUrl(masterUrl);
  if (/^https?:\/\//i.test(normalized)) {
    const m = normalized.match(/^https?:\/\/[^/]+\/profile-info\/[^/?#]+/i);
    if (m) {
      return normalized.slice(0, m[0].lastIndexOf('/') + 1) + encodeURIComponent(slaveId) + normalized.slice(m[0].length);
    }
  }
  return normalized;
}

function registerPendingPopupSync(masterTargetId, masterUrl, slaveId, expectedPathname, slaveRuntimeId, masterRuntimeId) {
  const key = `${masterTargetId}:${slaveId}`;
  if (pendingPopupReconciliations.has(key)) return;
  pendingPopupReconciliations.set(key, {
    masterTargetId,
    masterUrl,
    slaveId,
    expectedPathname,
    slaveRuntimeId,
    masterRuntimeId,
    createdAt: Date.now(),
    expiresAt: Date.now() + POPUP_INITIAL_WAIT_MS + POPUP_RECONCILIATION_EXTRA_MS,
  });
  logger.info({ masterTargetId, slaveId, pathname: expectedPathname }, 'SYNC: registered pending popup reconciliation');
}

async function tryReconcileOnePending(key) {
  const entry = pendingPopupReconciliations.get(key);
  if (!entry) return false;
  if (Date.now() > entry.expiresAt) {
    pendingPopupReconciliations.delete(key);
    logger.warn({ masterTargetId: entry.masterTargetId, slaveId: entry.slaveId }, 'SYNC: pending popup reconciliation expired');
    return false;
  }
  let slaveTabs;
  try {
    slaveTabs = await cdpManager.getHttpTabs(entry.slaveId);
  } catch {
    return false;
  }
  const candidate = slaveTabs.find(t => {
    if (t.type !== 'page') return false;
    const info = getChromeExtensionInfo(t.url);
    if (!info) return false;
    if (entry.slaveRuntimeId && info.extId !== entry.slaveRuntimeId) return false;
    if (info.pathname !== entry.expectedPathname) return false;
    const bySlave = controller.tabMapping.get(entry.masterTargetId);
    const alreadyMapped = bySlave?.get(entry.slaveId);
    if (alreadyMapped === t.targetId) return false;
    return true;
  });
  if (!candidate) {
    const bySlaveCheck = controller.tabMapping.get(entry.masterTargetId);
    const existingCheck = bySlaveCheck?.get(entry.slaveId);
    if (existingCheck) {
      const existingTab = slaveTabs.find(t => t.targetId === existingCheck);
      if (existingTab) {
        const existingInfo = getChromeExtensionInfo(existingTab.url);
        if (existingInfo && existingInfo.extId === entry.slaveRuntimeId && existingInfo.pathname === entry.expectedPathname) {
          pendingPopupReconciliations.delete(key);
          return true;
        }
      }
    }
    return false;
  }
  try {
    await cdpManager.attachToExistingTarget(entry.slaveId, candidate.targetId);
  } catch (err) {
    logger.warn({ slaveId: entry.slaveId, error: err.message }, 'RECONCILE: attach failed');
    return false;
  }
  const bySlave = controller.tabMapping.get(entry.masterTargetId);
  const existingSlaveTargetId = bySlave ? bySlave.get(entry.slaveId) : null;
  const fallbackKey = `${entry.masterTargetId}:${entry.slaveId}`;
  let isFallback = existingSlaveTargetId && createdPopupFallbackTargets.get(fallbackKey) === existingSlaveTargetId;
  if (bySlave && existingSlaveTargetId && !isFallback) {
    const oldTab = slaveTabs.find(t => t.targetId === existingSlaveTargetId);
    if (oldTab) {
      const oldInfo = getChromeExtensionInfo(oldTab.url);
      if (oldInfo && oldInfo.extId === entry.slaveRuntimeId && oldInfo.pathname === entry.expectedPathname) {
        isFallback = true;
      }
    }
  }
  if (bySlave && existingSlaveTargetId) {
    if (isFallback) {
      try {
        cdpManager.closeTarget(entry.slaveId, existingSlaveTargetId);
        logger.info({ slaveId: entry.slaveId, oldTargetId: existingSlaveTargetId, newTargetId: candidate.targetId }, 'RECONCILE: closed erroneous fallback target');
      } catch (e) {
        logger.warn({ error: e.message }, 'RECONCILE: close fallback failed');
      }
      createdPopupFallbackTargets.delete(fallbackKey);
    }
    bySlave.set(entry.slaveId, candidate.targetId);
    logger.info({ slaveId: entry.slaveId, masterTargetId: entry.masterTargetId, newTargetId: candidate.targetId }, 'RECONCILE: in-place remapped to native popup');
  } else if (bySlave) {
    bySlave.set(entry.slaveId, candidate.targetId);
    logger.info({ slaveId: entry.slaveId, masterTargetId: entry.masterTargetId, newTargetId: candidate.targetId }, 'RECONCILE: remapped to native popup');
  } else {
    controller.mapTab(entry.masterTargetId, entry.slaveId, candidate.targetId);
    logger.info({ slaveId: entry.slaveId, masterTargetId: entry.masterTargetId, newTargetId: candidate.targetId }, 'RECONCILE: mapped late native popup');
  }
  if (entry.masterTargetId !== controller.activeMasterTab) {
    try {
      await controller._enforceSlaveFocusOnActiveTab(entry.slaveId);
    } catch (err) {
      logger.debug({ error: err.message }, 'RECONCILE: enforce focus failed');
    }
  }
  pendingPopupReconciliations.delete(key);
  return true;
}

async function reconcilePendingPopups() {
  if (pendingPopupReconciliations.size === 0) return;
  const keys = Array.from(pendingPopupReconciliations.keys());
  await Promise.all(keys.map(k => tryReconcileOnePending(k).catch(() => false)));
}

/**
 * Обновить состояние master-target и вернуть новое state (или null, если
 * URL/тип не изменились). При изменении увеличивается revision.
 */
function updateMasterTabState(masterTargetId, url, type) {
  const prev = masterTabStates.get(masterTargetId);
  if (prev && prev.url === url && prev.type === type) return null;
  const state = { url, type, revision: (prev ? prev.revision : 0) + 1 };
  masterTabStates.set(masterTargetId, state);
  return state;
}

function _hasUnmappedSlave(masterTargetId) {
  for (const slaveId of controller.slaves.keys()) {
    if (!controller.getSlaveTabForMaster(masterTargetId, slaveId)) return true;
  }
  return false;
}

/**
 * Запустить pair-sync по всем slave для master-target. Не более одного Promise
 * на пару: существующая операция после каждого await перечитывает последнюю
 * revision и применяет актуальное состояние.
 */
function triggerMasterTabSync(masterTargetId) {
  const state = masterTabStates.get(masterTargetId);
  if (!state) return;
  controller.registerMasterTab(masterTargetId);
  for (const slaveId of controller.slaves.keys()) {
    const key = `${masterTargetId}:${slaveId}`;
    if (pendingTabSyncs.has(key)) continue;
    const promise = _syncTabPair(masterTargetId, slaveId);
    pendingTabSyncs.set(key, promise);
    promise.catch(err => logger.error({ masterTargetId, slaveId, error: err.message }, 'SYNC: pair sync error'));
    promise.finally(() => {
      if (pendingTabSyncs.get(key) === promise) pendingTabSyncs.delete(key);
    });
  }
}

/**
 * Операция sync одной пары `masterTargetId:slaveId`. Детерминированно применяет
 * последнее состояние из masterTabStates (цикл в той же Promise до актуальной
 * revision). HTTP discovery/attach — максимум 3 попытки с интервалом 200 мс.
 */
async function _syncTabPair(masterTargetId, slaveId) {
  const key = `${masterTargetId}:${slaveId}`;
  let failures = 0;
  for (;;) {
    if (pendingMasterTabClosures.has(masterTargetId)) return;
    const state = masterTabStates.get(masterTargetId);
    if (!state) return;
    const { type, revision } = state;

    if (type === 'zerion-popup') {
      await _handlePopupForPair(masterTargetId, slaveId, state.url);
      pairAppliedRevision.set(key, revision);
      return;
    }
    if (type === 'other-extension') {
      pairAppliedRevision.set(key, revision);
      return;
    }
    if (pairAppliedRevision.get(key) === revision) return;

    const outcome = await _applyPairState(masterTargetId, slaveId, state);
    if (outcome === 'applied') {
      pairAppliedRevision.set(key, revision);
      const latest = masterTabStates.get(masterTargetId);
      if (!latest || latest.revision === revision) return;
      failures = 0;
      continue;
    }
    failures += 1;
    if (failures >= 3) {
      logger.warn({ masterTargetId, slaveId, type }, 'SYNC: pair sync gave up after 3 retries (runtime/discovery unavailable)');
      return;
    }
    await new Promise(r => setTimeout(r, 200));
  }
}

/**
 * Применить текущее состояние пары: найти/создать/навигировать ровно один
 * slave target. Возвращает 'applied' или 'retry'.
 */
async function _applyPairState(masterTargetId, slaveId, state) {
  const key = `${masterTargetId}:${slaveId}`;
  const { url, type } = state;
  const expectedUrl = await _expectedSlaveUrl(slaveId, url, type);
  if (type !== 'new-tab' && !expectedUrl) return 'retry';

  const existing = controller.getSlaveTabForMaster(masterTargetId, slaveId);
  if (existing) {
    // Существующий mapping: текущий URL проверяется через HTTP /json. Совпадает →
    // не навигировать; отличается/не определён → навигировать ровно один раз.
    const needsNavigation = await _existingTargetNeedsNavigation(slaveId, existing, type, expectedUrl);
    return _applyMapping(masterTargetId, slaveId, key, existing, type, expectedUrl, needsNavigation);
  }

  const created = createdSyncTargets.get(key);
  if (created) {
    controller.mapTab(masterTargetId, slaveId, created.targetId);
    // Target создан ранее. Если он создан с текущим expectedUrl — повторный
    // Page.navigate не нужен. Иначе (new-tab blank → реальный URL, или URL
    // изменился) навигировать один раз.
    const needsNavigation = _createdTargetNeedsNavigation(type, expectedUrl, created.url);
    return _applyMapping(masterTargetId, slaveId, key, created.targetId, type, expectedUrl, needsNavigation);
  }

  const candidate = await _findIdentityCandidate(slaveId, type, expectedUrl);
  if (candidate === 'retry') return 'retry';
  if (candidate && candidate !== 'ambiguous') {
    await cdpManager.attachToExistingTarget(slaveId, candidate.targetId);
    controller.mapTab(masterTargetId, slaveId, candidate.targetId);
    // Identity candidate уже имеет expectedUrl: attach/map без Page.navigate.
    return _applyMapping(masterTargetId, slaveId, key, candidate.targetId, type, expectedUrl, false);
  }

  // Ноль кандидатов или неоднозначность (2+) — создать ровно один target.
  const createUrl = type === 'new-tab' ? 'about:blank' : (expectedUrl || 'about:blank');
  const slaveTargetId = await cdpManager.createTab(slaveId, createUrl);
  if (!slaveTargetId) return 'retry';
  controller.mapTab(masterTargetId, slaveId, slaveTargetId);
  createdSyncTargets.set(key, { targetId: slaveTargetId, url: createUrl });
  // Target создан непосредственно с expectedUrl (или about:blank для new-tab):
  // повторная navigation не нужна.
  return _applyMapping(masterTargetId, slaveId, key, slaveTargetId, type, expectedUrl, false);
}

async function _applyMapping(masterTargetId, slaveId, key, slaveTargetId, type, expectedUrl, needsNavigation) {
  let session = _getAttachedSession(slaveId, slaveTargetId);
  if (!session) {
    session = await cdpManager.attachToExistingTarget(slaveId, slaveTargetId);
  }
  if (!session) return 'retry';
  if (needsNavigation && expectedUrl) {
    const result = await cdpManager.navigateToSession(slaveId, session.sessionId, expectedUrl);
    logger.info({ slaveId, slaveTargetId, masterTargetId, url: expectedUrl }, 'SYNC: navigated slave session');
    // contextReady:false → pair ещё не applied; _syncTabPair повторит попытку.
    if (result && result.contextReady === false) return 'retry';
  }
  return 'applied';
}

/**
 * Решение о navigation для существующего mapping: текущий URL target через
 * HTTP /json сравнивается с expectedUrl. Target не найден — навигировать
 * консервативно (URL определить нельзя).
 */
async function _existingTargetNeedsNavigation(slaveId, slaveTargetId, type, expectedUrl) {
  if (type === 'new-tab') return false;
  if (!expectedUrl) return false;
  let tabs;
  try {
    tabs = await cdpManager.getHttpTabs(slaveId);
  } catch {
    return true;
  }
  const target = tabs.find(t => t.targetId === slaveTargetId);
  if (!target) return true;
  return normalizeUrl(target.url) !== normalizeUrl(expectedUrl);
}

/**
 * Решение о navigation для target, созданного обычным sync. Создан с текущим
 * expectedUrl (или new-tab blank с null) → navigation не нужна. URL изменился с
 * момента создания → нужна ровно одна navigation.
 */
function _createdTargetNeedsNavigation(type, expectedUrl, createdUrl) {
  if (type === 'new-tab') return false;
  if (!expectedUrl) return false;
  if (createdUrl && normalizeUrl(createdUrl) === normalizeUrl(expectedUrl)) return false;
  return true;
}

function _getAttachedSession(slaveId, slaveTargetId) {
  const bc = cdpManager.browserConnections.get(slaveId);
  return bc ? bc.targetSessions.get(slaveTargetId) || null : null;
}

/**
 * Identity-based поиск существующего незамапленного slave-target.
 * Принимает существующий target только если найден ровно один кандидат с
 * ожидаемым типом и нормализованным URL. Ноль → создать новый. Два и более →
 * неоднозначность: создать новый, существующие не закрывать.
 */
async function _findIdentityCandidate(slaveId, type, expectedUrl) {
  const mappedIds = _getMappedSlaveTabIds(slaveId);
  const tabs = await cdpManager.getHttpTabs(slaveId);
  const unmapped = tabs.filter(t => t.type === 'page' && !mappedIds.has(t.targetId));

  if (type === 'new-tab') {
    const candidates = unmapped.filter(t => isNewTabUrl(t.url));
    if (candidates.length === 1) return candidates[0];
    if (candidates.length === 0) return null;
    return 'ambiguous';
  }

  if (!expectedUrl) return 'retry';
  const norm = normalizeUrl(expectedUrl);
  const candidates = unmapped.filter(t => normalizeUrl(t.url) === norm);
  if (candidates.length === 1) return candidates[0];
  if (candidates.length === 0) return null;
  return 'ambiguous';
}

/**
 * Переход пары в popup flow: закрывает синтетический target (если mapping создан
 * обычным sync), удаляет slave-связь и запускает native-popup reconciliation.
 */
async function _handlePopupForPair(masterTargetId, slaveId, masterUrl) {
  const key = `${masterTargetId}:${slaveId}`;
  const existing = controller.getSlaveTabForMaster(masterTargetId, slaveId);
  const syntheticEntry = createdSyncTargets.get(key);
  const synthetic = syntheticEntry ? syntheticEntry.targetId : null;
  if (existing && synthetic === existing) {
    try {
      cdpManager.closeTarget(slaveId, existing);
      logger.info({ slaveId, slaveTargetId: existing, masterTargetId }, 'SYNC: closed synthetic tab for popup transition');
    } catch (e) {
      logger.warn({ slaveId, error: e.message }, 'SYNC: close synthetic tab failed');
    }
    controller.unmapSlaveTab(masterTargetId, slaveId);
    createdSyncTargets.delete(key);
  } else if (existing) {
    controller.unmapSlaveTab(masterTargetId, slaveId);
  }
  const info = parseChromeExtensionUrl(masterUrl);
  const expectedPathname = info ? info.pathname : '/';
  const masterRuntimeId = await getZerionRuntimeIdForProfile(controller.masterId);
  const nativeTab = await _findNativeSlaveTab(slaveId, masterUrl);
  if (nativeTab) {
    await cdpManager.attachToExistingTarget(slaveId, nativeTab.targetId);
    controller.mapTab(masterTargetId, slaveId, nativeTab.targetId);
    if (masterTargetId !== controller.activeMasterTab) {
      await controller._enforceSlaveFocusOnActiveTab(slaveId);
    }
    logger.info({ slaveId, slaveTargetId: nativeTab.targetId }, 'SYNC: mapped native slave popup');
    pendingPopupReconciliations.delete(key);
    return;
  }
  const slaveRuntimeId = await getZerionRuntimeIdForProfile(slaveId);
  registerPendingPopupSync(masterTargetId, masterUrl, slaveId, expectedPathname, slaveRuntimeId, masterRuntimeId);
}

async function _ensureMasterAttached(masterTargetId) {
  if (attachedMasterTabs.has(masterTargetId)) return;
  const masterBc = cdpManager.browserConnections.get(controller.masterId);
  if (masterBc && !masterBc.targetSessions.has(masterTargetId)) {
    await cdpManager.attachToExistingTarget(controller.masterId, masterTargetId);
  }
  attachedMasterTabs.add(masterTargetId);
}

/**
 * Поиск нативного таба в слейве, открытого от диспатченного ивента.
 *
 * В отличие от старой логики (сравнение /json с targetSessions), этот метод
 * сравнивает /json с уже замапленными в tabMapping табами слейва.
 *
 * Для Zerion-popup выполняет polling ~2–3 секунды с шагом 150–250 мс и
 * принимает только page-target, чей URL совпадает с ожидаемым Zerion extension
 * ID конкретного slave и pathname из master URL. Случайная немапленная
 * вкладка не принимается.
 *
 * Для обычных http(s) страниц сохраняет короткое ожидание (2 попытки, 150 мс).
 *
 * @param {string} slaveId
 * @param {string} expectedUrl - URL master-popup для режима Zerion
 * @returns {Promise<{targetId: string, url: string}|null>}
 */
async function _findNativeSlaveTab(slaveId, expectedUrl) {
  if (expectedUrl && expectedUrl.startsWith('chrome-extension://')) {
    const masterInfo = getChromeExtensionInfo(expectedUrl);
    if (masterInfo) {
      let isZerion = false;
      try {
        const masterRuntimeId = await getZerionRuntimeIdForProfile(controller.masterId);
        if (masterRuntimeId && masterInfo.extId === masterRuntimeId) isZerion = true;
      } catch (err) {
        logger.debug({ error: err.message }, 'Failed to check Zerion popup');
      }
      if (isZerion) {
        let slaveRuntimeId;
        try {
          slaveRuntimeId = await getZerionRuntimeIdForProfile(slaveId);
        } catch {
          slaveRuntimeId = null;
        }
        if (!slaveRuntimeId) {
          logger.warn({ slaveId }, 'Could not resolve Zerion runtime for slave');
          return null;
        }
        const expectedPathname = masterInfo.pathname;
        const attempts = Math.ceil(POPUP_INITIAL_WAIT_MS / POPUP_POLL_INTERVAL_MS);
        for (let attempt = 0; attempt < attempts; attempt++) {
          const slaveTabs = await cdpManager.getHttpTabs(slaveId);
          const mappedIds = _getMappedSlaveTabIds(slaveId);
          const candidate = slaveTabs.find(t => {
            if (t.type !== 'page') return false;
            if (mappedIds.has(t.targetId)) return false;
            const candInfo = getChromeExtensionInfo(t.url);
            if (!candInfo) return false;
            return candInfo.extId === slaveRuntimeId && candInfo.pathname === expectedPathname;
          });
          if (candidate) return candidate;
          if (attempt < attempts - 1) await new Promise(r => setTimeout(r, POPUP_POLL_INTERVAL_MS));
        }
        return null;
      } else {
        return null;
      }
    }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const slaveTabs = await cdpManager.getHttpTabs(slaveId);
    const mappedIds = _getMappedSlaveTabIds(slaveId);
    const candidate = slaveTabs.find(t => t.type === 'page' && !mappedIds.has(t.targetId));
    if (candidate) return candidate;
    if (attempt === 0) await new Promise(r => setTimeout(r, 150));
  }
  return null;
}

function _getMappedSlaveTabIds(slaveId) {
  const ids = new Set();
  for (const [, bySlave] of controller.tabMapping) {
    const tid = bySlave.get(slaveId);
    if (tid) ids.add(tid);
  }
  return ids;
}

let discovering = false;

/**
 * Зарегистрировать master page target и запустить pair-sync по актуальному URL.
 * Повторная обработка идемпотентна (revision увеличивается только при изменении,
 * pair-операции не дублируются через pendingTabSyncs).
 */
async function _registerMasterState(masterTargetId, url) {
  if (!masterTargetId) return;
  const type = await classifyMasterUrl(url);
  const state = updateMasterTabState(masterTargetId, url, type);
  await _ensureMasterAttached(masterTargetId);
  if (state || _hasUnmappedSlave(masterTargetId)) {
    triggerMasterTabSync(masterTargetId);
  }
}

/**
 * Обнаружение master page targets через HTTP /json. Регистрирует ВСЕ известные
 * master targets независимо от наличия mappings и запускает identity-based
 * reconciliation по каждому slave (отдельная pending-операция на пару).
 */
async function discoverActiveTab() {
  if (!controller.active || !controller.masterId || discovering) return;
  discovering = true;
  try {
    const tabs = await cdpManager.getHttpTabs(controller.masterId);
    if (tabs.length === 0) {
      await reconcilePendingPopups().catch(() => {});
      return;
    }
    for (const tab of tabs) {
      if (tab.type !== 'page') continue;
      controller.registerMasterTab(tab.targetId);
      await _registerMasterState(tab.targetId, tab.url);
    }
    await reconcilePendingPopups().catch(() => {});
  } catch (err) {
    logger.warn({ error: err.message }, 'DISCOVERY: getHttpTabs failed');
  } finally {
    discovering = false;
  }
}

// Listeners, зарегистрированные multi-control на singleton inputCapture.
// Ключ — имя события, значение — та же ссылка на функцию, которую передали в
// `inputCapture.on(...)`. Это позволяет снять ровно свои listeners через
// `inputCapture.off(name, handler)`, не трогая чужие и не вызывая
// `removeAllListeners()`. Listening monkey: mouse/wheel идут из CDP, клавиатура —
// из native hook через /os-keyboard и через inputCapture не проходит.
const inputListeners = new Map();

function wireInputToController() {
  if (inputListeners.size > 0) {
    logger.info('MULTI-CONTROL: Input already wired, skipping');
    return;
  }

  const handlers = {
    mouseMove: (event) => {
      if (controller.active) controller.onMouseMoved(event);
    },
    mouseDown: (event) => {
      if (controller.active) controller.onMousePressed(event);
    },
    mouseUp: (event) => {
      if (controller.active) controller.onMouseReleased(event);
    },
    wheel: (event) => {
      if (controller.active) controller.onWheel(event);
    },
    scroll: (event) => {
      if (controller.active) controller.scrollTo(event);
    },
  };

  for (const [name, handler] of Object.entries(handlers)) {
    inputCapture.on(name, handler);
    inputListeners.set(name, handler);
  }
  logger.info('MULTI-CONTROL: Input wired to controller');
}

function unwireInputFromController() {
  if (inputListeners.size === 0) return;
  for (const [name, handler] of inputListeners) {
    inputCapture.off(name, handler);
  }
  inputListeners.clear();
  logger.info('MULTI-CONTROL: Input unwired from controller');
}

function _isMasterTabInRegistry(targetId) {
  return targetId && controller.getTabIndex(targetId) !== -1;
}

/**
 * Фаза 1 закрытия master-вкладки: зафиксировать соседей и копию slave targets,
 * закрыть только сохранённые slave targets. Не трогает mapping/index/focus —
 * браузер master сам закроет таб. Идемпотентно.
 */
async function prepareMasterTabClosure(masterTargetId) {
  if (!masterTargetId || pendingMasterTabClosures.has(masterTargetId)) return;
  const idx = controller.getTabIndex(masterTargetId);
  const prevTabId = idx > 0 ? controller.tabIndex[idx - 1] : null;
  const nextTabId = (idx >= 0 && idx + 1 < controller.tabIndex.length) ? controller.tabIndex[idx + 1] : null;
  const bySlave = controller.tabMapping.get(masterTargetId);
  const slaveTargets = new Map();
  if (bySlave) {
    for (const [slaveId, slaveTargetId] of bySlave) slaveTargets.set(slaveId, slaveTargetId);
  }
  pendingMasterTabClosures.set(masterTargetId, { prevTabId, nextTabId, slaveTargets, fallbackTimer: null, finalized: false });
  logger.info({ masterTargetId, prevTabId, nextTabId, slaveCount: slaveTargets.size }, 'CLOSE: prepared master tab closure');
  for (const [slaveId, slaveTargetId] of slaveTargets) {
    try {
      cdpManager.closeTarget(slaveId, slaveTargetId);
    } catch (err) {
      logger.warn({ slaveId, slaveTargetId, error: err.message }, 'CLOSE: closeTarget failed');
    }
  }
}

/**
 * Фаза 2 закрытия master-вкладки (вызывается при master Target.targetDestroyed):
 * атомарно удаляет master-target и очищает sync/recovery state, затем либо
 * снимает pending без таймера (если активный tab уже изменён реальной
 * активацией), либо запускает один post-close fallback-таймер.
 */
function finalizeMasterTabClosure(masterTargetId) {
  const entry = pendingMasterTabClosures.get(masterTargetId);
  masterTabStates.delete(masterTargetId);
  for (const key of Array.from(pendingTabSyncs.keys())) {
    if (key.startsWith(masterTargetId + ':')) pendingTabSyncs.delete(key);
  }
  for (const key of Array.from(createdSyncTargets.keys())) {
    if (key.startsWith(masterTargetId + ':')) createdSyncTargets.delete(key);
  }
  for (const key of Array.from(pairAppliedRevision.keys())) {
    if (key.startsWith(masterTargetId + ':')) pairAppliedRevision.delete(key);
  }
  for (const key of Array.from(pendingPopupReconciliations.keys())) {
    if (key.startsWith(masterTargetId + ':')) pendingPopupReconciliations.delete(key);
  }
  attachedMasterTabs.delete(masterTargetId);
  controller.removeMasterTab(masterTargetId);

  if (!entry || entry.finalized) return;
  entry.finalized = true;
  if (controller.activeMasterTab !== masterTargetId && controller.activeMasterTab !== null) {
    // активный tab уже изменён реальным activation event
    if (entry.fallbackTimer) clearTimeout(entry.fallbackTimer);
    pendingMasterTabClosures.delete(masterTargetId);
    return;
  }
  if (entry.fallbackTimer) clearTimeout(entry.fallbackTimer);
  entry.fallbackTimer = setTimeout(() => {
    const current = pendingMasterTabClosures.get(masterTargetId);
    pendingMasterTabClosures.delete(masterTargetId);
    if (!current) return;
    let fallback = current.nextTabId;
    if (!_isMasterTabInRegistry(fallback)) fallback = current.prevTabId;
    if (!_isMasterTabInRegistry(fallback)) fallback = null;
    if (fallback) {
      logger.info({ masterTargetId, fallback }, 'CLOSE: activation fallback selecting neighbor');
      controller.setActiveMasterTab(fallback);
    } else {
      logger.info({ masterTargetId }, 'CLOSE: no live neighbor, active tab set to null');
      controller.activeMasterTab = null;
    }
  }, CLOSE_ACTIVATION_FALLBACK_MS);
}

/**
 * Обработка реального activation события master (binding focus). Отменяет все
 * post-close таймеры и корректирует активный tab + slave focus.
 */
function _handleMasterActivation(targetId) {
  if (!targetId) return;
  for (const [, entry] of pendingMasterTabClosures) {
    if (entry.fallbackTimer) {
      clearTimeout(entry.fallbackTimer);
      entry.fallbackTimer = null;
    }
  }
  pendingMasterTabClosures.clear();
  controller.setActiveMasterTab(targetId);
}

function handleMasterTabDestroyed(masterTargetId) {
  if (!pendingMasterTabClosures.has(masterTargetId)) {
    // Закрытие мышью/нативно без Ctrl+W: готовим closure, пока ID ещё в tabIndex.
    prepareMasterTabClosure(masterTargetId).catch(err => {
      logger.warn({ masterTargetId, error: err.message }, 'CLOSE: prepare closure failed');
    });
  }
  finalizeMasterTabClosure(masterTargetId);
}

function handleSlaveTabDestroyed(slaveId, targetId) {
  // Target, закрытый инициированным закрытием master (Ctrl+W/mouse), удаляет
  // только свою slave-связь: master lifecycle/registry и focus не трогаем.
  for (const [masterTargetId, entry] of pendingMasterTabClosures) {
    if (entry.slaveTargets.get(slaveId) === targetId) {
      controller.unmapSlaveTab(masterTargetId, slaveId);
      return;
    }
  }
  controller._unmapBySlaveTargetId(targetId);
}

router.get('/status', (req, res) => {
  res.json(controller.getStatus());
});

router.post('/start', async (req, res) => {
  const { masterId } = req.body;

  if (!masterId) {
    return res.status(400).json({ error: 'Поле masterId обязательно' });
  }

  const port = getCdpPort(masterId);
  if (!port) {
    return res.status(412).json({ error: 'CDP порт недоступен. Убедитесь, что профиль запущен.' });
  }

  try {
    cdpManager.onEvent = (profileId, event, sessionId) => {
      if (profileId !== masterId || !controller.active) return;
      logger.debug({
        eventType: event.type,
        sessionId,
        activeMasterTab: controller.activeMasterTab,
      }, 'MC-EVENT: received from master');

      const targetId = cdpManager.targetBySid.get(sessionId);
      if (!targetId) return;
      if (event.type === 'tabActivated') {
        // Реальное focus/activation событие master (binding visibilitychange).
        _handleMasterActivation(targetId);
        return;
      }
      // Ввод в конкретный tab тоже подтверждает его активность.
      _handleMasterActivation(targetId);
      inputCapture.injectFromCdp(event);
    };

    cdpManager.onNewTab = async (profileId, targetInfo, _newSession) => {
      if (!controller.active) return;

      if (profileId === masterId) {
        controller.markNewMasterTab(targetInfo.targetId);
        logger.info({ masterTargetId: targetInfo.targetId, url: targetInfo.url }, 'MULTI-CONTROL: master new tab auto-attached, syncing to slaves');
        await _registerMasterState(targetInfo.targetId, targetInfo.url);
        return;
      }

      // Slave extension target может совпасть с pending popup reconciliation.
      // Позиционного mapping по tabIndex больше нет — пары синхронизируются
      // только через pending-операции с известным masterTargetId.
      if (getChromeExtensionInfo(targetInfo.url)) {
        logger.info({ slaveId: profileId, targetId: targetInfo.targetId }, 'MULTI-CONTROL: slave extension target detected, checking pending popup reconciliation');
        for (const [key, entry] of pendingPopupReconciliations) {
          if (entry.slaveId !== profileId) continue;
          const candInfo = getChromeExtensionInfo(targetInfo.url);
          if (!candInfo) continue;
          if (entry.slaveRuntimeId && candInfo.extId !== entry.slaveRuntimeId) continue;
          if (candInfo.pathname !== entry.expectedPathname) continue;
          try {
            await tryReconcileOnePending(key);
          } catch (err) {
            logger.debug({ error: err.message }, 'onNewTab reconcile failed');
          }
          break;
        }
        return;
      }
    };

    cdpManager.onTabAttached = null;

    cdpManager.onNavigate = async (profileId, navUrl, sessionId) => {
      if (profileId !== masterId || !controller.active) return;
      logger.info({ masterId, url: navUrl, sessionId }, 'MULTI-CONTROL: master navigated, updating tab state');

      const masterTargetId = sessionId ? cdpManager.targetBySid.get(sessionId) : null;
      if (!masterTargetId) {
        logger.debug({ sessionId }, 'MULTI-CONTROL: navigation with unknown master target, skipping');
        return;
      }
      controller.registerMasterTab(masterTargetId);
      // Навигация — изменение URL, а не активация вкладки: активный tab меняется
      // только реальным focus/activation событием.
      await _registerMasterState(masterTargetId, navUrl);
    };

    cdpManager.onTabDestroyed = (profileId, targetId) => {
      if (!controller.active) {
        logger.warn({ profileId, targetId }, 'MC-DESTROYED: controller not active, skipping');
        return;
      }
      if (profileId === masterId) {
        logger.info({ masterTargetId: targetId, activeMasterTab: controller.activeMasterTab }, 'MC-DESTROYED: master tab destroyed');
        handleMasterTabDestroyed(targetId);
      } else {
        handleSlaveTabDestroyed(profileId, targetId);
      }
    };

    cdpManager.onTabActivated = null;

    await cdpManager.connect(masterId, port, { enableInput: true });

    const db = getDatabase();
    const pq = createProfileQueries(db);
    const profile = pq.getById(masterId);
    if (profile) {
      cdpManager.setWindowTitle(masterId, `${profile.name} [MASTER]`);
    }

    controller.setMaster(masterId);

    wireInputToController();
    inputCapture.start();

    discoverActiveTab();
    controller._discoveryTimer = setInterval(discoverActiveTab, 300);
    logger.info('MULTI-CONTROL: CDP input capture started for master');

    res.json({ status: 'active', masterId, mode: 'cdp' });
  } catch (err) {
    // Если запуск упал уже после подключения listeners, не оставляем обработчики,
    // чтобы частично запущенный режим не дублировал события при следующем старте.
    inputCapture.stop();
    unwireInputFromController();
    logger.error({ err: err.message }, 'Multi-control: failed to start');
    res.status(500).json({ error: `Ошибка запуска: ${err.message}` });
  }
});

router.post('/stop', async (req, res) => {
  if (controller._discoveryTimer) {
    clearInterval(controller._discoveryTimer);
    controller._discoveryTimer = null;
  }
  for (const [, entry] of pendingMasterTabClosures) {
    if (entry.fallbackTimer) clearTimeout(entry.fallbackTimer);
  }
  pendingMasterTabClosures.clear();
  masterTabStates.clear();
  pendingTabSyncs.clear();
  createdSyncTargets.clear();
  pairAppliedRevision.clear();
  attachedMasterTabs.clear();
  pendingPopupReconciliations.clear();
  createdPopupFallbackTargets.clear();
  runtimeIdCache.clear();
  inputCapture.stop();
  unwireInputFromController();
  cdpManager.onEvent = null;
  cdpManager.onNavigate = null;
  cdpManager.onNewTab = null;
  cdpManager.onTabAttached = null;
  cdpManager.onTabDestroyed = null;
  cdpManager.onTabActivated = null;
  cdpManager.disconnectAll();
  controller.stop();
  logger.info('MULTI-CONTROL: STOPPED');
  res.json({ status: 'stopped' });
});

router.post('/slave/add', async (req, res) => {
  const { profileId } = req.body;

  if (!profileId) {
    return res.status(400).json({ error: 'Поле profileId обязательно' });
  }

  if (!controller.getStatus().active) {
    return res.status(409).json({ error: 'Multi-control не активен' });
  }

  const port = getCdpPort(profileId);
  if (!port) {
    return res.status(412).json({ error: `CDP порт недоступен для ${profileId}` });
  }

  try {
    await cdpManager.connect(profileId, port, { enableInput: false });

    await controller.addSlave(profileId);

    // Identity-based initial reconciliation: регистрируем master page target и
    // запускаем pair-sync. Initial mapping master→slave создаётся только если
    // ожидаемый URL slave совпадает (иначе пара уходит в обычный reconciliation).
    const masterSession = cdpManager.sessions.get(controller.masterId);
    if (masterSession) {
      controller.registerMasterTab(masterSession.targetId);
      const masterTabs = await cdpManager.getHttpTabs(controller.masterId);
      const masterTab = masterTabs.find(t => t.targetId === masterSession.targetId);
      if (masterTab) {
        await _registerMasterState(masterTab.targetId, masterTab.url);
      }
    }

    const db = getDatabase();
    const pq = createProfileQueries(db);
    const profile = pq.getById(profileId);
    if (profile) {
      cdpManager.setWindowTitle(profileId, `${profile.name} [SYNC]`);
    }

    res.json({ status: 'added', profileId, slaveCount: controller.getStatus().slaveCount });
  } catch (err) {
    logger.error({ err: err.message }, `Multi-control: failed to connect CDP to slave ${profileId}`);
    res.status(500).json({ error: `Ошибка подключения CDP: ${err.message}` });
  }
});

router.post('/slave/remove', (req, res) => {
  const { profileId } = req.body;

  if (!profileId) {
    return res.status(400).json({ error: 'Поле profileId обязательно' });
  }

  cdpManager.disconnect(profileId);
  controller.removeSlave(profileId);
  for (const key of Array.from(pendingPopupReconciliations.keys())) {
    if (key.endsWith(`:${profileId}`)) pendingPopupReconciliations.delete(key);
  }
  for (const key of Array.from(createdPopupFallbackTargets.keys())) {
    if (key.endsWith(`:${profileId}`)) createdPopupFallbackTargets.delete(key);
  }
  for (const key of Array.from(pendingTabSyncs.keys())) {
    if (key.endsWith(`:${profileId}`)) pendingTabSyncs.delete(key);
  }
  for (const key of Array.from(createdSyncTargets.keys())) {
    if (key.endsWith(`:${profileId}`)) createdSyncTargets.delete(key);
  }
  for (const key of Array.from(pairAppliedRevision.keys())) {
    if (key.endsWith(`:${profileId}`)) pairAppliedRevision.delete(key);
  }
  runtimeIdCache.delete(profileId);
  res.json({ status: 'removed', profileId });
});

router.post('/window-position', (req, res) => {
  const { profileId, x, y, width, height } = req.body;
  if (!profileId) {
    return res.status(400).json({ error: 'Поле profileId обязательно' });
  }
  controller.setWindowPosition(profileId, x || 0, y || 0, width || 800, height || 600);
  res.json({ status: 'ok' });
});

router.get('/cdp-status', (req, res) => {
  const result = {};
  for (const [id] of controller.slaves) {
    result[id] = cdpManager.isConnected(id);
  }
  if (controller.masterId) {
    result[controller.masterId] = cdpManager.isConnected(controller.masterId);
  }
  res.json(result);
});

router.post('/os-keyboard', async (req, res) => {
  if (!controller.active) return res.json({ ok: true, skipped: 'inactive' });

  const event = req.body;

  // Native hook видит клавиатуру глобально: источник определяем по PID
  // foreground-окна из payload. Рассылаются только события, пришедшие из окна
  // master (PID master из профиля). Ввод из slave или событие с неизвестным PID
  // считаем локальным и не трогаем controller — иначе slave получит собственный
  // ввод повторно, а состояние клавиш рассинхронизируется.
  const masterPid = getMasterKeyboardPid();
  if (typeof event.sourcePid !== 'number' || event.sourcePid !== masterPid) {
    return res.json({ ok: true, skipped: 'source-not-master' });
  }

  logger.debug({
    type: event.type,
    activeMasterTab: controller.activeMasterTab,
    tabMappingSize: controller.tabMapping.size,
    hasActiveMapping: controller.activeMasterTab ? controller.tabMapping.has(controller.activeMasterTab) : false,
    slaveCount: controller.slaves.size,
  }, 'OS-KEYBOARD: received event');

  if (event.type === 'keyDown' && event.ctrlKey && !event.altKey && !event.metaKey) {
    const key = (event.key || '').toLowerCase();

    if (key === 't') {
      logger.info('OS-KEYBOARD: Ctrl+T detected, letting browser handle natively (discoverActiveTab will sync)');
      return res.json({ ok: true, action: 'skip' });
    }

    if (key === 'w') {
      logger.info({ activeMasterTab: controller.activeMasterTab }, 'OS-KEYBOARD: Ctrl+W detected, preparing two-phase closure');
      const activeTab = controller.activeMasterTab;
      if (activeTab) {
        // Фаза 1: фиксируем соседей и копию slave targets, закрываем только их.
        // Mapping/index/focus НЕ трогаем — браузер master сам закроет таб.
        await prepareMasterTabClosure(activeTab);
      }
      // Browser сам закроет master-таб (preventDefault для KeyW удалён из sync script)
      return res.json({ ok: true, action: 'closeTab' });
    }

    // Ctrl+R / Ctrl+Shift+R: mapped reload активной вкладки каждого slave.
    // R keyDown НЕ передаётся в обычный onKeyDown. Fire-and-forget: не блокируем
    // native-hook HTTP request долгим CDP timeout; ошибки slave логируются внутри.
    if (isPhysicalR(event)) {
      const ignoreCache = !!event.shiftKey;
      logger.info({ ignoreCache }, 'OS-KEYBOARD: Ctrl+R detected, reloading mapped slave tabs');
      controller.reloadActiveSlaves({ ignoreCache }).catch((err) => {
        logger.error({ error: err.message }, 'OS-KEYBOARD: mapped reload failed');
      });
      return res.json({ ok: true, action: 'reload' });
    }
  }

  // Перед Enter убеждаемся, что activeMasterTab актуален. Антидетект не сообщает
  // о нативно открытых табах через WS, поэтому polling /json может отставать на
  // ≤300мс. Enter критичен (навигация по адресу/отправка формы), остальные клавиши
  // только накапливаются в адресной строке. Без этого Enter уходит в устаревший таб.
  if (event.type === 'keyDown' && event.key === 'Enter') {
    await discoverActiveTab();
  }

  // R keyUp, пока Ctrl ещё нажат, не форвардим: R keyDown был обработан как mapped
  // reload, и славы получили бы несбалансированный keyUp. Обратный порядок
  // отпускания (Ctrl раньше R) редок и не требует глобального состояния клавиш.
  if (event.type === 'keyUp' && event.ctrlKey && !event.altKey && !event.metaKey && isPhysicalR(event)) {
    logger.debug('OS-KEYBOARD: R keyUp skipped while Ctrl held (Ctrl+R handled by mapped reload)');
    return res.json({ ok: true, action: 'skip' });
  }

  if (event.type === 'keyDown') {
    controller.onKeyDown(event);
  } else if (event.type === 'keyUp') {
    controller.onKeyUp(event);
  } else if (event.type === 'charInput') {
    // Printable text, вычисленный native hook'ом (ToUnicodeEx) с учётом раскладки.
    // Не логируем содержимое текста.
    controller.onCharInput({ text: event.text || '' });
  }

  res.json({ ok: true });
});

async function focusWindowByPid(pid) {
  const platform = process.platform;
  try {
    if (platform === 'linux') {
      const { stdout } = await execAsync(`xdotool search --pid ${pid} 2>/dev/null | head -1`);
      const windowId = stdout.trim();
      if (windowId) await execAsync(`xdotool windowactivate ${windowId}`);
    } else if (platform === 'darwin') {
      const { stdout } = await execAsync(`ps -p ${pid} -o comm= 2>/dev/null`);
      const appName = stdout.trim().replace(/\.app\/.*$/, '.app');
      if (appName) await execAsync(`osascript -e 'tell application "${appName}" to activate'`);
    } else if (platform === 'win32') {
      const ps = `Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinFocus {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);

    public static void Focus(uint targetPid) {
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
            if (!IsWindowVisible(hWnd)) return true;
            int len = GetWindowTextLength(hWnd);
            if (len <= 0) return true;
            uint pid = 0;
            GetWindowThreadProcessId(hWnd, out pid);
            if (pid == targetPid) {
                SetForegroundWindow(hWnd);
                return false;
            }
            return true;
        }, IntPtr.Zero);
    }
}
"@
[WinFocus]::Focus(${pid})
`;
      await runPowerShellScript(ps);
    }
  } catch (err) {
    logger.error({ err: err.message, pid }, 'Error focusing window by PID');
  }
}

router.post('/focus-windows', async (req, res) => {
  try {
    const db = getDatabase();
    const pq = createProfileQueries(db);
    const masterId = controller.masterId;
    const slaveIds = Array.from(controller.slaves.keys());
    const allIds = [...slaveIds, masterId].filter(Boolean);
    const pidMap = new Map();

    for (const id of allIds) {
      const profile = pq.getById(id);
      if (profile?.pid) pidMap.set(id, profile.pid);
    }

    for (const id of slaveIds) {
      const pid = pidMap.get(id);
      if (pid) {
        await focusWindowByPid(pid);
        await new Promise(r => setTimeout(r, 100));
      }
    }

    if (masterId) {
      const pid = pidMap.get(masterId);
      if (pid) {
        await new Promise(r => setTimeout(r, 150));
        await focusWindowByPid(pid);
      }
    }

    logger.info({ slavePids: slaveIds.filter(id => pidMap.has(id)).length, masterPid: pidMap.has(masterId) }, 'MULTI-CONTROL: focused sync windows by PID');
    res.json({ focused: true });
  } catch (err) {
    logger.error({ err: err.message }, 'MULTI-CONTROL: focus-windows failed');
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.wireInputToController = wireInputToController;
module.exports.unwireInputFromController = unwireInputFromController;
module.exports.getChromeExtensionInfo = getChromeExtensionInfo;
module.exports.getZerionRuntimeIdForProfile = getZerionRuntimeIdForProfile;
module.exports.isNewTabUrl = isNewTabUrl;
module.exports.parseChromeExtensionUrl = parseChromeExtensionUrl;
module.exports.normalizeUrl = normalizeUrl;
module.exports.translateExtensionUrl = translateExtensionUrl;
module.exports.translateProfileInfoUrl = translateProfileInfoUrl;
module.exports.classifyMasterUrl = classifyMasterUrl;
module.exports.updateMasterTabState = updateMasterTabState;
module.exports.triggerMasterTabSync = triggerMasterTabSync;
module.exports._syncTabPair = _syncTabPair;
module.exports._applyPairState = _applyPairState;
module.exports._findIdentityCandidate = _findIdentityCandidate;
module.exports._registerMasterState = _registerMasterState;
module.exports._expectedSlaveUrl = _expectedSlaveUrl;
module.exports._findNativeSlaveTab = _findNativeSlaveTab;
module.exports.prepareMasterTabClosure = prepareMasterTabClosure;
module.exports.finalizeMasterTabClosure = finalizeMasterTabClosure;
module.exports._handleMasterActivation = _handleMasterActivation;
module.exports.handleMasterTabDestroyed = handleMasterTabDestroyed;
module.exports.handleSlaveTabDestroyed = handleSlaveTabDestroyed;
module.exports.discoverActiveTab = discoverActiveTab;
module.exports.reconcilePendingPopups = reconcilePendingPopups;
module.exports.pendingPopupReconciliations = pendingPopupReconciliations;
module.exports.createdPopupFallbackTargets = createdPopupFallbackTargets;
module.exports.masterTabStates = masterTabStates;
module.exports.pendingTabSyncs = pendingTabSyncs;
module.exports.createdSyncTargets = createdSyncTargets;
module.exports.pairAppliedRevision = pairAppliedRevision;
module.exports.pendingMasterTabClosures = pendingMasterTabClosures;
module.exports.attachedMasterTabs = attachedMasterTabs;
