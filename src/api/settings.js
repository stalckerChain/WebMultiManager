const express = require('express');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { getDatabase } = require('../db');
const { createSystemConfigQueries } = require('../db/queries');
const { setToken, notifyToken } = require('./auth');
const { closeAllWebSocketClients } = require('../core/websocket');
const { logger } = require('../logger');

// WMM-20261014-01: chat_id allowlist parsing lives in notify/telegram.js
// (single source — same regex/cap as the notifier; no cycle: telegram
// never requires settings).
const { parseChatIds: parseTelegramChatIds } = require('../notify/telegram');

// WMM-20261015-02: bot language allowlist (single source with the
// notify layer; default ru — an absent/garbage key never breaks a send).
const { LANGS: TELEGRAM_LANGS, normalizeLang: normalizeTelegramLang } = require('../notify/i18n');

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

  // WMM-20261014-01: telegram notify settings (slice 1 — one-way sends).
  // GET is secret-free by contract: the bot token is write-only, GET
  // exposes only the boolean has_token plus the allowlist chat_ids.
  // WMM-20261015-02: telegram_lang (ru|en|zh, default ru) — the bot
  // language; GET exposes it as-is, absent key reads as 'ru'.
  const telegramToken = configQueries.get('telegram_bot_token') || '';
  const telegramChatIds = parseTelegramChatIds(configQueries.get('telegram_chat_ids') || '') || [];
  const telegramEnabled = configQueries.get('telegram_enabled') === '1';
  const telegramLang = normalizeTelegramLang(configQueries.get('telegram_lang'));

  res.json({
    parallelLimit,
    globalParallelLimit,
    proxy_check_parallel: proxyCheckParallel,
    proxyCheckParallel,
    telegram_enabled: telegramEnabled,
    telegram_has_token: telegramToken.length > 0,
    telegram_chat_ids: telegramChatIds,
    telegram_lang: telegramLang,
  });
});

router.put('/automation', (req, res) => {
  let { parallelLimit, global_parallel_limit, proxy_check_parallel, proxyCheckParallel } = req.body;
  // support both naming conventions
  if (global_parallel_limit === undefined && parallelLimit !== undefined) global_parallel_limit = parallelLimit;

  // WMM-20261014-01: telegram notify fields (write-only token semantics).
  // WMM-20261015-02: telegram_lang — strict lowercase enum, no
  // normalization ('DE' is 400, same discipline as the rest).
  const { telegram_enabled, telegram_bot_token, telegram_chat_ids, telegram_lang } = req.body;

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

  // WMM-20261014-01: telegram notify settings (slice 1). Token is
  // write-only: an empty string is an explicit reset (documented), a
  // non-empty string (≤500 chars) persists; GET never returns it. Chat ids
  // accept a CSV string or an array of numeric ids (≤20). All writes land
  // in system_config kv — no schema migration.
  let telegramChanged = false;
  if (telegram_enabled !== undefined) {
    if (typeof telegram_enabled !== 'boolean') {
      return res.status(400).json({ error: 'telegram_enabled must be a boolean' });
    }
    configQueries.set('telegram_enabled', telegram_enabled ? '1' : '0');
    telegramChanged = true;
  }
  if (telegram_bot_token !== undefined) {
    if (typeof telegram_bot_token !== 'string' || telegram_bot_token.length > 500) {
      return res.status(400).json({ error: 'telegram_bot_token must be a string up to 500 chars' });
    }
    if (telegram_bot_token.length === 0) {
      // Explicit reset: empty string clears the stored token.
      configQueries.delete('telegram_bot_token');
    } else {
      configQueries.set('telegram_bot_token', telegram_bot_token);
    }
    telegramChanged = true;
  }
  if (telegram_chat_ids !== undefined) {
    const parsed = parseTelegramChatIds(telegram_chat_ids);
    if (parsed === null) {
      return res.status(400).json({ error: 'telegram_chat_ids must be a CSV string or array of numeric chat ids (max 20)' });
    }
    configQueries.set('telegram_chat_ids', parsed.join(','));
    telegramChanged = true;
  }
  // WMM-20261015-02: bot language. Strict enum, case-sensitive (no
  // normalization) — 'RU' is 400 like any other invalid value; the
  // notify layer re-reads it per message, so the change is hot.
  if (telegram_lang !== undefined) {
    if (!TELEGRAM_LANGS.includes(telegram_lang)) {
      return res.status(400).json({ error: `telegram_lang must be one of ${TELEGRAM_LANGS.join(', ')}` });
    }
    configQueries.set('telegram_lang', telegram_lang);
    telegramChanged = true;
  }

  if (newLimit !== null) {
    try {
      const { notifyQueueConfigChanged, processQueue } = require('../services/profile-slot-queue');
      const fn = notifyQueueConfigChanged || processQueue;
      if (typeof fn === 'function') fn();
    } catch (_e) { /* ignore */ }
  }

  // WMM-20261014-01: hot-reload the notifier after a settings write — the
  // same best-effort pattern as notifyQueueConfigChanged above (the
  // notifier must never fail the request). reload() re-reads system_config
  // and (un)subscribes without a process restart.
  if (telegramChanged) {
    try {
      const { getTelegramNotifier } = require('../notify/telegram');
      const notifier = getTelegramNotifier && getTelegramNotifier();
      if (notifier && typeof notifier.reload === 'function') notifier.reload();
    } catch { /* notifications are best-effort; nothing to log */ }
  }

  logger.info({ parallelLimit: newLimit, proxyCheckParallel: newProxyParallel, telegramChanged }, 'Настройки автоматизации сохранены');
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
    configQueries.delete('cloakbrowser_version');
  }

  const current = getCloakBrowserVersion((key) => configQueries.get(key));
  logger.info({ version: current }, 'CloakBrowser version updated');

  res.json({ status: 'success', version: current });
});

// --- Log retention (WMM-20261216-02, TS §23.4) ---
// Mutable application config в KV (не env): GET/PUT параметров + ручной
// запуск очистки. Доступ session-owner (runtime-сторона авторизована
// Bearer-токеном шлюза); валидация диапазонов → 400, параллельный запуск
// → 409 CLEANUP_IN_PROGRESS.

// WMM-20261216-02 (TS §23.4): retention — mutable application config в KV
// (не env). Обращение через logMod (не деструктуризация) — тестовый seam:
// tests/unit/settings-retention.test.js патчит isLogCleanupInProgress для
// кейса 409. Дефолты равны старым константам, поведение не меняется до
// первого PUT.
const logMod = require('../logger');
const {
  LOG_RETENTION_DAYS_KEY,
  LOG_RETENTION_MAX_BYTES_KEY,
  LOG_CLEANUP_LAST_KEY,
  LOG_RETENTION_DAYS_MIN,
  LOG_RETENTION_DAYS_MAX,
  LOG_RETENTION_MAX_BYTES_MIN,
  LOG_RETENTION_MAX_BYTES_MAX,
  readLogRetention,
} = logMod;

function retentionDto(configQueries) {
  const { days, maxBytes } = readLogRetention(configQueries);
  const raw = configQueries.get(LOG_CLEANUP_LAST_KEY);
  let lastCleanup = null;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object'
        && typeof parsed.at === 'string'
        && Number.isFinite(Number(parsed.removed))
        && Number.isFinite(Number(parsed.freed_bytes))) {
        lastCleanup = { at: parsed.at, removed: Number(parsed.removed), freed_bytes: Number(parsed.freed_bytes) };
      }
    } catch { /* битый стамп → null */ }
  }
  // Имена полей — контракт TS §23.4 (FR2/§6): log_*.
  return {
    log_retention_days: days,
    log_retention_max_bytes: maxBytes,
    last_cleanup: lastCleanup,
  };
}

router.get('/retention', (req, res) => {
  try {
    const configQueries = createSystemConfigQueries(getDatabase());
    res.json(retentionDto(configQueries));
  } catch (err) {
    logger.error({ err: err.message }, 'Log retention read failed');
    res.status(500).json({ error: 'Failed to read log retention settings' });
  }
});

router.put('/retention', (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: 'INVALID_RETENTION: body must be an object' });
  }
  const { log_retention_days, log_retention_max_bytes } = body;
  if (log_retention_days === undefined && log_retention_max_bytes === undefined) {
    return res.status(400).json({ error: 'INVALID_RETENTION: provide log_retention_days and/or log_retention_max_bytes' });
  }

  if (log_retention_days !== undefined) {
    const n = Number(log_retention_days);
    if (!Number.isInteger(n) || n < LOG_RETENTION_DAYS_MIN || n > LOG_RETENTION_DAYS_MAX) {
      return res.status(400).json({
        error: `INVALID_RETENTION: log_retention_days must be an integer between ${LOG_RETENTION_DAYS_MIN} and ${LOG_RETENTION_DAYS_MAX}`,
      });
    }
  }
  if (log_retention_max_bytes !== undefined) {
    const n = Number(log_retention_max_bytes);
    if (!Number.isInteger(n) || n < LOG_RETENTION_MAX_BYTES_MIN || n > LOG_RETENTION_MAX_BYTES_MAX) {
      return res.status(400).json({
        error: `INVALID_RETENTION: log_retention_max_bytes must be an integer between ${LOG_RETENTION_MAX_BYTES_MIN} and ${LOG_RETENTION_MAX_BYTES_MAX}`,
      });
    }
  }

  try {
    const configQueries = createSystemConfigQueries(getDatabase());
    if (log_retention_days !== undefined) configQueries.set(LOG_RETENTION_DAYS_KEY, String(Number(log_retention_days)));
    if (log_retention_max_bytes !== undefined) configQueries.set(LOG_RETENTION_MAX_BYTES_KEY, String(Number(log_retention_max_bytes)));
    const dto = retentionDto(configQueries);
    logger.info({ log_retention_days: dto.log_retention_days, log_retention_max_bytes: dto.log_retention_max_bytes }, 'Log retention settings updated');
    res.json(dto);
  } catch (err) {
    logger.error({ err: err.message }, 'Log retention write failed');
    res.status(500).json({ error: 'Failed to save log retention settings' });
  }
});

router.post('/retention/run', (req, res) => {
  if (req.body !== undefined && req.body !== null && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
    return res.status(400).json({ error: 'Body must be empty' });
  }
  if (logMod.isLogCleanupInProgress()) {
    return res.status(409).json({ error: 'CLEANUP_IN_PROGRESS', message: 'Log cleanup is already running' });
  }
  try {
    const db = getDatabase();
    const configQueries = createSystemConfigQueries(db);
    const result = logMod.runLogCleanup({ db, configQueries, logger });
    res.json({ ...result, last_cleanup: retentionDto(configQueries).last_cleanup });
  } catch (err) {
    if (err && err.code === 'CLEANUP_IN_PROGRESS') {
      return res.status(409).json({ error: 'CLEANUP_IN_PROGRESS', message: 'Log cleanup is already running' });
    }
    logger.error({ err: err.message }, 'Manual log cleanup failed');
    res.status(500).json({ error: 'Log cleanup failed' });
  }
});

module.exports = router;
