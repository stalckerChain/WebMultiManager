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
 *   a toast text for the double-tap case («уже обработано»).
 * - Replies are Russian allowlisted summaries (RU strings are the
 *   single place until the i18n dictionary lands, slice 2 convention).
 * - No token, CDP endpoint, manifest, profile paths, cookies or proxy
 *   credentials may reach a reply or a log (grep-gated in tests).
 *
 * Action set (TASK §4): mr/md/sr/rs/rd/rf. Repeat of failed runs is
 * deliberately NOT here (no retry mechanics — out of scope §2).
 */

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
 * ≤5 button pairs [▶ Вып.][✖ Откл.] + «…и ещё N» tail.
 */
function formatMissed(scheduleName, occurrences) {
  const list = Array.isArray(occurrences) ? occurrences.slice(0, 5) : [];
  const tail = Math.max(0, (occurrences || []).length - 5);
  const lines = [`⚠️ Пропущено расписанием «${scheduleName || '—'}»: ${(occurrences || []).length}`];
  for (const occ of list) {
    lines.push(`- ${occ.projectName || occ.project_name || '—'} (${occ.plannedStartAt || occ.planned_start_at || '—'})`);
  }
  if (tail > 0) lines.push(`…и ещё ${tail}`);
  const rows = list.map((occ) => [
    buildButton('mr', occ.id, '▶ Вып.'),
    buildButton('md', occ.id, '✖ Откл.'),
  ]);
  return { text: lines.join('\n'), keyboard: buildKeyboard(rows) };
}

/** /missed reply (§4): ≤10 skipped with the same pair buttons. */
function formatMissedList(occurrences) {
  if (!occurrences || occurrences.length === 0) {
    return { text: 'Пропущенных нет', keyboard: null };
  }
  const list = occurrences.slice(0, 10);
  const lines = [`⚠️ Пропущено (${occurrences.length}):`];
  for (const occ of list) {
    lines.push(`- ${occ.project_name || '—'} (${occ.planned_start_at || '—'})`);
  }
  if (occurrences.length > 10) lines.push(`…и ещё ${occurrences.length - 10}`);
  const rows = list.map((occ) => [
    buildButton('mr', occ.id, '▶ Вып.'),
    buildButton('md', occ.id, '✖ Откл.'),
  ]);
  return { text: lines.join('\n'), keyboard: buildKeyboard(rows) };
}

/** «Детали» (rd): task table, ≤30 cells. */
function formatRunDetails(run) {
  if (!run) return 'Ран не найден';
  const icon = RUN_STATUS_ICON[run.status] || 'ℹ️';
  const lines = [`ℹ️ Ран ${run.id} — ${run.status}${icon}`];
  if (run.project_id || run.projectId) lines.push(`Проект: ${run.project_id || run.projectId}`);
  const tasks = (run.tasks || []).slice(0, MAX_TASKS_LISTED);
  for (const t of tasks) {
    const failure = t.failure || t.error_code ? ` [${t.failure || t.error_code}]` : '';
    lines.push(`- ${t.taskId || t.id}: ${t.status}${failure}`);
  }
  if ((run.tasks || []).length > MAX_TASKS_LISTED) {
    lines.push(`…и ещё ${run.tasks.length - MAX_TASKS_LISTED}`);
  }
  return truncate(lines.join('\n'), MAX_REPLY_LENGTH);
}

/** «Что упало» (rf): failed tasks only, ≤30. */
function formatFailedTasks(run) {
  if (!run) return 'Ран не найден';
  const tasks = (run.tasks || []).filter((t) => ['failed', 'timed_out'].includes(t.status));
  if (tasks.length === 0) return '✅ Неуспешных тасков нет';
  const lines = [`❌ Упавшие таски рана ${run.id} (${tasks.length}):`];
  for (const t of tasks.slice(0, MAX_TASKS_LISTED)) {
    lines.push(`- ${t.taskId || t.id}: ${t.failure || t.error_code || 'unknown'}`);
  }
  return truncate(lines.join('\n'), MAX_REPLY_LENGTH);
}

// ── router ───────────────────────────────────────────────────────

/**
 * Creates the callback router. `bot` egress surface (all mocked in
 * tests): answerCallbackQuery(id, text), clearKeyboard(chatId, messageId),
 * sendMessage(chatId, text, keyboard?). `actions` facade (one method per
 * callback, each re-reads state and returns a toast text):
 *   rependMissed(occId)  -> toast («запущен…» / «уже обработано»)
 *   dismissMissed(occId) -> toast
 *   startSchedule(id)    -> toast
 *   stopRun(runId)       -> toast
 *   getRunDetails(runId) -> run dto or null
 */
function createCallbackRouter({ actions, bot }) {
  async function toast(callbackQueryId, text) {
    await bot.answerCallbackQuery(callbackQueryId, truncate(text, MAX_TOAST_LENGTH));
  }

  async function act(callbackQueryId, chatId, messageId, action, id) {
    let toastText = 'Готово';
    let resultMessage = null;
    let resultKeyboard = null;
    try {
      switch (action) {
        case 'mr':
          toastText = await actions.rependMissed(id);
          // Successful re-pend is terminal for this message: strip the
          // keyboard so the (now pending) occurrence doesn't keep stale
          // buttons. The facade's toast distinguishes success («запущен…»)
          // from a double-tap («уже обработано») — only the former strips.
          if (messageId !== null && messageId !== undefined && toastText !== 'Уже обработано') {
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
          resultMessage = formatRunDetails(run);
          toastText = '';
          break;
        }
        case 'rf': {
          const run = await actions.getRunDetails(id);
          resultMessage = formatFailedTasks(run);
          toastText = '';
          break;
        }
        default:
          toastText = 'Неизвестное действие';
      }
    } catch {
      // Fail-soft: never throw into the poll loop (slice 2 contract).
      toastText = 'Действие не выполнено';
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
