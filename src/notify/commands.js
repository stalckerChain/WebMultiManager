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
 * - Replies are Russian allowlisted summaries (i18n is a follow-up — RU
 *   strings are the single place here until the dictionary lands).
 * - No token, CDP endpoint, manifest, profile paths, cookies or proxy
 *   credentials may reach a reply (grep-gated in tests).
 * - Buttons, callback_query and any mutation are slice 3 — not here.
 */

const MAX_REPLY_LENGTH = 4000;
const MAX_RUNS = 5;
const MAX_SCHEDULES = 10;
const MAX_PROFILES_LISTED = 30;

function truncate(text, max) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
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

function formatStatus(queries) {
  const lines = ['📊 Статус системы'];
  let schedules = [];
  let runs = [];
  try { schedules = queries.getActiveSchedules() || []; } catch { /* read-only facade failure: section degrades */ }
  try { runs = queries.listRecentRuns(MAX_RUNS) || []; } catch { /* same */ }

  lines.push(`Активные расписания: ${schedules.length}`);
  for (const s of schedules.slice(0, MAX_SCHEDULES)) {
    lines.push(`- ${s.project_name || s.id} — следующее: ${s.next_fire_at || '—'}`);
  }
  if (schedules.length > MAX_SCHEDULES) lines.push(`…и ещё ${schedules.length - MAX_SCHEDULES}`);

  lines.push('');
  lines.push(`Последние раны (до ${MAX_RUNS}):`);
  if (runs.length === 0) {
    lines.push('— ранов нет');
  }
  for (const run of runs) {
    const icon = RUN_STATUS_ICON[run.status] || 'ℹ️';
    let counts = '';
    try {
      const tally = queries.getTaskCounts(run.id) || {};
      const total = Object.values(tally).reduce((a, b) => a + b, 0);
      const ok = tally.completed || 0;
      const bad = (tally.failed || 0) + (tally.timed_out || 0) + (tally.cancelled || 0);
      counts = ` — всего ${total}, успешно ${ok}, неуспешно ${bad}`;
    } catch { /* counters unavailable — status-only line */ }
    const code = run.error_code ? ` [${run.error_code}]` : '';
    lines.push(`- ${run.project_id || '—'} (${run.status}${icon}${counts})${code}`);
  }
  return lines.join('\n');
}

function formatProfiles(queries) {
  const lines = ['👤 Профили'];
  let profiles = [];
  try { profiles = queries.listProfiles() || []; } catch { /* read-only facade failure: section degrades */ }
  const active = profiles.filter((p) => p.status === 'running' || p.status === 'starting');
  const stopped = profiles.filter((p) => p.status === 'stopped');

  lines.push(`Активные: ${active.length}`);
  for (const p of active.slice(0, MAX_PROFILES_LISTED)) {
    lines.push(`- ${p.name} (${p.status})`);
  }
  if (active.length > MAX_PROFILES_LISTED) lines.push(`…и ещё ${active.length - MAX_PROFILES_LISTED}`);
  lines.push(`Остановлено: ${stopped.length}`);
  return lines.join('\n');
}

function formatHelp() {
  return [
    '🤖 Команды бота:',
    '/status — сводка: активные расписания и последние раны',
    '/profiles — статусы профилей',
    '/help — эта справка',
  ].join('\n');
}

const UNKNOWN_COMMAND_HINT = 'Неизвестная команда. Доступно: /status /profiles /help';

/**
 * Creates the command router. Pure text in, one reply out via `send` —
 * the only egress. `route` returns the reply text or null (non-command →
 * silence, never spam).
 */
function createCommandRouter({ queries, send }) {
  async function route(text, chatId) {
    const command = parseCommand(text);
    if (!command) return null;
    let reply;
    if (command === '/status') reply = formatStatus(queries);
    else if (command === '/profiles') reply = formatProfiles(queries);
    else if (command === '/help') reply = formatHelp();
    else reply = UNKNOWN_COMMAND_HINT;
    const bounded = truncate(reply, MAX_REPLY_LENGTH);
    await send(chatId, bounded);
    return bounded;
  }
  return { route };
}

module.exports = { createCommandRouter, parseCommand, MAX_REPLY_LENGTH };
