'use strict';

/**
 * Telegram chat commands — read-only router (WMM-20261014-02, slice 2).
 *
 * Boundary:
 * - The router has NO db handle. It receives an injected read-only facade
 *   `queries` ({ listRecentRuns, getTaskCounts, getActiveSchedules,
 *   listProfiles }) and a `send(chatId, text)` egress. Mutation is
 *   structurally impossible (grep gate: no `require.*db` in this file).
 * - Auth is the chat_id allowlist in the caller (telegram.js): this module
 *   only sees already-allowed messages.
 * - Replies are localized summaries: every user-facing string goes through
 *   the i18n dictionary (WMM-20261015-02) — `lang` is passed by the
 *   caller per message (hot config read, single language per bot).
 * - No token, CDP endpoint, manifest, profile paths, cookies or proxy
 *   credentials may reach a reply (grep-gated in tests).
 * - Buttons, callback_query and any mutation are slice 3 — not here.
 */

const { t } = require('./i18n');

const MAX_REPLY_LENGTH = 4000;
const MAX_RUNS = 5;
const MAX_SCHEDULES = 10;
const MAX_PROFILES_LISTED = 30;
const MAX_MISSED_LISTED = 10;
const ACTIVE_RUN_STATUSES = new Set(['queued', 'running', 'cancelling']);

function truncate(text, max) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

// WMM-20261014-04: inline keyboards for the command replies. Built only
// through the single button builder (callbacks data format has one
// point of truth). [Start] per active schedule; [Stop] per live run;
// [Details]/[What failed] per finished failed/partial run.
function statusKeyboard(schedules, runs, lang) {
  const { buildButton, buildKeyboard } = require('./buttons');
  const rows = [];
  // Fail-soft per row: a malformed id (defence in depth — in production
  // ids are UUIDs) skips its button instead of killing the whole reply.
  const push = (fn) => { try { rows.push(fn()); } catch { /* skip */ } };
  for (const s of (schedules || []).slice(0, MAX_SCHEDULES)) {
    push(() => [buildButton('sr', s.id, t(lang, 'btn_start'))]);
  }
  for (const run of (runs || []).slice(0, MAX_RUNS)) {
    if (ACTIVE_RUN_STATUSES.has(run.status)) {
      push(() => [buildButton('rs', run.id, t(lang, 'btn_stop'))]);
    } else if (run.status === 'failed' || run.status === 'partial') {
      push(() => [
        buildButton('rd', run.id, t(lang, 'btn_details')),
        buildButton('rf', run.id, t(lang, 'btn_failed')),
      ]);
    }
  }
  return rows.length > 0 ? buildKeyboard(rows) : null;
}

// Parses an inbound message into a command name or null (silence for
// plain text). Handles: trim, @botname suffix, case, whitespace.
// "/status@my_bot" -> "/status"; "hello" -> null.
function parseCommand(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('/')) return null;
  const first = trimmed.split(/\s+/)[0];
  const name = first.split('@')[0].toLowerCase();
  if (name.length < 2) return null;
  return name;
}

const RUN_STATUS_ICON = {
  completed: '✅',
  partial: '⚠️',
  failed: '❌',
  cancelled: '🚫',
  timed_out: '⏱️',
  running: '▶️',
  queued: '⏳',
  cancelling: '🚫',
};

function formatStatus(queries, lang) {
  const lines = [t(lang, 'status_title')];
  let schedules = [];
  let runs = [];
  try { schedules = queries.getActiveSchedules() || []; } catch { /* read-only facade failure: section degrades */ }
  try { runs = queries.listRecentRuns(MAX_RUNS) || []; } catch { /* same */ }

  lines.push(t(lang, 'status_schedules', { count: schedules.length }));
  for (const s of schedules.slice(0, MAX_SCHEDULES)) {
    // WMM-20261014-04: [Start] button per schedule (sr callback).
    lines.push(t(lang, 'status_schedule_line', {
      name: s.project_name || s.id,
      value: s.next_fire_at || '—',
    }));
  }
  if (schedules.length > MAX_SCHEDULES) lines.push(t(lang, 'more_items', { count: schedules.length - MAX_SCHEDULES }));

  lines.push('');
  lines.push(t(lang, 'status_recent_runs', { count: MAX_RUNS }));
  if (runs.length === 0) {
    lines.push(t(lang, 'status_no_runs'));
  }
  for (const run of runs) {
    const icon = RUN_STATUS_ICON[run.status] || 'ℹ️';
    let counts = '';
    try {
      const tally = queries.getTaskCounts(run.id) || {};
      const total = Object.values(tally).reduce((a, b) => a + b, 0);
      const ok = tally.completed || 0;
      const bad = (tally.failed || 0) + (tally.timed_out || 0) + (tally.cancelled || 0);
      counts = t(lang, 'status_run_counts', { total, ok, bad });
    } catch { /* counters unavailable — status-only line */ }
    const code = run.error_code ? ` [${run.error_code}]` : '';
    lines.push(`- ${run.project_id || '—'} (${run.status}${icon}${counts})${code}`);
  }
  return { text: lines.join('\n'), schedules, runs };
}

function formatProfiles(queries, lang) {
  const lines = [t(lang, 'profiles_title')];
  let profiles = [];
  try { profiles = queries.listProfiles() || []; } catch { /* read-only facade failure: section degrades */ }
  const active = profiles.filter((p) => p.status === 'running' || p.status === 'starting');
  const stopped = profiles.filter((p) => p.status === 'stopped');

  lines.push(t(lang, 'profiles_active', { count: active.length }));
  for (const p of active.slice(0, MAX_PROFILES_LISTED)) {
    lines.push(t(lang, 'profile_line', { name: p.name, status: p.status }));
  }
  if (active.length > MAX_PROFILES_LISTED) lines.push(t(lang, 'more_items', { count: active.length - MAX_PROFILES_LISTED }));
  lines.push(t(lang, 'profiles_stopped', { count: stopped.length }));
  return lines.join('\n');
}

// WMM-20261014-04: /missed — skipped occurrences (≤10) with the same
// [Run]/[Dismiss] pairs as the proactive notification. Empty case:
// plain text, no buttons (TASK §5.8).
function formatMissed(queries, lang) {
  const { buildButton, buildKeyboard } = require('./buttons');
  let occurrences = [];
  try { occurrences = queries.getSkippedOccurrences ? queries.getSkippedOccurrences() : []; } catch { /* facade failure: empty */ }
  if (!occurrences || occurrences.length === 0) {
    return { text: t(lang, 'missed_empty'), keyboard: null };
  }
  const list = occurrences.slice(0, MAX_MISSED_LISTED);
  const lines = [t(lang, 'missed_list_header', { count: occurrences.length })];
  for (const occ of list) {
    lines.push(`- ${occ.project_name || '—'} (${occ.planned_start_at || '—'})`);
  }
  if (occurrences.length > MAX_MISSED_LISTED) lines.push(t(lang, 'more_items', { count: occurrences.length - MAX_MISSED_LISTED }));
  const rows = list.map((occ) => [
    buildButton('mr', occ.id, t(lang, 'btn_run')),
    buildButton('md', occ.id, t(lang, 'btn_dismiss')),
  ]);
  return { text: lines.join('\n'), keyboard: buildKeyboard(rows) };
}

function formatHelp(lang) {
  return [
    t(lang, 'help_title'),
    t(lang, 'help_status'),
    t(lang, 'help_profiles'),
    t(lang, 'help_missed'),
    t(lang, 'help_help'),
  ].join('\n');
}

/**
 * Creates the command router. Pure text in, one reply out via `send` —
 * the only egress. `route` returns the reply text or null (non-command →
 * silence, never spam). WMM-20261014-04: `send` receives an optional
 * reply_markup (inline keyboard) as its third argument; replies that
 * carry buttons (status, missed) pass the keyboard built through the
 * single button builder. WMM-20261015-02: `lang` (ru|en|zh, default ru)
 * localizes every reply; the caller passes it per message (hot config).
 */
function createCommandRouter({ queries, send, lang = 'ru' }) {
  async function route(text, chatId) {
    const command = parseCommand(text);
    if (!command) return null;
    let reply;
    let keyboard = null;
    if (command === '/status') {
      const built = formatStatus(queries, lang);
      reply = built.text;
      keyboard = statusKeyboard(built.schedules, built.runs, lang);
    }
    else if (command === '/profiles') reply = formatProfiles(queries, lang);
    else if (command === '/missed') {
      const built = formatMissed(queries, lang);
      reply = built.text;
      keyboard = built.keyboard;
    }
    else if (command === '/help') reply = formatHelp(lang);
    else reply = t(lang, 'unknown_command_hint');
    const bounded = truncate(reply, MAX_REPLY_LENGTH);
    await send(chatId, bounded, keyboard);
    return bounded;
  }
  return { route };
}

module.exports = { createCommandRouter, parseCommand, formatStatus, formatMissed, formatHelp, MAX_REPLY_LENGTH };
