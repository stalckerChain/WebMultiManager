'use strict';

/**
 * Telegram notifications + inbound commands (WMM-20261014-01 slice 1
 * one-way; WMM-20261014-02 slice 2: getUpdates loop + /status /profiles
 * /help).
 *
 * Security invariants:
 * - Endpoint is the module constant https://api.telegram.org — never read
 *   from config or input (SSRF).
 * - The bot token is write-only in settings, stored in system_config
 *   plaintext (same boundary as api_token), never logged, never in
 *   messages, never in error payloads.
 * - Sends go ONLY to chat_ids from the server-side config (allowlist);
 *   inbound messages from chats outside the allowlist are ignored
 *   without an oracle (identical silence; only the chat_id is logged —
 *   never stranger text/username).
 * - Message bodies and command replies are allowlisted summaries
 *   (status/ids/counters/codes, profile name+status) — never tokens,
 *   CDP endpoints, manifest, cookies, env, proxy credentials or profile
 *   paths (grep-gated in tests).
 * - Without enabled+token+chat_ids: ZERO network calls (fetch mock count
 *   test).
 * - Notifications are best-effort: a send failure never throws into the
 *   executor or the scheduler tick. Commands are read-only by
 *   construction: the router has no db handle.
 */

const { logger } = require('../logger');
const { createCommandRouter } = require('./commands');

// Fixed egress point — the only place api.telegram.org may appear in src/
// (grep-gated: `grep -rn "api.telegram.org" src/ | grep -v notify/telegram`
// must be empty).
const TELEGRAM_API_BASE = 'https://api.telegram.org';
const DEDUP_CAP = 1000;
const MAX_ERROR_SNIPPET = 200;
const MAX_CHAT_IDS = 20;
const CHAT_ID_RE = /^-?\d{5,20}$/;
const REQUEST_TIMEOUT_MS = 10000;
// WMM-20261014-02: long-poll timeout for getUpdates. Bot API caps this at
// 50; 30s keeps a server-side response inside every realistic proxy idle
// window. The HTTP client timeout must exceed it (+5s slack).
const POLL_TIMEOUT_S = 30;
const POLL_REQUEST_TIMEOUT_MS = (POLL_TIMEOUT_S + 5) * 1000;
// Backoff ladder: 1s ×2 … 60s cap, reset on any successful poll.
const BACKOFF_INITIAL_MS = 1000;
const BACKOFF_MAX_MS = 60000;
// Minimum interval between successful polls. The Bot API long poll holds
// the connection ~30s server-side, so this is a floor, not a throttle —
// it only matters when getUpdates returns instantly (constant traffic or
// a proxy that does not hold the connection), where it prevents a hot
// spin against the API and paces processing deterministically.
const MIN_POLL_INTERVAL_MS = 1000;
// WMM-20261014-01 (review): tick-failure spam suppression — the same
// error text repeats every tick (crash-loop); suppress identical text
// more often than once per TICK_SUPPRESS_MS. A different error always
// sends immediately.
const TICK_SUPPRESS_MS = 15 * 60 * 1000;

const STATUS_ICON = {
  completed: '✅',
  partial: '⚠️',
  failed: '❌',
  cancelled: '🚫',
  timed_out: '⏱️',
};

function parseChatIds(raw) {
  if (raw === undefined || raw === null) return [];
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'string') {
    list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  }
  const seen = new Set();
  const ids = [];
  for (const item of list) {
    const id = String(item).trim();
    if (!CHAT_ID_RE.test(id)) return null;
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length > MAX_CHAT_IDS) return null;
  }
  return ids;
}

function readConfig(db) {
  const { createSystemConfigQueries } = require('../db/queries');
  const configQueries = createSystemConfigQueries(db);
  const enabled = configQueries.get('telegram_enabled') === '1';
  const token = configQueries.get('telegram_bot_token') || '';
  const chatIds = parseChatIds(configQueries.get('telegram_chat_ids') || '') || [];
  return {
    enabled,
    hasToken: token.length > 0,
    token,
    chatIds,
  };
}

function truncate(text, max) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function formatRunFinished(payload) {
  const icon = STATUS_ICON[payload.status] || 'ℹ️';
  const lines = [
    `${icon} Automation run ${payload.status}`,
    `Project: ${payload.projectId || '—'}`,
    `Run: ${payload.runId}`,
    `Tasks: ${payload.totals.total} total, ${payload.totals.completed} completed, ${payload.totals.failed} failed, ${payload.totals.cancelled} cancelled`,
  ];
  if (Array.isArray(payload.failedTasks) && payload.failedTasks.length > 0) {
    lines.push('Failed tasks:');
    for (const t of payload.failedTasks.slice(0, 10)) {
      lines.push(`- ${t.taskId} (profile ${t.profileId}): ${t.errorCode || 'unknown'}`);
    }
  }
  return lines.join('\n');
}

function formatTickFailed(payload) {
  return `❌ Scheduler tick failed\n${truncate(payload.error, MAX_ERROR_SNIPPET)}`;
}

// Abortable sleep: stop()/reload() must interrupt the backoff wait instead
// of blocking shutdown for up to 60s (WMM-20261014-02 §4).
function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new Error('aborted'));
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

class TelegramNotifier {
  constructor({ db, events, fetch = globalThis.fetch, commandRouter = null } = {}) {
    this.db = db;
    this.events = events || null;
    this.fetch = fetch;
    // WMM-20261014-02: inbound command router (read-only facade + send).
    // Default: the facade reads are wired in start() from the db; tests
    // inject a stub router via deps.
    this.commandRouter = commandRouter;
    this.offRun = null;
    this.offTick = null;
    this.started = false;
    this.dedup = new Set();
    this.lastTickText = null;
    this.lastTickAt = null;
    // getUpdates loop state (slice 2).
    this.pollAbort = null;         // AbortController of the live poll loop
    this.halted = false;           // 401/403 — restart only via reload()
    this.offset = null;            // last processed update_id + 1
    this.seenUpdateIds = new Set(); // redelivery dedup, FIFO cap
    this.backoffMs = BACKOFF_INITIAL_MS;
  }

  loadConfig() {
    if (!this.db) return { enabled: false, hasToken: false, token: '', chatIds: [] };
    return readConfig(this.db);
  }

  /**
   * Subscribe to the two slice-1 event types. No-op when disabled or no
   * token (zero subscriptions, zero sends). Reload-safe: off() first.
   * WMM-20261014-02: additionally launches the getUpdates loop when
   * enabled+token (halted state is preserved until reload()).
   */
  start() {
    const config = this.loadConfig();
    if (!config.enabled || !config.hasToken) {
      // Explicitly unsubscribed while disabled: reload() from a previous
      // enabled state must not leave stale subscribers or a live loop.
      this.stop();
      return;
    }
    if (this.halted) return; // 401/403 halt — restart only via reload()
    if (this.offRun || this.offTick) return; // already subscribed
    if (!this.events) return;
    this.offRun = this.events.on('run.finished', (payload) => this._sendRunFinished(payload));
    this.offTick = this.events.on('scheduler.tick_failed', (payload) => this._sendTickFailed(payload));
    this.started = true;
    this._startPollLoop(config);
  }

  stop() {
    if (this.offRun) { this.offRun(); this.offRun = null; }
    if (this.offTick) { this.offTick(); this.offTick = null; }
    if (this.pollAbort) { this.pollAbort.abort(); this.pollAbort = null; }
    this.started = false;
  }

  reload() {
    this.stop();
    this.halted = false;
    this.start();
  }

  _dedupKey(type, key) {
    return `${type}:${key}`;
  }

  _isDuplicate(type, key) {
    const id = this._dedupKey(type, key);
    if (this.dedup.has(id)) return true;
    this.dedup.add(id);
    if (this.dedup.size > DEDUP_CAP) {
      // FIFO cap: drop the oldest insertion to bound memory.
      const oldest = this.dedup.values().next().value;
      this.dedup.delete(oldest);
    }
    return false;
  }

  async _sendMessage(chatId, text, token) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await this.fetch(`${TELEGRAM_API_BASE}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        logger.error({ err: truncate(body, MAX_ERROR_SNIPPET), status: res.status, component: 'notify-telegram' }, 'Telegram sendMessage failed');
      }
      return res.ok;
    } catch (err) {
      // Truncated error only — never the token, never the full body.
      logger.error({ err: truncate(err && err.message, MAX_ERROR_SNIPPET), component: 'notify-telegram' }, 'Telegram sendMessage request failed');
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  _sendRunFinished(payload) {
    const config = this.loadConfig();
    if (!config.enabled || !config.hasToken || config.chatIds.length === 0) return;
    if (this._isDuplicate('run', `${payload.runId}:${payload.status}`)) return;
    const text = formatRunFinished(payload);
    for (const chatId of config.chatIds) {
      void this._sendMessage(chatId, text, config.token);
    }
  }

  _sendTickFailed(payload) {
    const config = this.loadConfig();
    if (!config.enabled || !config.hasToken || config.chatIds.length === 0) return;
    const text = formatTickFailed(payload);
    // WMM-20261014-01 (review): crash-loop suppression — a lying tick
    // would otherwise message every 15s forever. Same text within the
    // window is dropped; a changed error text always goes out.
    const now = Date.now();
    if (this.lastTickText === text && this.lastTickAt !== null && now - this.lastTickAt < TICK_SUPPRESS_MS) {
      return;
    }
    this.lastTickText = text;
    this.lastTickAt = now;
    for (const chatId of config.chatIds) {
      void this._sendMessage(chatId, text, config.token);
    }
  }

  // ── WMM-20261014-02: inbound getUpdates loop ──────────────────────

  /**
   * Builds the read-only command facade over the runtime db (wired once
   * per start; the facade itself never mutates). Commands see allowlisted
   * projections only (listRecentRuns column allowlist lives in the query
   * layer). Tests inject `commandRouter` via deps instead.
   */
  _buildCommandFacade(db) {
    const { createAutomationV1Queries } = require('../db/automation-v1');
    const { createSchedulerV1Queries } = require('../scheduler/scheduler-v1');
    const { createProfileQueries } = require('../db/queries');
    const runQueries = createAutomationV1Queries(db);
    const schedulerQueries = createSchedulerV1Queries(db);
    const profileQueries = createProfileQueries(db);
    return {
      listRecentRuns: (limit) => runQueries.listRecentRuns(limit),
      getTaskCounts: (runId) => runQueries.getTasksByStatus(runId),
      getActiveSchedules: () => schedulerQueries.getActiveSchedules(new Date().toISOString()),
      // Projection allowlist: id/name/status only — never profile_path,
      // credentials or fingerprint data (grep-gated).
      listProfiles: () => profileQueries.getAll().map((p) => ({ id: p.id, name: p.name, status: p.status })),
    };
  }

  _startPollLoop(config) {
    if (!this.fetch || this.pollAbort) return;
    const controller = new AbortController();
    this.pollAbort = controller;
    const chatIdSet = new Set(config.chatIds);
    const send = (chatId, text) => this._sendMessage(chatId, text, config.token);
    let router = this.commandRouter;
    if (!router) {
      try {
        router = createCommandRouter({ queries: this._buildCommandFacade(this.db), send });
      } catch (err) {
        logger.error({ err: truncate(err && err.message, MAX_ERROR_SNIPPET), component: 'notify-telegram' }, 'Telegram command router unavailable — inbound commands disabled');
        this.pollAbort = null;
        return;
      }
    }
    // Fire-and-forget: the loop never throws into start()/bootstrap.
    void this._pollLoop(router, chatIdSet, config, controller.signal);
  }

  async _pollLoop(router, chatIdSet, config, signal) {
    while (!signal.aborted) {
      let updates = null;
      try {
        updates = await this._getUpdates(config, signal);
        this.backoffMs = BACKOFF_INITIAL_MS; // success resets the ladder
      } catch (err) {
        if (signal.aborted || (err && err.name === 'AbortError')) return; // stop()/reload()
        // 401/403: revoked or invalid token — halt instead of hammering.
        if (err && (err.status === 401 || err.status === 403)) {
          this.halted = true;
          this.started = false;
          logger.error({ component: 'notify-telegram' }, 'Telegram getUpdates rejected the bot token (401/403) — inbound loop halted until reload()');
          return;
        }
        // Network/API error: exponential backoff, then retry.
        logger.error({ err: truncate(err && err.message, MAX_ERROR_SNIPPET), component: 'notify-telegram' }, 'Telegram getUpdates failed — backing off');
        try {
          await abortableSleep(this.backoffMs, signal);
        } catch {
          return; // sleep interrupted by stop()
        }
        this.backoffMs = Math.min(this.backoffMs * 2, BACKOFF_MAX_MS);
        continue;
      }
      for (const update of updates) {
        if (signal.aborted) return;
        if (this._isDuplicateUpdate(update.update_id)) continue;
        if (this.offset === null || update.update_id >= this.offset) this.offset = update.update_id + 1;
        const message = update.message;
        if (!message || !message.chat || message.chat.id === undefined) continue;
        const chatId = String(message.chat.id);
        if (!chatIdSet.has(chatId)) {
          // Stranger: ignore WITHOUT an oracle — log only the chat_id,
          // never the text/username (may contain secrets).
          logger.info({ chatId, component: 'notify-telegram' }, 'Telegram message from a chat outside the allowlist — ignored');
          continue;
        }
        try {
          await router.route(message.text || '', chatId);
        } catch (err) {
          logger.error({ err: truncate(err && err.message, MAX_ERROR_SNIPPET), component: 'notify-telegram' }, 'Telegram command routing failed');
        }
      }
      // Floor between polls (see MIN_POLL_INTERVAL_MS): the real long
      // poll blocks server-side for ~30s, this only guards an instantly
      // returning getUpdates. Abortable so stop() never waits it out.
      try {
        await abortableSleep(MIN_POLL_INTERVAL_MS, signal);
      } catch {
        return; // sleep interrupted by stop()
      }
    }
  }

  async _getUpdates(config, signal) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), POLL_REQUEST_TIMEOUT_MS);
    // Abort the in-flight fetch when the loop is stopped mid-poll.
    const onOuterAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', onOuterAbort, { once: true });
    try {
      const params = new URLSearchParams({
        timeout: String(POLL_TIMEOUT_S),
        allowed_updates: JSON.stringify(['message']),
      });
      if (this.offset !== null) params.set('offset', String(this.offset));
      const res = await this.fetch(`${TELEGRAM_API_BASE}/bot${config.token}/getUpdates?${params.toString()}`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const err = new Error(`getUpdates HTTP ${res.status}`);
        err.status = res.status;
        logger.error({ err: truncate(body, MAX_ERROR_SNIPPET), status: res.status, component: 'notify-telegram' }, 'Telegram getUpdates failed');
        throw err;
      }
      const data = await res.json();
      return Array.isArray(data.result) ? data.result : [];
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onOuterAbort);
    }
  }

  _isDuplicateUpdate(updateId) {
    const id = String(updateId);
    if (this.seenUpdateIds.has(id)) return true;
    this.seenUpdateIds.add(id);
    if (this.seenUpdateIds.size > DEDUP_CAP) {
      const oldest = this.seenUpdateIds.values().next().value;
      this.seenUpdateIds.delete(oldest);
    }
    return false;
  }
}

module.exports = { TelegramNotifier, getTelegramNotifier, TELEGRAM_API_BASE, formatRunFinished, formatTickFailed, parseChatIds, abortableSleep, MIN_POLL_INTERVAL_MS, POLL_TIMEOUT_S, POLL_REQUEST_TIMEOUT_MS, BACKOFF_INITIAL_MS, BACKOFF_MAX_MS };

// WMM-20261014-01: process-wide notifier singleton. Created lazily by
// bootstrap (or the settings PUT reload) so requiring the module in tests
// has no side effects. Settings hot-reload and shutdown both reach the
// same instance.
let notifier = null;
function getTelegramNotifier() {
  if (!notifier) {
    const { getDatabase } = require('../db');
    const { getEventRegistry } = require('./events');
    notifier = new TelegramNotifier({ db: getDatabase(), events: getEventRegistry() });
  }
  return notifier;
}
