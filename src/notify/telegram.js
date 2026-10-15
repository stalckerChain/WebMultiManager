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
const { t, normalizeLang } = require('./i18n');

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
  // WMM-20261015-02: bot language (ru|en|zh, default ru) — read per
  // message like the token/chats, so switching the key applies to the
  // next send without any reload mechanism.
  const lang = normalizeLang(configQueries.get('telegram_lang'));
  return {
    enabled,
    hasToken: token.length > 0,
    token,
    chatIds,
    lang,
  };
}

function truncate(text, max) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function formatRunFinished(payload, lang = 'ru') {
  const icon = STATUS_ICON[payload.status] || 'ℹ️';
  const lines = [
    `${icon} ${t(lang, 'run_finished_title', { status: payload.status })}`,
    t(lang, 'run_finished_project', { value: payload.projectId || '—' }),
    t(lang, 'run_finished_run', { value: payload.runId }),
    t(lang, 'run_finished_totals', payload.totals),
  ];
  if (Array.isArray(payload.failedTasks) && payload.failedTasks.length > 0) {
    lines.push(t(lang, 'run_failed_tasks_header'));
    for (const task of payload.failedTasks.slice(0, 10)) {
      lines.push(t(lang, 'run_failed_task_line', {
        task: task.taskId,
        profile: task.profileId,
        code: task.errorCode || t(lang, 'code_unknown'),
      }));
    }
  }
  return lines.join('\n');
}

function formatTickFailed(payload, lang = 'ru') {
  return `${t(lang, 'tick_failed_title')}\n${truncate(payload.error, MAX_ERROR_SNIPPET)}`;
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
  constructor({ db, events, fetch = globalThis.fetch, commandRouter = null, callbackRouter = null } = {}) {
    this.db = db;
    this.events = events || null;
    this.fetch = fetch;
    // WMM-20261014-02: inbound command router (read-only facade + send).
    // Default: the facade reads are wired in start() from the db; tests
    // inject a stub router via deps.
    this.commandRouter = commandRouter;
    // WMM-20261014-04: inbound callback router (button actions). Same
    // injection contract; default built in _startPollLoop from the db.
    this.callbackRouter = callbackRouter;
    // WMM-20261014-04: live-executor holder accessor for the "Stop"
    // callback (wired from bootstrap to the runtime router's holder).
    this.getActiveExecutor = null;
    this.offRun = null;
    this.offTick = null;
    this.offSkipped = null;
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
    // WMM-20261014-04: proactive skipped notification with inline buttons.
    this.offSkipped = this.events.on('occurrences.skipped', (payload) => this._sendOccurrencesSkipped(payload));
    this.started = true;
    this._startPollLoop(config);
  }

  stop() {
    if (this.offRun) { this.offRun(); this.offRun = null; }
    if (this.offTick) { this.offTick(); this.offTick = null; }
    if (this.offSkipped) { this.offSkipped(); this.offSkipped = null; }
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

  async _sendMessage(chatId, text, token, replyMarkup) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await this.fetch(`${TELEGRAM_API_BASE}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) }),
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
    const text = formatRunFinished(payload, config.lang);
    // WMM-20261014-04: finish buttons — [Details]/[What failed] on
    // failed/partial runs only (completed runs get none).
    let keyboard = null;
    if (payload.status === 'failed' || payload.status === 'partial') {
      try {
        const { buildButton, buildKeyboard } = require('./buttons');
        keyboard = buildKeyboard([[buildButton('rd', payload.runId, t(config.lang, 'btn_details')), buildButton('rf', payload.runId, t(config.lang, 'btn_failed'))]]);
      } catch { /* malformed runId — plain message, never throw */ }
    }
    for (const chatId of config.chatIds) {
      void this._sendMessage(chatId, text, config.token, keyboard);
    }
  }

  _sendTickFailed(payload) {
    const config = this.loadConfig();
    if (!config.enabled || !config.hasToken || config.chatIds.length === 0) return;
    const text = formatTickFailed(payload, config.lang);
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

  // ── WMM-20261014-04: proactive skipped notification with buttons ──

  /**
   * occurrences.skipped handler: one message per schedule with <=5
   * [Run]/[Dismiss] pairs + "...N more" tail. Dedup by scheduleId so a
   * re-classification (should never happen — skipped is terminal) or a
   * duplicate event can't double-message. Best-effort: send failures
   * never touch the tick.
   */
  _sendOccurrencesSkipped(payload) {
    const config = this.loadConfig();
    if (!config.enabled || !config.hasToken || config.chatIds.length === 0) return;
    const occurrences = (payload && payload.occurrences) || [];
    if (occurrences.length === 0) return;
    const scheduleId = payload.scheduleId;
    if (this._isDuplicate('skipped', scheduleId)) return;
    const { formatMissed } = require('./callbacks');
    let built;
    try {
      built = formatMissed(null, occurrences, config.lang);
    } catch {
      return; // malformed payload — skip, never throw into the emitter
    }
    for (const chatId of config.chatIds) {
      void this._sendMessage(chatId, built.text, config.token, built.keyboard);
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
      // WMM-20261014-04: /missed feed — the same getByStatus('skipped')
      // the classifier writes; projection is id/name/time only.
      getSkippedOccurrences: () => schedulerQueries.getByStatus('skipped'),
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
    const send = (chatId, text, replyMarkup) => this._sendMessage(chatId, text, config.token, replyMarkup);
    let router = this.commandRouter;
    if (!router) {
      try {
        // WMM-20261015-02: language is read per message in the caller —
        // a fresh router per start keeps it hot without a reload hook.
        router = createCommandRouter({ queries: this._buildCommandFacade(this.db), send, lang: config.lang });
      } catch (err) {
        logger.error({ err: truncate(err && err.message, MAX_ERROR_SNIPPET), component: 'notify-telegram' }, 'Telegram command router unavailable — inbound commands disabled');
        this.pollAbort = null;
        return;
      }
    }
    // WMM-20261014-04: callback router (inline buttons). The action
    // facade is built from the runtime db (same queries the routes use —
    // in-process, no self-HTTP); the bot egress posts to the constant
    // endpoint like every other call.
    let callbackRouter = this.callbackRouter;
    if (!callbackRouter) {
      try {
        callbackRouter = this._buildCallbackRouter(config);
      } catch (err) {
        logger.error({ err: truncate(err && err.message, MAX_ERROR_SNIPPET), component: 'notify-telegram' }, 'Telegram callback router unavailable — buttons disabled');
        callbackRouter = { route: async () => false };
      }
    }
    // Fire-and-forget: the loop never throws into start()/bootstrap.
    void this._pollLoop(router, callbackRouter, chatIdSet, config, controller.signal);
  }

  /**
   * Builds the callback action facade + bot egress (WMM-20261014-04).
   * Actions run in-process over the runtime DB through the same query
   * helpers the HTTP routes use (idempotent, TOCTOU-safe by conditional
   * updates). No db handle leaves this module: the facade is a closure
   * over query functions, not the raw db.
   */
  _buildCallbackRouter(config) {
    const { createCallbackRouter } = require('./callbacks');
    const { createSchedulerV1Queries } = require('../scheduler/scheduler-v1');
    const { createAutomationV1Queries } = require('../db/automation-v1');
    const { getDatabase } = require('../db');
    const db = this.db || getDatabase();
    const sq = createSchedulerV1Queries(db);
    const runQueries = createAutomationV1Queries(db);
    const token = config.token;
    const api = async (method, params) => {
      const res = await this.fetch(`${TELEGRAM_API_BASE}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
      });
      return res.ok;
    };
    const bot = {
      // The spinner-answer: short text, or empty for strangers/trash.
      answerCallbackQuery: (id, text) => api('answerCallbackQuery', { callback_query_id: id, text: text || undefined }),
      // Remove the inline keyboard after a terminal action (text stays).
      clearKeyboard: (chatId, messageId) => api('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }),
      sendMessage: (chatId, text, keyboard) => api('sendMessage', { chat_id: chatId, text, ...(keyboard ? { reply_markup: keyboard } : {}) }),
    };
    const facadeQueries = { sq, runQueries };
    const getActiveExecutor = this.getActiveExecutor || (() => null);
    const actions = {
      // mr: in-place re-pend. Conditional UPDATE → changes 1 = ran,
      // 0 = already handled (double-tap) or wrong state.
      async rependMissed(occId) {
        const { changes } = sq.rependSkipped(occId);
        if (changes === 1) {
          logger.info({ occurrenceId: occId, component: 'notify-telegram' }, 'Missed occurrence re-pended via Telegram');
          return t(config.lang, 'toast_repended');
        }
        return t(config.lang, 'toast_already_handled');
      },
      // md: terminal ack — no DB write (the classifier already marked it).
      async dismissMissed(occId) {
        logger.info({ occurrenceId: occId, component: 'notify-telegram' }, 'Missed occurrence dismissed via Telegram');
        return t(config.lang, 'toast_dismissed');
      },
      // sr: shared run-now helper (same row the HTTP route creates).
      async startSchedule(scheduleId) {
        const { occurrence, conflict } = sq.createManualOccurrence(scheduleId);
        if (!occurrence) return t(config.lang, 'toast_schedule_not_found');
        if (conflict) return t(config.lang, 'toast_already_running');
        logger.info({ scheduleId, occurrenceId: occurrence.id, component: 'notify-telegram' }, 'Schedule started via Telegram');
        return t(config.lang, 'toast_started');
      },
      // rs: cancel through the shared live executor (null → fail-soft).
      async stopRun(runId) {
        const executor = getActiveExecutor();
        if (!executor || typeof executor.cancel !== 'function') return t(config.lang, 'toast_stop_unavailable');
        const run = executor.cancel(runId);
        if (!run) return t(config.lang, 'run_not_found');
        if (['completed', 'partial', 'failed', 'cancelled', 'timed_out'].includes(run.status)) return t(config.lang, 'toast_already_finished');
        logger.info({ runId, component: 'notify-telegram' }, 'Run stop requested via Telegram');
        return t(config.lang, 'toast_stopping');
      },
      // rd/rf: allowlisted run projection for the details reply.
      async getRunDetails(runId) {
        const run = runQueries.getRun(runId);
        if (!run) return null;
        const tasks = runQueries.getTasks(runId).map((t) => ({
          taskId: t.id, status: t.status, failure: t.error_code || null,
        }));
        return {
          id: run.id, project_id: run.project_id || null, status: run.status,
          tasks,
        };
      },
    };
    // WMM-20261015-02: language for the router's built-in messages and
    // buttons; action toasts above are already produced at config.lang.
    return createCallbackRouter({ actions, bot, facadeQueries, lang: config.lang });
  }

  async _pollLoop(router, callbackRouter, chatIdSet, config, signal) {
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
        if (message && message.chat && message.chat.id !== undefined) {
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
          continue;
        }
        // WMM-20261014-04: callback_query (inline buttons) — same
        // allowlist discipline, same silence for strangers (chatId-only
        // log; callback_data carries ids only, but a stranger query is
        // never answered beyond the empty ack the router sends).
        const cq = update.callback_query;
        if (cq && cq.message && cq.message.chat && cq.message.chat.id !== undefined) {
          const chatId = String(cq.message.chat.id);
          if (!chatIdSet.has(chatId)) {
            logger.info({ chatId, component: 'notify-telegram' }, 'Telegram callback from a chat outside the allowlist — ignored');
            continue;
          }
          try {
            await callbackRouter.route(cq);
          } catch (err) {
            logger.error({ err: truncate(err && err.message, MAX_ERROR_SNIPPET), component: 'notify-telegram' }, 'Telegram callback routing failed');
          }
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
        allowed_updates: JSON.stringify(['message', 'callback_query']),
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
