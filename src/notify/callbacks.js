'use strict';

/**
 * Telegram callback_query actions — WMM-20261014-04, slice 3.
 *
 * Boundary (mirrors commands.js of slice 2):
 * - The router has NO db handle and NO network egress. It receives an
 *   injected action facade `actions` (one method per callback) and a
 *   bot egress `bot` (answerCallbackQuery / editMessageReplyMarkup /
 *   sendMessage). Mutation logic lives in the facade — this module only
 *   orchestrates: answer first, act, then keyboard/result message.
 * - Auth is the chat_id allowlist in the caller (telegram.js); this
 *   module only sees already-allowed callbacks.
 * - Every action is idempotent: the facade re-reads state and returns
 *   a toast text for the double-tap case ("already handled").
 * - Replies are localized allowlisted summaries (WMM-20261015-02): every
 *   user-facing string goes through the i18n dictionary; the router
 *   carries a `lang` (ru|en|zh, default ru) passed by the caller.
 * - No token, CDP endpoint, manifest, profile paths, cookies or proxy
 *   credentials may reach a reply or a log (grep-gated in tests).
 *
 * Action set (TASK §4): mr/md/sr/rs/rd/rf. Repeat of failed runs is
 * deliberately NOT here (no retry mechanics — out of scope §2).
 */

const { t } = require('./i18n');

const MAX_TOAST_LENGTH = 200;
const MAX_REPLY_LENGTH = 4000;
const MAX_TASKS_LISTED = 30;
const { buildButton, buildKeyboard } = require('./buttons');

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

function truncate(text, max) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

// ── message builders (pure; tested without the bot) ──────────────

/**
 * Proactive skipped notification (§4): one message per schedule with
 * <=5 button pairs [Run]/[Dismiss] + "...N more" tail.
 */
function formatMissed(scheduleName, occurrences, lang = 'ru') {
  const list = Array.isArray(occurrences) ? occurrences.slice(0, 5) : [];
  const tail = Math.max(0, (occurrences || []).length - 5);
  const lines = [t(lang, 'missed_header', { name: scheduleName || '—', count: (occurrences || []).length })];
  for (const occ of list) {
    lines.push(`- ${occ.projectName || occ.project_name || '—'} (${occ.plannedStartAt || occ.planned_start_at || '—'})`);
  }
  if (tail > 0) lines.push(t(lang, 'more_items', { count: tail }));
  const rows = list.map((occ) => [
    buildButton('mr', occ.id, t(lang, 'btn_run')),
    buildButton('md', occ.id, t(lang, 'btn_dismiss')),
  ]);
  return { text: lines.join('\n'), keyboard: buildKeyboard(rows) };
}

/** /missed reply (§4): ≤10 skipped with the same pair buttons. */
function formatMissedList(occurrences, lang = 'ru') {
  if (!occurrences || occurrences.length === 0) {
    return { text: t(lang, 'missed_empty'), keyboard: null };
  }
  const list = occurrences.slice(0, 10);
  const lines = [t(lang, 'missed_list_header', { count: occurrences.length })];
  for (const occ of list) {
    lines.push(`- ${occ.project_name || '—'} (${occ.planned_start_at || '—'})`);
  }
  if (occurrences.length > 10) lines.push(t(lang, 'more_items', { count: occurrences.length - 10 }));
  const rows = list.map((occ) => [
    buildButton('mr', occ.id, t(lang, 'btn_run')),
    buildButton('md', occ.id, t(lang, 'btn_dismiss')),
  ]);
  return { text: lines.join('\n'), keyboard: buildKeyboard(rows) };
}

/** "Details" (rd): task table, <=30 cells. */
function formatRunDetails(run, lang = 'ru') {
  if (!run) return t(lang, 'run_not_found');
  const icon = RUN_STATUS_ICON[run.status] || 'ℹ️';
  const lines = [t(lang, 'run_details_header', { id: run.id, status: run.status }) + icon];
  if (run.project_id || run.projectId) lines.push(t(lang, 'project_line', { value: run.project_id || run.projectId }));
  const tasks = (run.tasks || []).slice(0, MAX_TASKS_LISTED);
  for (const task of tasks) {
    const failure = task.failure || task.error_code ? ` [${task.failure || task.error_code}]` : '';
    lines.push(`- ${task.taskId || task.id}: ${task.status}${failure}`);
  }
  if ((run.tasks || []).length > MAX_TASKS_LISTED) {
    lines.push(t(lang, 'more_items', { count: run.tasks.length - MAX_TASKS_LISTED }));
  }
  return truncate(lines.join('\n'), MAX_REPLY_LENGTH);
}

/** "What failed" (rf): failed tasks only, <=30. */
function formatFailedTasks(run, lang = 'ru') {
  if (!run) return t(lang, 'run_not_found');
  const tasks = (run.tasks || []).filter((task) => ['failed', 'timed_out'].includes(task.status));
  if (tasks.length === 0) return t(lang, 'no_failed_tasks');
  const lines = [t(lang, 'failed_tasks_header', { id: run.id, count: tasks.length })];
  for (const task of tasks.slice(0, MAX_TASKS_LISTED)) {
    lines.push(`- ${task.taskId || task.id}: ${task.failure || task.error_code || t(lang, 'code_unknown')}`);
  }
  return truncate(lines.join('\n'), MAX_REPLY_LENGTH);
}

// ── router ───────────────────────────────────────────────────────

/**
 * Creates the callback router. `bot` egress surface (all mocked in
 * tests): answerCallbackQuery(id, text), clearKeyboard(chatId, messageId),
 * sendMessage(chatId, text, keyboard?). `actions` facade (one method per
 * callback, each re-reads state and returns a toast text):
 *   rependMissed(occId)  -> toast ("re-queued..." / "already handled")
 *   dismissMissed(occId) -> toast
 *   startSchedule(id)    -> toast
 *   stopRun(runId)       -> toast
 *   getRunDetails(runId) -> run dto or null
 * WMM-20261015-02: `lang` (ru|en|zh, default ru) localizes the built-in
 * messages and buttons; action toasts are produced by the facade in
 * telegram.js (localized there, at the send site).
 */
function createCallbackRouter({ actions, bot, lang = 'ru' }) {
  async function toast(callbackQueryId, text) {
    await bot.answerCallbackQuery(callbackQueryId, truncate(text, MAX_TOAST_LENGTH));
  }

  async function act(callbackQueryId, chatId, messageId, action, id) {
    let toastText = t(lang, 'done');
    let resultMessage = null;
    let resultKeyboard = null;
    try {
      switch (action) {
        case 'mr':
          toastText = await actions.rependMissed(id);
          // Successful re-pend is terminal for this message: strip the
          // keyboard so the (now pending) occurrence doesn't keep stale
          // buttons. The facade's toast distinguishes success
          // ("re-queued...") from a double-tap ("already handled") —
          // only the former strips.
          if (messageId !== null && messageId !== undefined && toastText !== t(lang, 'toast_already_handled')) {
            try { await bot.clearKeyboard(chatId, messageId); } catch { /* best-effort */ }
          }
          break;
        case 'md':
          toastText = await actions.dismissMissed(id);
          if (messageId !== null && messageId !== undefined) {
            // Terminal ack: strip the keyboard, keep the text (history).
            try { await bot.clearKeyboard(chatId, messageId); } catch { /* best-effort */ }
          }
          break;
        case 'sr':
          toastText = await actions.startSchedule(id);
          break;
        case 'rs':
          toastText = await actions.stopRun(id);
          break;
        case 'rd': {
          const run = await actions.getRunDetails(id);
          resultMessage = formatRunDetails(run, lang);
          toastText = '';
          break;
        }
        case 'rf': {
          const run = await actions.getRunDetails(id);
          resultMessage = formatFailedTasks(run, lang);
          toastText = '';
          break;
        }
        default:
          toastText = t(lang, 'unknown_action');
      }
    } catch {
      // Fail-soft: never throw into the poll loop (slice 2 contract).
      toastText = t(lang, 'action_failed');
    }
    // answerCallbackQuery ALWAYS first (spinner), even on failure.
    await toast(callbackQueryId, toastText);
    if (resultMessage !== null) {
      await bot.sendMessage(chatId, resultMessage, resultKeyboard);
    }
  }

  /**
   * Route one callback_query. Returns true when handled, false when the
   * data is invalid (caller already answered empty + ignored).
   */
  async function route(callbackQuery) {
    const cq = callbackQuery && typeof callbackQuery === 'object' ? callbackQuery : {};
    const message = cq.message && typeof cq.message === 'object' ? cq.message : null;
    const chat = message && message.chat ? message.chat : null;
    if (!chat || chat.id === undefined) {
      // Malformed query: empty answer, ignore (no oracle).
      try { await toast(cq.id, ''); } catch { /* egress failure is ignored */ }
      return false;
    }
    const chatId = String(chat.id);
    const { parseCallbackData } = require('./buttons');
    const parsed = parseCallbackData(cq.data);
    if (!parsed) {
      // Trash data: empty answer, ignore, loop lives (TASK §5.7).
      try { await toast(cq.id, ''); } catch { /* egress failure is ignored */ }
      return false;
    }
    await act(cq.id, chatId, message.message_id, parsed.action, parsed.id);
    return true;
  }

  return { route };
}

module.exports = {
  createCallbackRouter,
  formatMissed,
  formatMissedList,
  formatRunDetails,
  formatFailedTasks,
  MAX_TOAST_LENGTH,
  MAX_TASKS_LISTED,
};
