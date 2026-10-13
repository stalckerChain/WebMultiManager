const express = require('express');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { getDatabase } = require('../db');
const { createSystemConfigQueries } = require('../db/queries');
const { setToken, notifyToken } = require('./auth');
const { closeAllWebSocketClients } = require('../core/websocket');
const { logger } = require('../logger');

function resolvePath(p) {
  if (!p || typeof p !== 'string') return '';
  p = p.trim();
  if (p.startsWith('~')) {
    p = path.join(os.homedir(), p.slice(1));
  }
  return path.resolve(p);
}

const router = express.Router();

router.post('/api-token/regenerate', (req, res) => {
  const db = getDatabase();
  const configQueries = createSystemConfigQueries(db);
  const newToken = crypto.randomBytes(32).toString('hex');

  configQueries.set('api_token', newToken);
  setToken(newToken);
  closeAllWebSocketClients();
  notifyToken(newToken);

  logger.info('API token regenerated');
  res.json({ token: newToken });
});

// WMM-20261010-04 slice 2: the legacy stAuto0 settings shoulder (stAuto0Path/
// pythonPath/availableProjects) was deleted with the legacy automation
// surface. Only the queue limits remain — the live profile slot queue
// (services/profile-slot-queue.js) reads them from system_config.
// WMM-20261013-02: proxy_check_parallel — ширина воркер-пула фоновой
// операции распределения (src/services/proxy-distribute.js). Тот же
// паттерн лимитов (оба нейминга), clamp 1..10, дефолт 5; чтение — на
// старте операции (настройка со следующего preview).
router.get('/automation', (req, res) => {
  const db = getDatabase();
  const configQueries = createSystemConfigQueries(db);

  // global_parallel_limit is primary, fallback to legacy parallel_limit
  let parallelLimit = parseInt(configQueries.get('global_parallel_limit'), 10);
  if (!Number.isInteger(parallelLimit) || parallelLimit < 1 || parallelLimit > 20) {
    parallelLimit = parseInt(configQueries.get('parallel_limit'), 10) || 2;
  }
  const globalParallelLimit = parallelLimit;

  const proxyCheckParallelRaw = parseInt(configQueries.get('proxy_check_parallel'), 10);
  const proxyCheckParallel = (!Number.isInteger(proxyCheckParallelRaw) || proxyCheckParallelRaw < 1 || proxyCheckParallelRaw > 10)
    ? 5
    : proxyCheckParallelRaw;

  res.json({ parallelLimit, globalParallelLimit, proxy_check_parallel: proxyCheckParallel, proxyCheckParallel });
});

router.put('/automation', (req, res) => {
  let { parallelLimit, global_parallel_limit, proxy_check_parallel, proxyCheckParallel } = req.body;
  // support both naming conventions
  if (global_parallel_limit === undefined && parallelLimit !== undefined) global_parallel_limit = parallelLimit;

  const db = getDatabase();
  const configQueries = createSystemConfigQueries(db);

  let newLimit = null;
  if (global_parallel_limit !== undefined) {
    const n = parseInt(global_parallel_limit, 10);
    if (!Number.isInteger(n) || n < 1 || n > 20) {
      return res.status(400).json({ error: 'global_parallel_limit must be integer 1..20' });
    }
    configQueries.set('global_parallel_limit', String(n));
    configQueries.set('parallel_limit', String(n));
    newLimit = n;
  } else if (parallelLimit !== undefined) {
    const n = parseInt(parallelLimit, 10);
    if (!Number.isInteger(n) || n < 1 || n > 20) {
      return res.status(400).json({ error: 'parallel_limit must be integer 1..20' });
    }
    configQueries.set('global_parallel_limit', String(n));
    configQueries.set('parallel_limit', String(n));
    newLimit = n;
  }

  let newProxyParallel = null;
  if (proxy_check_parallel === undefined && proxyCheckParallel !== undefined) proxy_check_parallel = proxyCheckParallel;
  if (proxy_check_parallel !== undefined) {
    const n = parseInt(proxy_check_parallel, 10);
    if (!Number.isInteger(n) || n < 1 || n > 10) {
      return res.status(400).json({ error: 'proxy_check_parallel must be integer 1..10' });
    }
    configQueries.set('proxy_check_parallel', String(n));
    newProxyParallel = n;
  }

  if (newLimit !== null) {
    try {
      const { notifyQueueConfigChanged, processQueue } = require('../services/profile-slot-queue');
      const fn = notifyQueueConfigChanged || processQueue;
      if (typeof fn === 'function') fn();
    } catch (_e) { /* ignore */ }
  }

  logger.info({ parallelLimit: newLimit, proxyCheckParallel: newProxyParallel }, 'Настройки автоматизации сохранены');
  res.json({ status: 'success' });
});

// --- CloakBrowser Version ---

const { detectVersionFromCache, getCloakBrowserVersion, DEFAULT_VERSION } = require('../core/cloakbrowser-version');

router.get('/cloakbrowser-version', (req, res) => {
  const db = getDatabase();
  const configQueries = createSystemConfigQueries(db);

  const manual = configQueries.get('cloakbrowser_version') || '';
  const detected = detectVersionFromCache();
  const current = getCloakBrowserVersion((key) => configQueries.get(key));

  res.json({
    manual,
    detected,
    current,
    default: DEFAULT_VERSION,
  });
});

router.put('/cloakbrowser-version', (req, res) => {
  const db = getDatabase();
  const configQueries = createSystemConfigQueries(db);

  const { version } = req.body;

  if (version && !/^\d+\.\d+\.\d+/.test(version)) {
    return res.status(400).json({ error: 'Невалидный формат версии. Ожидается: major.minor.patch (например 146.0.7680)' });
  }

  if (version) {
    configQueries.set('cloakbrowser_version', version);
  } else {
    configQueries.del('cloakbrowser_version');
  }

  const current = getCloakBrowserVersion((key) => configQueries.get(key));
  logger.info({ version: current }, 'CloakBrowser version updated');

  res.json({ status: 'success', version: current });
});

module.exports = router;
