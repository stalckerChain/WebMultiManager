'use strict';

/**
 * One-way Telegram notifications (WMM-20261014-01, slice 1).
 *
 * Slice 1 boundary: sendMessage only. No long polling, no chat commands,
 * no buttons — those are slices 2–3. The module is a framework now
 * (start/stop/reload) so slice 2 can add the polling loop without
 * touching producers.
 *
 * Security invariants:
 * - Endpoint is the module constant https://api.telegram.org — never read
 *   from config or input (SSRF).
 * - The bot token is write-only in settings, stored in system_config
 *   plaintext (same boundary as api_token), never logged, never in
 *   messages, never in error payloads.
 * - Sends go ONLY to chat_ids from the server-side config (allowlist);
 *   there are no inbound messages in slice 1, so no stranger concept.
 * - Message bodies are allowlisted summaries (status/ids/counters/codes)
 *   — never tokens, CDP endpoints, cookies, env, proxy credentials or
 *   profile paths (grep-gated in tests).
 * - Without enabled+token+chat_ids: ZERO network calls (fetch mock count
 *   test).
 * - Notifications are best-effort: a send failure never throws into the
 *   executor or the scheduler tick.
 */

const { logger } = require('../logger');

// Fixed egress point — the only place api.telegram.org may appear in src/
// (grep-gated: `grep -rn "api.telegram.org" src/ | grep -v notify/telegram`
// must be empty).
const TELEGRAM_API_BASE = 'https://api.telegram.org';
const DEDUP_CAP = 1000;
const MAX_ERROR_SNIPPET = 200;
const MAX_CHAT_IDS = 20;
const CHAT_ID_RE = /^-?\d{5,20}$/;
const REQUEST_TIMEOUT_MS = 10000;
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

class TelegramNotifier {
  constructor({ db, events, fetch = globalThis.fetch } = {}) {
    this.db = db;
    this.events = events || null;
    this.fetch = fetch;
    this.offRun = null;
    this.offTick = null;
    this.started = false;
    this.dedup = new Set();
    this.lastTickText = null;
    this.lastTickAt = null;
  }

  loadConfig() {
    if (!this.db) return { enabled: false, hasToken: false, token: '', chatIds: [] };
    return readConfig(this.db);
  }

  /**
   * Subscribe to the two slice-1 event types. No-op when disabled or no
   * token (zero subscriptions, zero sends). Reload-safe: off() first.
   */
  start() {
    const config = this.loadConfig();
    if (!config.enabled || !config.hasToken) {
      // Explicitly unsubscribed while disabled: reload() from a previous
      // enabled state must not leave stale subscribers.
      this.stop();
      return;
    }
    if (this.offRun || this.offTick) return; // already subscribed
    if (!this.events) return;
    this.offRun = this.events.on('run.finished', (payload) => this._sendRunFinished(payload));
    this.offTick = this.events.on('scheduler.tick_failed', (payload) => this._sendTickFailed(payload));
    this.started = true;
  }

  stop() {
    if (this.offRun) { this.offRun(); this.offRun = null; }
    if (this.offTick) { this.offTick(); this.offTick = null; }
    this.started = false;
  }

  reload() {
    this.stop();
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
}

module.exports = { TelegramNotifier, getTelegramNotifier, TELEGRAM_API_BASE, formatRunFinished, formatTickFailed, parseChatIds };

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
