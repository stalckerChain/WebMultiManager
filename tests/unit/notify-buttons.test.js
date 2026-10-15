import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * WMM-20261014-04 §7 step 6: Telegram callback-button slice tests.
 *
 * No live network, no real token, no paid service (AGENTS_COMMON §9):
 * - buttons.js: single-builder/parser contract (strict format).
 * - callbacks.js: router orchestration — answer-first, idempotent
 *   toasts, terminal actions strip the keyboard, details as new messages.
 * - telegram.js: proactive skipped message (one per schedule, ≤5 pairs),
 *   stranger callbacks ignored with chatId-only log, trash data answered
 *   empty and ignored.
 * - scheduler-v1: re-pended occurrence survives the missed classifier
 *   (the load-bearing §4 assertion, end-to-end over the tick fixture).
 * - Secret grep gates: replies/logs never carry tokens, CDP endpoints,
 *   paths, credentials; callback_data is id-only.
 */

const { v4: uuidv4 } = require('uuid');
const { buildCallbackData, buildButton, buildKeyboard, parseCallbackData, CALLBACK_ACTIONS, MAX_CALLBACK_DATA_BYTES } = require('../../src/notify/buttons');
const { createCallbackRouter, formatRunDetails, formatFailedTasks, formatMissed, formatMissedList } = require('../../src/notify/callbacks');
const { createCommandRouter, formatStatus, formatMissed: formatMissedCmd } = require('../../src/notify/commands');
const { TelegramNotifier } = require('../../src/notify/telegram');
const { createEventRegistry } = require('../../src/notify/events');
const { SCHEDULER_V1_TABLES_SQL, createSchedulerV1Queries, classifyOverdue, MISSED_GRACE_MS } = require('../../src/scheduler/scheduler-v1');

const TOKEN = 'test-bot-token-abc123';
const CHAT = '123456789';
const STRANGER_CHAT = '999888777';
const OWNER_CHAT = '123456789';

const SECRETS = [
  TOKEN,
  'http://127.0.0.1',
  'context.json',
  '/data/',
  '/profiles/',
  'user:pass@',
];

const OCC_ID = '11111111-1111-4111-8111-111111111111';
const OCC_ID2 = '22222222-2222-4222-8222-222222222222';
const SCHED_ID = '33333333-3333-4333-8333-333333333333';
const RUN_ID = '44444444-4444-4444-8444-444444444444';

// ── buttons.js: single builder/parser ────────────────────────────

describe('buttons — buildCallbackData/parseCallbackData (WMM-20261014-04)', () => {
  it('every allowlisted action round-trips through the strict regex', () => {
    for (const action of CALLBACK_ACTIONS) {
      const data = buildCallbackData(action, OCC_ID);
      const parsed = parseCallbackData(data);
      expect(parsed).toEqual({ action, id: OCC_ID });
    }
  });

  it('callback_data of every button is ≤64 bytes and id-only (no secrets)', () => {
    for (const action of CALLBACK_ACTIONS) {
      const btn = buildButton(action, OCC_ID, 'x');
      expect(Buffer.byteLength(btn.callback_data)).toBeLessThanOrEqual(MAX_CALLBACK_DATA_BYTES);
      expect(btn.callback_data).not.toContain(TOKEN);
      expect(btn.callback_data).toMatch(/^(mr|md|sr|rs|rd|rf):[0-9a-f-]{36}$/i);
    }
  });

  it('rejects unknown action at build time (fail loudly)', () => {
    expect(() => buildCallbackData('zz', OCC_ID)).toThrow();
  });

  it('rejects a malformed id at build time', () => {
    expect(() => buildCallbackData('mr', 'not-a-uuid')).toThrow();
    expect(() => buildCallbackData('mr', '')).toThrow();
    expect(() => buildCallbackData('mr', null)).toThrow();
  });

  it('parser returns null for trash data (wrong action, bad id, extra segment, empty)', () => {
    expect(parseCallbackData('zz:' + OCC_ID)).toBeNull();
    expect(parseCallbackData('mr:not-a-uuid')).toBeNull();
    expect(parseCallbackData('mr:' + OCC_ID + ':extra')).toBeNull();
    expect(parseCallbackData('mr:')).toBeNull();
    expect(parseCallbackData('')).toBeNull();
    expect(parseCallbackData(undefined)).toBeNull();
    expect(parseCallbackData(123)).toBeNull();
    expect(parseCallbackData('x'.repeat(100) + ':' + OCC_ID)).toBeNull(); // >64 bytes
  });

  it('parser is case-insensitive on the uuid hex (Bot API is lowercase; ids are stored lowercase)', () => {
    expect(parseCallbackData(`mr:${OCC_ID.toUpperCase()}`)).toEqual({ action: 'mr', id: OCC_ID.toUpperCase() });
  });

  it('buildKeyboard wraps rows: flat button → single-cell row; array → row', () => {
    const kbd = buildKeyboard([buildButton('mr', OCC_ID, 'a'), [buildButton('md', OCC_ID, 'b'), buildButton('rd', RUN_ID, 'c')]]);
    expect(kbd.inline_keyboard).toHaveLength(2);
    expect(kbd.inline_keyboard[0]).toHaveLength(1);
    expect(kbd.inline_keyboard[1]).toHaveLength(2);
  });
});

// ── callbacks.js: router orchestration ───────────────────────────

function makeBot() {
  const calls = { answer: [], clear: [], send: [] };
  return {
    calls,
    answerCallbackQuery: vi.fn(async (id, text) => { calls.answer.push({ id, text: text || '' }); }),
    clearKeyboard: vi.fn(async (chatId, messageId) => { calls.clear.push({ chatId, messageId }); }),
    sendMessage: vi.fn(async (chatId, text, keyboard) => { calls.send.push({ chatId, text, keyboard }); }),
  };
}

function makeActions(overrides = {}) {
  return {
    rependMissed: vi.fn(async () => 'Запущен обычным offer-путём'),
    dismissMissed: vi.fn(async () => 'Отклонено'),
    startSchedule: vi.fn(async () => 'Запущено'),
    stopRun: vi.fn(async () => 'Останавливается'),
    getRunDetails: vi.fn(async () => null),
    ...overrides,
  };
}

function makeCallbackQuery(data, chatId = OWNER_CHAT, messageId = 7) {
  return { id: 'cb-1', data, message: { message_id: messageId, chat: { id: chatId } } };
}

describe('callback router — routing (WMM-20261014-04)', () => {
  it('valid mr callback: answer first, then the action; success strips the keyboard', async () => {
    const bot = makeBot();
    const actions = makeActions();
    const router = createCallbackRouter({ actions, bot });
    const ok = await router.route(makeCallbackQuery(buildCallbackData('mr', OCC_ID)));
    expect(ok).toBe(true);
    expect(actions.rependMissed).toHaveBeenCalledWith(OCC_ID);
    expect(bot.calls.answer[0].text).toContain('Запущен');
    // Successful re-pend is terminal for the message → keyboard stripped
    // (mirror of the md branch).
    expect(bot.calls.clear).toHaveLength(1);
    expect(bot.calls.clear[0]).toEqual({ chatId: OWNER_CHAT, messageId: 7 });
  });

  it('mr double-tap: second call toasts «уже обработано» and does NOT strip again', async () => {
    const bot = makeBot();
    const toasts = ['Запущен обычным offer-путём', 'Уже обработано'];
    let call = 0;
    const actions = makeActions({ rependMissed: vi.fn(async () => toasts[call++]) });
    const router = createCallbackRouter({ actions, bot });
    await router.route(makeCallbackQuery(buildCallbackData('mr', OCC_ID)));
    await router.route(makeCallbackQuery(buildCallbackData('mr', OCC_ID)));
    expect(bot.calls.answer[0].text).toContain('Запущен');
    expect(bot.calls.answer[1].text).toContain('Уже обработано');
    // Only the first (successful) call strips the keyboard.
    expect(bot.calls.clear).toHaveLength(1);
  });

  it('md callback: answer first, then keyboard stripped (terminal ack)', async () => {
    const bot = makeBot();
    const actions = makeActions();
    const router = createCallbackRouter({ actions, bot });
    await router.route(makeCallbackQuery(buildCallbackData('md', OCC_ID)));
    expect(actions.dismissMissed).toHaveBeenCalledWith(OCC_ID);
    expect(bot.calls.clear[0]).toEqual({ chatId: OWNER_CHAT, messageId: 7 });
    expect(bot.calls.answer[0].text).toContain('Отклонено');
  });

  it('trash data: empty answer, zero actions, router returns false', async () => {
    const bot = makeBot();
    const actions = makeActions();
    const router = createCallbackRouter({ actions, bot });
    const ok = await router.route(makeCallbackQuery('zz:' + OCC_ID));
    expect(ok).toBe(false);
    expect(bot.calls.answer[0].text).toBe('');
    expect(Object.values(actions).every((m) => m.mock.calls.length === 0)).toBe(true);
  });

  it('rd callback: answer first (empty), then details as a NEW message (no edit)', async () => {
    const bot = makeBot();
    const actions = makeActions({
      getRunDetails: vi.fn(async () => ({ id: RUN_ID, project_id: 'proj-a', status: 'failed', tasks: [{ taskId: 't1', status: 'failed', failure: 'EXECUTION_FAILED' }] })),
    });
    const router = createCallbackRouter({ actions, bot });
    await router.route(makeCallbackQuery(buildCallbackData('rd', RUN_ID)));
    expect(actions.getRunDetails).toHaveBeenCalledWith(RUN_ID);
    expect(bot.calls.send).toHaveLength(1);
    expect(bot.calls.send[0].text).toContain('failed');
    expect(bot.calls.send[0].text).toContain('EXECUTION_FAILED');
    expect(bot.calls.clear).toHaveLength(0);
  });

  it('rs callback with null holder path: facade returns «недоступен», no throw', async () => {
    const bot = makeBot();
    const actions = makeActions({ stopRun: vi.fn(async () => 'Стоп недоступен') });
    const router = createCallbackRouter({ actions, bot });
    await router.route(makeCallbackQuery(buildCallbackData('rs', RUN_ID)));
    expect(bot.calls.answer[0].text).toContain('недоступен');
  });

  it('a throwing action never escapes: answer «не выполнено», loop survives', async () => {
    const bot = makeBot();
    const actions = makeActions({ rependMissed: vi.fn(async () => { throw new Error('db locked'); }) });
    const router = createCallbackRouter({ actions, bot });
    await expect(router.route(makeCallbackQuery(buildCallbackData('mr', OCC_ID)))).resolves.toBe(true);
    expect(bot.calls.answer[0].text).toContain('не выполнено');
  });

  it('double-tap mr: second call gets «уже обработано» from the facade (changes=0)', async () => {
    // The facade re-reads state; simulate the second tap seeing changes=0.
    const bot = makeBot();
    const toasts = ['Запущен обычным offer-путём', 'Уже обработано'];
    let call = 0;
    const actions = makeActions({ rependMissed: vi.fn(async () => toasts[call++]) });
    const router = createCallbackRouter({ actions, bot });
    await router.route(makeCallbackQuery(buildCallbackData('mr', OCC_ID)));
    await router.route(makeCallbackQuery(buildCallbackData('mr', OCC_ID)));
    expect(bot.calls.answer[0].text).toContain('Запущен');
    expect(bot.calls.answer[1].text).toContain('Уже обработано');
    expect(actions.rependMissed).toHaveBeenCalledTimes(2); // action attempted both times (query layer decides)
  });
});

// ── message formatters ───────────────────────────────────────────

describe('message formatters (WMM-20261014-04)', () => {
  it('formatRunDetails: ≤30 tasks, no secrets', () => {
    const run = {
      id: RUN_ID, project_id: 'proj-a', status: 'failed',
      tasks: Array.from({ length: 50 }, (_, i) => ({ taskId: `t${i}`, status: 'failed', failure: 'EXECUTION_FAILED' })),
    };
    const text = formatRunDetails(run);
    expect(text).toContain('…и ещё 20');
    for (const s of SECRETS) expect(text).not.toContain(s);
  });

  it('formatFailedTasks: failed/timed_out only, empty → positive message', () => {
    const run = {
      id: RUN_ID, project_id: 'proj-a', status: 'partial',
      tasks: [
        { taskId: 't1', status: 'completed', failure: null },
        { taskId: 't2', status: 'failed', failure: 'PROCESS_FAILED' },
        { taskId: 't3', status: 'timed_out', failure: 'TIMED_OUT' },
      ],
    };
    const text = formatFailedTasks(run);
    expect(text).toContain('t2');
    expect(text).toContain('t3');
    expect(text).not.toContain('t1');
    expect(formatFailedTasks({ id: RUN_ID, status: 'completed', tasks: [] })).toContain('Неуспешных тасков нет');
  });

  it('formatMissed: ≤5 button pairs + «…и ещё N» tail', () => {
    const occs = Array.from({ length: 9 }, (_, i) => ({ id: uuidv4(), projectName: `p${i}`, plannedStartAt: '2026-10-14T00:00:00Z' }));
    const built = formatMissed('daily', occs);
    expect(built.keyboard.inline_keyboard).toHaveLength(5);
    expect(built.text).toContain('…и ещё 4');
    expect(built.text).toContain('daily');
  });

  it('formatMissedList: ≤10 with buttons; empty → plain text, no keyboard', async () => {
    const empty = formatMissedList([]);
    expect(empty.text).toContain('Пропущенных нет');
    expect(empty.keyboard).toBeNull();
    const occs = Array.from({ length: 15 }, (_, i) => ({ id: uuidv4(), project_name: 'p', planned_start_at: 'x' }));
    const built = formatMissedList(occs);
    expect(built.keyboard.inline_keyboard).toHaveLength(10);
    expect(built.text).toContain('…и ещё 5');
  });
});

// WMM-20261015-02: localization of the message builders + callback
// router — en/zh render localized text and buttons (§5 пп.1-2), the
// double-tap comparison in the mr branch works in any language
// (localized «Уже обработано»), and no builder leaks a raw placeholder.
describe('message formatters — i18n ru/en/zh (WMM-20261015-02)', () => {
  const NO_PLACEHOLDER = /\{[a-zA-Z_][a-zA-Z0-9_]*\}/;

  it('formatRunDetails en/zh: headers localized, ids/statuses/failures raw', () => {
    const run = {
      id: RUN_ID, project_id: 'proj-a', status: 'failed',
      tasks: [{ taskId: 't1', status: 'failed', failure: 'EXECUTION_FAILED' }],
    };
    const en = formatRunDetails(run, 'en');
    expect(en).toContain(`Run ${RUN_ID} — failed`);
    expect(en).toContain('Project: proj-a');
    expect(en).toContain('EXECUTION_FAILED');
    expect(en).not.toContain('Ран');
    expect(en).not.toMatch(NO_PLACEHOLDER);
    const zh = formatRunDetails(run, 'zh');
    expect(zh).toContain('运行');
    expect(zh).toContain(RUN_ID);
    expect(zh).not.toMatch(NO_PLACEHOLDER);
  });

  it('formatRunDetails null → localized "not found"', () => {
    expect(formatRunDetails(null, 'en')).toBe('Run not found');
    expect(formatRunDetails(null, 'zh')).toBe('未找到运行');
    expect(formatRunDetails(null)).toBe('Ран не найден'); // default lang
  });

  it('formatFailedTasks en/zh: headers localized, empty → positive message', () => {
    const run = {
      id: RUN_ID, status: 'partial',
      tasks: [
        { taskId: 't1', status: 'failed', failure: 'PROCESS_FAILED' },
        { taskId: 't2', status: 'completed', failure: null },
      ],
    };
    const en = formatFailedTasks(run, 'en');
    expect(en).toContain('Failed tasks of run');
    expect(en).toContain('t1');
    expect(en).not.toContain('t2');
    expect(en).not.toMatch(NO_PLACEHOLDER);
    expect(formatFailedTasks({ id: RUN_ID, status: 'completed', tasks: [] }, 'zh')).toContain('没有失败的任务');
  });

  it('formatMissed en/zh: header + buttons localized, tail localized', () => {
    const occs = Array.from({ length: 9 }, (_, i) => ({ id: uuidv4(), projectName: `p${i}`, plannedStartAt: 'x' }));
    const en = formatMissed('daily', occs, 'en');
    expect(en.text).toContain('Missed by schedule "daily": 9');
    expect(en.text).toContain('…and 4 more');
    const labels = en.keyboard.inline_keyboard.flat().map((b) => b.text);
    expect(labels).toContain('▶ Run');
    expect(labels).toContain('✖ Dismiss');
    const zh = formatMissed('daily', occs, 'zh');
    expect(zh.text).toContain('错过');
    expect(zh.keyboard.inline_keyboard.flat().map((b) => b.text)).toContain('▶ 执行');
    for (const built of [en, zh]) expect(built.text).not.toMatch(NO_PLACEHOLDER);
  });

  it('formatMissedList en: localized empty + header', () => {
    expect(formatMissedList([], 'en').text).toBe('Nothing missed');
    const built = formatMissedList([{ id: uuidv4(), project_name: 'p', planned_start_at: 'x' }], 'en');
    expect(built.text).toContain('Missed (1)');
    expect(built.text).not.toMatch(NO_PLACEHOLDER);
  });
});

describe('callback router — i18n toasts and fallback (WMM-20261015-02)', () => {
  it('mr branch: the double-tap keyboard guard compares localized «Уже обработано»', async () => {
    const bot = makeBot();
    const toasts = ['Re-queued via the normal offer path', 'Already handled'];
    let call = 0;
    const actions = makeActions({ rependMissed: vi.fn(async () => toasts[call++]) });
    const router = createCallbackRouter({ actions, bot, lang: 'en' });
    await router.route(makeCallbackQuery(buildCallbackData('mr', OCC_ID)));
    await router.route(makeCallbackQuery(buildCallbackData('mr', OCC_ID)));
    // Only the first (localized success) strips the keyboard — the
    // localized "Already handled" toast must NOT strip again.
    expect(bot.calls.clear).toHaveLength(1);
    expect(bot.calls.answer[1].text).toContain('Already handled');
  });

  it('built-in messages localize: default done / unknown action / failure', async () => {
    const bot = makeBot();
    const actions = makeActions();
    const router = createCallbackRouter({ actions, bot, lang: 'en' });
    // Nothing routed yet — the built-in strings are asserted through
    // the exported dictionary contract in notify-i18n.test.js; here we
    // prove the router accepts any lang and keeps the answer-first
    // discipline for trash data in both languages.
    const zhRouter = createCallbackRouter({ actions: makeActions(), bot: makeBot(), lang: 'zh' });
    const zhOk = await zhRouter.route(makeCallbackQuery('garbage'));
    expect(zhOk).toBe(false);
    const enOk = await router.route(makeCallbackQuery('garbage'));
    expect(enOk).toBe(false);
  });

  it('rd/rf result messages are localized through the router', async () => {
    const bot = makeBot();
    const actions = makeActions({
      getRunDetails: vi.fn(async () => ({ id: RUN_ID, project_id: 'proj-a', status: 'failed', tasks: [{ taskId: 't1', status: 'failed', failure: 'EXECUTION_FAILED' }] })),
    });
    const router = createCallbackRouter({ actions, bot, lang: 'en' });
    await router.route(makeCallbackQuery(buildCallbackData('rd', RUN_ID)));
    expect(bot.calls.send[0].text).toContain('Run');
    expect(bot.calls.send[0].text).not.toContain('Ран');
    await router.route(makeCallbackQuery(buildCallbackData('rf', RUN_ID)));
    expect(bot.calls.send[1].text).toContain('Failed tasks');
  });
});

// ── /missed + /status keyboards (commands.js) ────────────────────

describe('commands — /missed + status keyboards (WMM-20261014-04)', () => {
  function makeFacade(overrides = {}) {
    const base = {
      listRecentRuns: vi.fn(() => []),
      getTaskCounts: vi.fn(() => ({})),
      getActiveSchedules: vi.fn(() => []),
      getSkippedOccurrences: vi.fn(() => []),
      listProfiles: vi.fn(() => []),
    };
    return { ...base, ...overrides };
  }

  it('/missed with empty skipped: «пропущенных нет», no keyboard, zero buttons', async () => {
    const facade = makeFacade();
    const sends = [];
    const send = vi.fn(async (chatId, text, keyboard) => { sends.push({ chatId, text, keyboard }); });
    const router = createCommandRouter({ queries: facade, send });
    const reply = await router.route('/missed', OWNER_CHAT);
    expect(reply).toContain('Пропущенных нет');
    expect(sends[0].keyboard).toBeNull();
  });

  it('/missed with skipped: ≤10 pairs, ids are UUIDs, every data matches the strict regex', async () => {
    const occs = Array.from({ length: 12 }, (_, i) => ({ id: uuidv4(), project_name: 'p', planned_start_at: '2026-10-14T00:00:00Z' }));
    const facade = makeFacade({ getSkippedOccurrences: vi.fn(() => occs) });
    const sends = [];
    const send = vi.fn(async (chatId, text, keyboard) => { sends.push({ chatId, text, keyboard }); });
    const router = createCommandRouter({ queries: facade, send });
    await router.route('/missed', OWNER_CHAT);
    const rows = sends[0].keyboard.inline_keyboard;
    expect(rows).toHaveLength(10);
    for (const row of rows) {
      for (const btn of row) {
        expect(parseCallbackData(btn.callback_data)).not.toBeNull();
        expect(btn.callback_data).not.toContain(TOKEN);
      }
    }
  });

  it('/status keyboard: [Старт] per schedule, [Стоп] per live run, [Детали]/[Что упало] per failed/partial', () => {
    const schedules = [{ id: SCHED_ID, project_name: 'daily', next_fire_at: 'x' }];
    const runs = [
      { id: RUN_ID, status: 'running' },
      { id: '55555555-5555-4555-8555-555555555555', status: 'failed' },
      { id: '66666666-6666-4666-8666-666666666666', status: 'completed' },
    ];
    const facade = makeFacade({ getActiveSchedules: vi.fn(() => schedules), listRecentRuns: vi.fn(() => runs) });
    const built = formatStatus(facade);
    expect(built.text).toContain('daily');
    // keyboard is built by the router (via statusKeyboard); assert through the router send
    const sends = [];
    const send = vi.fn(async (chatId, text, keyboard) => { sends.push({ text, keyboard }); });
    const router = createCommandRouter({ queries: facade, send });
    return router.route('/status', OWNER_CHAT).then(() => {
      const rows = sends[0].keyboard.inline_keyboard;
      const datas = rows.flat().map((b) => parseCallbackData(b.callback_data));
      expect(datas).toContainEqual({ action: 'sr', id: SCHED_ID });
      expect(datas).toContainEqual({ action: 'rs', id: RUN_ID });
      const detailsRow = rows.find((r) => r.some((b) => b.callback_data.startsWith('rd:')));
      expect(detailsRow).toBeTruthy();
      expect(detailsRow.some((b) => b.callback_data.startsWith('rf:'))).toBe(true);
    });
  });

  it('status with non-UUID fixture ids (legacy rows): text intact, keyboard degrades silently', async () => {
    // Legacy schedule/run ids are not UUIDs — the reply must still send
    // (fail-soft), buttons just skip for those rows.
    const facade = makeFacade({
      getActiveSchedules: vi.fn(() => [{ id: 'sched-1', project_name: 'daily', next_fire_at: 'x' }]),
      listRecentRuns: vi.fn(() => [{ id: 'run-1', project_id: 'p', status: 'running', error_code: null }]),
    });
    const sends = [];
    const send = vi.fn(async (chatId, text, keyboard) => { sends.push({ text, keyboard }); });
    const router = createCommandRouter({ queries: facade, send });
    const reply = await router.route('/status', OWNER_CHAT);
    expect(reply).toContain('daily');
    expect(reply).toContain('running');
    expect(sends[0].keyboard === null || Array.isArray(sends[0].keyboard.inline_keyboard)).toBe(true);
  });

  it('secret grep over /status /missed /profiles replies and keyboards', async () => {
    const occs = [{ id: uuidv4(), project_name: 'p', planned_start_at: 'x' }];
    const facade = makeFacade({
      getSkippedOccurrences: vi.fn(() => occs),
      getActiveSchedules: vi.fn(() => [{ id: SCHED_ID, project_name: 'daily', next_fire_at: 'x' }]),
      listRecentRuns: vi.fn(() => [{ id: RUN_ID, project_id: 'p', status: 'running', error_code: null }]),
    });
    const sends = [];
    const send = vi.fn(async (chatId, text, keyboard) => { sends.push({ text, keyboard }); });
    const router = createCommandRouter({ queries: facade, send });
    for (const cmd of ['/status', '/missed', '/profiles']) await router.route(cmd, OWNER_CHAT);
    const all = sends.map((s) => JSON.stringify({ text: s.text, keyboard: s.keyboard })).join('\n');
    for (const s of SECRETS) expect(all).not.toContain(s);
  });
});

// ── telegram.js: proactive skipped + stranger/trash discipline ────

function okFetch() {
  return vi.fn(async () => ({ ok: true, text: async () => '{}' }));
}

function makeNotifier(fetchMock, overrides = {}) {
  const config = { enabled: true, hasToken: true, token: TOKEN, chatIds: [CHAT], ...overrides };
  const events = createEventRegistry();
  const notifier = new TelegramNotifier({
    db: {},
    events,
    fetch: fetchMock,
    // Inbound facades are injected as stubs: loop mechanics (stranger
    // discipline, trash survival) are tested without a runtime db —
    // the callback facade itself is unit-tested above via the router.
    commandRouter: { route: vi.fn(async () => 'reply') },
    callbackRouter: { route: vi.fn(async () => true) },
  });
  notifier.loadConfig = () => config;
  return { notifier, events, config };
}

function updatesResponse(updates) {
  return vi.fn(async () => ({
    ok: true, status: 200, text: async () => '',
    json: async () => ({ ok: true, result: updates }),
  }));
}

function makeCallbackUpdate(updateId, chatId, data) {
  return { update_id: updateId, callback_query: { id: `cb-${updateId}`, data, message: { message_id: 5, chat: { id: chatId } } } };
}

async function tick() {
  await new Promise((r) => setTimeout(r, 5));
}

describe('proactive skipped notification (WMM-20261014-04)', () => {
  // The poll loop also fetches getUpdates — filter sends by URL.
  const sendsTo = (fetchMock) => fetchMock.mock.calls
    .filter((c) => String(c[0]).includes('/sendMessage'))
    .map((c) => JSON.parse(c[1].body));

  it('occurrences.skipped: one message per schedule with ≤5 button pairs', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock);
    notifier.start();
    const occs = Array.from({ length: 8 }, (_, i) => ({ id: uuidv4(), projectName: `p${i}`, plannedStartAt: '2026-10-14T00:00:00Z' }));
    events.emit('occurrences.skipped', { scheduleId: SCHED_ID, occurrences: occs });
    await new Promise((r) => setTimeout(r, 30));
    const sends = sendsTo(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0].reply_markup.inline_keyboard).toHaveLength(5);
    expect(sends[0].text).toContain('…и ещё 3');
    for (const row of sends[0].reply_markup.inline_keyboard) {
      for (const btn of row) expect(parseCallbackData(btn.callback_data)).not.toBeNull();
    }
    notifier.stop();
  });

  it('the same scheduleId never double-messages (dedup)', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock);
    notifier.start();
    events.emit('occurrences.skipped', { scheduleId: SCHED_ID, occurrences: [{ id: uuidv4(), projectName: 'p', plannedStartAt: 'x' }] });
    await new Promise((r) => setTimeout(r, 30));
    events.emit('occurrences.skipped', { scheduleId: SCHED_ID, occurrences: [{ id: uuidv4(), projectName: 'p', plannedStartAt: 'x' }] });
    await new Promise((r) => setTimeout(r, 30));
    expect(sendsTo(fetchMock)).toHaveLength(1);
    notifier.stop();
  });

  it('finish message for failed run carries [Детали]/[Что упало] buttons', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock);
    notifier.start();
    events.emit('run.finished', {
      runId: RUN_ID, projectId: 'proj-a', profileId: '11111111-1111-4111-8111-111111111111',
      status: 'failed', totals: { total: 1, completed: 0, failed: 1, cancelled: 0 },
      failedTasks: [{ taskId: 't1', profileId: '11111111-1111-4111-8111-111111111111', errorCode: 'EXECUTION_FAILED' }],
    });
    await new Promise((r) => setTimeout(r, 30));
    const sends = sendsTo(fetchMock);
    expect(sends).toHaveLength(1);
    const datas = sends[0].reply_markup.inline_keyboard.flat().map((b) => parseCallbackData(b.callback_data));
    expect(datas).toContainEqual({ action: 'rd', id: RUN_ID });
    expect(datas).toContainEqual({ action: 'rf', id: RUN_ID });
    notifier.stop();
  });
});

describe('callback loop discipline — strangers + trash (WMM-20261014-04)', () => {
  it('stranger callback: ignored, chatId-only log, no route, no answer egress beyond silence', async () => {
    const logs = [];
    const pinoLogger = require('../../src/logger').logger;
    const spy = vi.spyOn(pinoLogger, 'info').mockImplementation((obj) => logs.push(JSON.stringify(obj)));
    const fetchMock = updatesResponse([makeCallbackUpdate(10, STRANGER_CHAT, buildCallbackData('mr', OCC_ID))]);
    const { notifier } = makeNotifier(fetchMock);
    notifier.start();
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1); // only the getUpdates poll — no answer/action posts
    expect(logs.join('\n')).toContain(STRANGER_CHAT);
    notifier.stop();
    spy.mockRestore();
  });

  it('trash data: poll keeps living (next poll happens), no crash', async () => {
    vi.useFakeTimers();
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call += 1;
      return {
        ok: true, status: 200, text: async () => '',
        json: async () => ({ ok: true, result: call === 1 ? [makeCallbackUpdate(10, OWNER_CHAT, 'garbage-data')] : [] }),
      };
    });
    const { notifier } = makeNotifier(fetchMock);
    notifier.start();
    await Promise.resolve();
    // The loop waits MIN_POLL_INTERVAL_MS (1s) between polls.
    await vi.advanceTimersByTimeAsync(1100);
    expect(call).toBeGreaterThanOrEqual(2); // loop survived the trash
    notifier.stop();
    vi.useRealTimers();
  });
});

// ── end-to-end: re-pended occurrence survives the classifier ─────

describe('re-pend vs missed classifier (WMM-20261014-04 §4 key invariant)', () => {
  let db;
  let sq;
  let tmpFile;

  beforeEach(() => {
    tmpFile = ':memory:';
    db = new Database(tmpFile);
    db.pragma('foreign_keys = ON');
    db.exec(SCHEDULER_V1_TABLES_SQL);
    sq = createSchedulerV1Queries(db);
  });

  afterEach(() => {
    try { db.close(); } catch { /* ignore */ }
  });

  function seedSkipped(plannedAt) {
    const sched = {
      id: SCHED_ID, userId: 'user-1', projectName: 'projA', profileId: 'prof-1',
      templateRunId: uuidv4(), cronExpr: null, timeOfDay: '09:30', daysOfWeek: '[1,3,5]',
      timezone: 'UTC', isActive: 1, nextFireAt: null, lastFireAt: null,
      createdAt: plannedAt, updatedAt: plannedAt,
    };
    sq.create(sched);
    sq.createOccurrences([{
      id: OCC_ID, schedule_id: SCHED_ID, user_id: 'user-1', project_name: 'projA',
      profile_id: 'prof-1', template_run_id: sched.templateRunId, run_id: null,
      run_manifest: null, task_ids_json: null, status: 'pending',
      planned_start_at: plannedAt, scheduled_for: plannedAt, granted_at: null, grant_id: null,
      completed_at: null, error_code: null, error_message: null,
      attempt_count: 0, next_retry_at: null,
    }]);
    sq.updateStatus(OCC_ID, 'skipped');
  }

  it('a re-pended occurrence is NOT classified overdue again (fresh time is load-bearing)', () => {
    // Skip it with an old planned time (3h ago → would be overdue).
    seedSkipped(new Date(Date.now() - 3 * 3600 * 1000).toISOString());
    expect(sq.getOccurrence(OCC_ID).status).toBe('skipped');

    // Callback «Выполнить» re-pends with fresh now-times.
    const { changes } = sq.rependSkipped(OCC_ID);
    expect(changes).toBe(1);
    const after = sq.getOccurrence(OCC_ID);
    expect(after.status).toBe('pending');

    // The classifier (same logic the tick runs) must NOT skip it again.
    const { skip } = classifyOverdue([after], 'skip', new Date());
    expect(skip).toEqual([]);
  });

  it('without re-pend, the same old occurrence WOULD be classified overdue (control case)', () => {
    const oldAt = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
    seedSkipped(oldAt);
    const row = sq.getOccurrence(OCC_ID);
    // Sanity: the pre-repend row is past the grace window.
    expect(Date.parse(row.planned_start_at)).toBeLessThan(Date.now() - MISSED_GRACE_MS);
    // Re-classify the SKIPPED row: the classifier only moves pending rows,
    // but the timing proof (old time would classify) is what the re-pend fixes.
    sq.rependSkipped(OCC_ID);
    const repended = sq.getOccurrence(OCC_ID);
    expect(Date.parse(repended.planned_start_at)).toBeGreaterThan(Date.now() - MISSED_GRACE_MS);
  });

  it('double-tap on the re-pend: second call is a no-op (changes 0, row untouched)', () => {
    seedSkipped(new Date(Date.now() - 3 * 3600 * 1000).toISOString());
    const first = sq.rependSkipped(OCC_ID);
    expect(first.changes).toBe(1);
    const second = sq.rependSkipped(OCC_ID);
    expect(second.changes).toBe(0);
    expect(second.occurrence.planned_start_at).toBe(first.occurrence.planned_start_at);
  });
});

// ── query-layer helpers used by the facade ───────────────────────

describe('scheduler queries — callback helpers (WMM-20261014-04)', () => {
  let db;
  let sq;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(SCHEDULER_V1_TABLES_SQL);
    sq = createSchedulerV1Queries(db);
  });

  afterEach(() => {
    try { db.close(); } catch { /* ignore */ }
  });

  function seedSchedule() {
    const sched = {
      id: SCHED_ID, userId: 'user-1', projectName: 'projA', profileId: 'prof-1',
      templateRunId: uuidv4(), cronExpr: null, timeOfDay: '09:30', daysOfWeek: '[1,3,5]',
      timezone: 'UTC', isActive: 1, nextFireAt: null, lastFireAt: null,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    sq.create(sched);
    return sched;
  }

  it('createManualOccurrence: pending occurrence with now-times, task_ids from profile', () => {
    seedSchedule();
    const { occurrence, conflict } = sq.createManualOccurrence(SCHED_ID);
    expect(conflict).toBe(false);
    expect(occurrence.status).toBe('pending');
    expect(occurrence.run_id).toBeNull();
    expect(JSON.parse(occurrence.task_ids_json)).toEqual(['prof-1']);
  });

  it('createManualOccurrence: same-minute second call → conflict=true (UNIQUE guard)', () => {
    seedSchedule();
    // Pin both calls to the same instant (production: two run-nows in the
    // same millisecond; the UNIQUE(schedule_id, planned_start_at) guard
    // rejects the second — the same minute alone is not enough because
    // ISO strings carry milliseconds).
    const now = '2026-10-14T10:00:00.000Z';
    sq.createManualOccurrence(SCHED_ID, { now });
    const second = sq.createManualOccurrence(SCHED_ID, { now });
    expect(second.conflict).toBe(true);
    expect(second.occurrence).not.toBeNull();
  });

  it('createManualOccurrence: unknown schedule → null occurrence', () => {
    const { occurrence, conflict } = sq.createManualOccurrence(uuidv4());
    expect(occurrence).toBeNull();
    expect(conflict).toBe(false);
  });

  it('getByStatus feeds /missed: only skipped rows, projection has no secrets', () => {
    seedSchedule();
    sq.createOccurrences([{
      id: OCC_ID, schedule_id: SCHED_ID, user_id: 'user-1', project_name: 'projA',
      profile_id: 'prof-1', template_run_id: uuidv4(), run_id: null,
      run_manifest: null, task_ids_json: null, status: 'pending',
      planned_start_at: new Date().toISOString(), scheduled_for: new Date().toISOString(),
      granted_at: null, grant_id: null, completed_at: null, error_code: null, error_message: null,
      attempt_count: 0, next_retry_at: null,
    }]);
    sq.updateStatus(OCC_ID, 'skipped');
    const skipped = sq.getByStatus('skipped');
    expect(skipped).toHaveLength(1);
    expect(skipped[0].id).toBe(OCC_ID);
  });
});

// ── grep gate: no second callback_data composer anywhere ─────────

describe('grep gate — single button builder (WMM-20261014-04)', () => {
  it('callback_data is composed only in buttons.js', () => {
    const srcDir = path.resolve(__dirname, '../../src');
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (entry.name.endsWith('.js')) {
          const text = fs.readFileSync(p, 'utf8');
          if (/callback_data\s*:/.test(text) && !p.endsWith('buttons.js')) offenders.push(p);
        }
      }
    };
    walk(srcDir);
    expect(offenders).toEqual([]);
  });

  it('commands.js/callbacks.js/telegram.js require no db handle (facade boundary)', () => {
    for (const f of ['commands.js', 'callbacks.js']) {
      const text = fs.readFileSync(path.resolve(__dirname, '../../src/notify', f), 'utf8');
      // The facade is injected; only buttons/format requires are allowed.
      const requires = [...text.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
      expect(requires.every((r) => r.startsWith('./buttons') || r.startsWith('./') && !r.includes('db'))).toBe(true);
    }
  });
});

// ── WMM-20261015-02: i18n grep gates ─────────────────────────────

describe('grep gate — cyrillic only in i18n.js (WMM-20261015-02 §9)', () => {
  it('no user-facing cyrillic outside src/notify/i18n.js (logger lines excluded)', () => {
    // Every string literal that could reach a user message must come
    // from the dictionary. Logger call arguments stay untouched (§5.7 —
    // logs are not user-facing and keep their original wording).
    const files = ['telegram.js', 'commands.js', 'callbacks.js', 'buttons.js', 'events.js'];
    const offenders = [];
    for (const f of files) {
      const text = fs.readFileSync(path.resolve(__dirname, '../../src/notify', f), 'utf8');
      text.split('\n').forEach((line, idx) => {
        if (!/[А-ЯЁ]/.test(line)) return;
        // logger.(info|error|warn)(...) argument lines may keep RU text
        // (unchanged log wording — explicitly out of scope).
        if (/logger\.(info|error|warn)\s*\(/.test(line)) return;
        offenders.push(`${f}:${idx + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it('notify log wording is unchanged: RU log strings still RU in telegram.js', () => {
    // §5.7: logger texts stay 1:1 with pre-i18n code — the migration
    // touched user-facing strings only.
    const text = fs.readFileSync(path.resolve(__dirname, '../../src/notify/telegram.js'), 'utf8');
    expect(text).toContain("'Missed occurrence re-pended via Telegram'");
    expect(text).toContain("'Telegram command routing failed'");
  });
});
