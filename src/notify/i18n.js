'use strict';

/**
 * Bot i18n dictionary (WMM-20261015-02).
 *
 * One language per bot, read from the server-side `telegram_lang`
 * system_config key at every send (hot — no reload mechanism needed,
 * the config is re-read per message like the token/chat_ids).
 *
 * Contract:
 * - `t(lang, key, params)` is total: unknown lang/key falls back to ru,
 *   a still-missing key returns the key itself (never empty, never throws).
 * - `{name}` placeholders are interpolated from server-side values only;
 *   a missing param becomes '' (never a raw `{name}` in a user message).
 * - STRINGS is frozen; keys are flat snake_case by meaning, no nesting.
 * - Codes/statuses/UUIDs/numbers are passed through untranslated (only the
 *   surrounding template is translated).
 * - Plain text only — no Markdown/parse_mode anywhere (security §6).
 */

const DEFAULT_LANG = 'ru';
const LANGS = Object.freeze(['ru', 'en', 'zh']);

const RU = Object.freeze({
  // ── run finished notification (telegram.js) ──
  run_finished_title: 'Automation run {status}',
  run_finished_project: 'Project: {value}',
  run_finished_run: 'Run: {value}',
  run_finished_totals: 'Tasks: {total} total, {completed} completed, {failed} failed, {cancelled} cancelled',
  run_failed_tasks_header: 'Failed tasks:',
  run_failed_task_line: '- {task} (profile {profile}): {code}',
  code_unknown: 'unknown',

  // ── scheduler tick failure (telegram.js) ──
  tick_failed_title: '❌ Scheduler tick failed',

  // ── button labels (all builders) ──
  btn_details: 'Детали',
  btn_failed: 'Что упало',
  btn_run: '▶ Вып.',
  btn_dismiss: '✖ Откл.',
  btn_start: '▶ Старт',
  btn_stop: '⏹ Стоп',

  // ── missed occurrences (callbacks.js) ──
  missed_header: '⚠️ Пропущено расписанием «{name}»: {count}',
  missed_list_header: '⚠️ Пропущено ({count}):',
  missed_empty: 'Пропущенных нет',
  more_items: '…и ещё {count}',

  // ── run details / failed tasks (callbacks.js) ──
  run_not_found: 'Ран не найден',
  run_details_header: 'ℹ️ Ран {id} — {status}',
  project_line: 'Проект: {value}',
  no_failed_tasks: '✅ Неуспешных тасков нет',
  failed_tasks_header: '❌ Упавшие таски рана {id} ({count}):',

  // ── callback router internals (callbacks.js) ──
  done: 'Готово',
  unknown_action: 'Неизвестное действие',
  action_failed: 'Действие не выполнено',

  // ── action toasts (telegram.js facade) ──
  toast_repended: 'Запущен обычным offer-путём',
  toast_already_handled: 'Уже обработано',
  toast_dismissed: 'Отклонено',
  toast_schedule_not_found: 'Расписание не найдено',
  toast_already_running: 'Уже запущено в эту минуту',
  toast_started: 'Запущено',
  toast_stop_unavailable: 'Стоп недоступен',
  toast_already_finished: 'Уже завершён',
  toast_stopping: 'Останавливается',

  // ── /status (commands.js) ──
  status_title: '📊 Статус системы',
  status_schedules: 'Активные расписания: {count}',
  status_schedule_line: '- {name} — следующее: {value}',
  status_recent_runs: 'Последние раны (до {count}):',
  status_no_runs: '— ранов нет',
  status_run_counts: ' — всего {total}, успешно {ok}, неуспешно {bad}',

  // ── /profiles (commands.js) ──
  profiles_title: '👤 Профили',
  profiles_active: 'Активные: {count}',
  profile_line: '- {name} ({status})',
  profiles_stopped: 'Остановлено: {count}',

  // ── /help + unknown command (commands.js) ──
  help_title: '🤖 Команды бота:',
  help_status: '/status — сводка: активные расписания и последние раны',
  help_profiles: '/profiles — статусы профилей',
  help_missed: '/missed — пропущенные occurrence с кнопками «Выполнить/Отклонить»',
  help_help: '/help — эта справка',
  unknown_command_hint: 'Неизвестная команда. Доступно: /status /profiles /missed /help',
});

const EN = Object.freeze({
  run_finished_title: 'Automation run {status}',
  run_finished_project: 'Project: {value}',
  run_finished_run: 'Run: {value}',
  run_finished_totals: 'Tasks: {total} total, {completed} completed, {failed} failed, {cancelled} cancelled',
  run_failed_tasks_header: 'Failed tasks:',
  run_failed_task_line: '- {task} (profile {profile}): {code}',
  code_unknown: 'unknown',

  tick_failed_title: '❌ Scheduler tick failed',

  btn_details: 'Details',
  btn_failed: 'What failed',
  btn_run: '▶ Run',
  btn_dismiss: '✖ Dismiss',
  btn_start: '▶ Start',
  btn_stop: '⏹ Stop',

  missed_header: '⚠️ Missed by schedule "{name}": {count}',
  missed_list_header: '⚠️ Missed ({count}):',
  missed_empty: 'Nothing missed',
  more_items: '…and {count} more',

  run_not_found: 'Run not found',
  run_details_header: 'ℹ️ Run {id} — {status}',
  project_line: 'Project: {value}',
  no_failed_tasks: '✅ No failed tasks',
  failed_tasks_header: '❌ Failed tasks of run {id} ({count}):',

  done: 'Done',
  unknown_action: 'Unknown action',
  action_failed: 'Action failed',

  toast_repended: 'Re-queued via the normal offer path',
  toast_already_handled: 'Already handled',
  toast_dismissed: 'Dismissed',
  toast_schedule_not_found: 'Schedule not found',
  toast_already_running: 'Already started this minute',
  toast_started: 'Started',
  toast_stop_unavailable: 'Stop unavailable',
  toast_already_finished: 'Already finished',
  toast_stopping: 'Stopping',

  status_title: '📊 System status',
  status_schedules: 'Active schedules: {count}',
  status_schedule_line: '- {name} — next: {value}',
  status_recent_runs: 'Recent runs (up to {count}):',
  status_no_runs: '— no runs',
  status_run_counts: ' — {total} total, {ok} succeeded, {bad} unsuccessful',

  profiles_title: '👤 Profiles',
  profiles_active: 'Active: {count}',
  profile_line: '- {name} ({status})',
  profiles_stopped: 'Stopped: {count}',

  help_title: '🤖 Bot commands:',
  help_status: '/status — summary: active schedules and recent runs',
  help_profiles: '/profiles — profile statuses',
  help_missed: '/missed — missed occurrences with "Run/Dismiss" buttons',
  help_help: '/help — this help',
  unknown_command_hint: 'Unknown command. Available: /status /profiles /missed /help',
});

const ZH = Object.freeze({
  run_finished_title: '自动化运行 {status}',
  run_finished_project: '项目：{value}',
  run_finished_run: '运行：{value}',
  run_finished_totals: '任务：共{total}，成功{completed}，失败{failed}，取消{cancelled}',
  run_failed_tasks_header: '失败任务：',
  run_failed_task_line: '- {task}（配置文件 {profile}）：{code}',
  code_unknown: '未知',

  tick_failed_title: '❌ 调度器 tick 失败',

  btn_details: '详情',
  btn_failed: '失败详情',
  btn_run: '▶ 执行',
  btn_dismiss: '✖ 忽略',
  btn_start: '▶ 启动',
  btn_stop: '⏹ 停止',

  missed_header: '⚠️ 计划「{name}」错过：{count}',
  missed_list_header: '⚠️ 错过（{count}）：',
  missed_empty: '没有错过的安排',
  more_items: '…还有 {count} 个',

  run_not_found: '未找到运行',
  run_details_header: 'ℹ️ 运行 {id} — {status}',
  project_line: '项目：{value}',
  no_failed_tasks: '✅ 没有失败的任务',
  failed_tasks_header: '❌ 运行 {id} 的失败任务（{count}）：',

  done: '完成',
  unknown_action: '未知操作',
  action_failed: '操作失败',

  toast_repended: '已按正常 offer 路径重新排队',
  toast_already_handled: '已处理',
  toast_dismissed: '已忽略',
  toast_schedule_not_found: '未找到计划',
  toast_already_running: '本分钟内已启动',
  toast_started: '已启动',
  toast_stop_unavailable: '停止不可用',
  toast_already_finished: '已结束',
  toast_stopping: '正在停止',

  status_title: '📊 系统状态',
  status_schedules: '活跃计划：{count}',
  status_schedule_line: '- {name} — 下次：{value}',
  status_recent_runs: '最近运行（最多 {count}）：',
  status_no_runs: '— 没有运行',
  status_run_counts: ' — 共{total}，成功{ok}，失败{bad}',

  profiles_title: '👤 配置文件',
  profiles_active: '活跃：{count}',
  profile_line: '- {name} ({status})',
  profiles_stopped: '已停止：{count}',

  help_title: '🤖 机器人命令：',
  help_status: '/status — 概览：活跃计划和最近运行',
  help_profiles: '/profiles — 配置文件状态',
  help_missed: '/missed — 错过的安排，带「执行/忽略」按钮',
  help_help: '/help — 本帮助',
  unknown_command_hint: '未知命令。可用：/status /profiles /missed /help',
});

const STRINGS = Object.freeze({
  ru: RU,
  en: EN,
  zh: ZH,
});

// Replace {name} placeholders. A missing/undefined/null param becomes ''
// (never a raw {name} in a user-facing message); numbers are stringified.
// An empty params object is a valid object: every placeholder then
// resolves to '' (no braces survive).
function interpolate(template, params) {
  if (params == null || typeof params !== 'object') return template;
  return template.replace(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (match, name) => {
    const value = params[name];
    if (value === undefined || value === null) return '';
    return String(value);
  });
}

/**
 * Total translation: never throws, never returns empty for a known key.
 * Unknown lang → ru; unknown key → ru value; still missing → the key.
 */
function t(lang, key, params) {
  const dict = STRINGS[lang] || STRINGS[DEFAULT_LANG];
  let template = dict[key];
  if (template === undefined) template = STRINGS[DEFAULT_LANG][key];
  if (template === undefined) return key === undefined || key === null ? '' : String(key);
  // A missing params argument behaves like {} — every placeholder
  // resolves to '' so no raw {name} can reach a user message (§4
  // decision: missing param -> '').
  return interpolate(template, params === undefined || params === null ? {} : params);
}

/** Sanitize a raw config value to a supported language (default ru). */
function normalizeLang(raw) {
  return LANGS.includes(raw) ? raw : DEFAULT_LANG;
}

module.exports = {
  DEFAULT_LANG,
  LANGS,
  STRINGS,
  t,
  interpolate,
  normalizeLang,
};
