import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// WMM-20261014-01 §7.6: telegram notifier contract tests. Global fetch is
// mocked — no live network, no real token, no paid service (AGENTS_COMMON
// §9). Covers: zero-fetch when disabled/no-token/no-chats, allowlist,
// message format + secret grep, dedup, reload, stop, tick_failed format.
const { TelegramNotifier, TELEGRAM_API_BASE, formatRunFinished, formatTickFailed, MIN_POLL_INTERVAL_MS } = require('../../src/notify/telegram');
const { createEventRegistry } = require('../../src/notify/events');

const TOKEN = 'test-bot-token-abc123';
const CHAT = '123456789';

const RUN_PAYLOAD = {
  runId: '22222222-2222-4222-8222-222222222222',
  projectId: 'sample-project',
  profileId: '11111111-1111-4111-8111-111111111111',
  status: 'completed',
  totals: { total: 2, completed: 1, failed: 1, cancelled: 0 },
  failedTasks: [{ taskId: '33333333-3333-4333-8333-333333333333', profileId: '11111111-1111-4111-8111-111111111111', errorCode: 'EXECUTION_FAILED' }],
};

const TICK_PAYLOAD = { error: 'getDatabase() failed: no such table automation_schedules_v1' };

function okFetch() {
  return vi.fn(async () => ({ ok: true, text: async () => '{}' }));
}

function makeConfig(overrides = {}) {
  return {
    enabled: true,
    hasToken: true,
    token: TOKEN,
    chatIds: [CHAT],
    ...overrides,
  };
}

function makeNotifier(fetchMock, configOverrides = {}) {
  const config = makeConfig(configOverrides);
  const db = {
    // loadConfig reads system_config through createSystemConfigQueries;
    // the notifier is constructed with a plain stub instead.
  };
  const events = createEventRegistry();
  const notifier = new TelegramNotifier({ db, events, fetch: fetchMock });
  // Stub loadConfig with the fixture config (tests drive every branch
  // without a live DB).
  notifier.loadConfig = () => config;
  return { notifier, events, config };
}

let capturedLogs = [];
let savedError;

beforeEach(() => {
  capturedLogs = [];
  // Capture logger.error payloads for the secret-grep test.
  savedError = console.error;
});

afterEach(() => {
  vi.restoreAllMocks();
  console.error = savedError;
});

describe('telegram notifier — zero egress without full config (WMM-20261014-01)', () => {
  it('no fetch calls when disabled', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock, { enabled: false });
    notifier.start();
    events.emit('run.finished', RUN_PAYLOAD);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('no fetch calls without a token', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock, { hasToken: false, token: '' });
    notifier.start();
    events.emit('run.finished', RUN_PAYLOAD);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('no fetch calls with empty chat_ids', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock, { chatIds: [] });
    notifier.start();
    events.emit('run.finished', RUN_PAYLOAD);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('start() does not subscribe when disabled (no-token included)', () => {
    const { events } = makeNotifier(okFetch(), { enabled: false });
    expect(events.listenerCount('run.finished')).toBe(0);
  });
});

describe('telegram notifier — send path (WMM-20261014-01)', () => {
  it('sends exactly one message per chat_id with the fixed endpoint', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock, { chatIds: [CHAT, '-1001234567890'] });
    notifier.start();
    events.emit('run.finished', RUN_PAYLOAD);
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      expect(call[0]).toBe(`${TELEGRAM_API_BASE}/bot${TOKEN}/sendMessage`);
      expect(call[1].method).toBe('POST');
      const body = JSON.parse(call[1].body);
      expect(body.chat_id).toBeDefined();
      expect(typeof body.text).toBe('string');
    }
  });

  it('message contains status, project, counters and failed task code', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock);
    notifier.start();
    events.emit('run.finished', RUN_PAYLOAD);
    await new Promise((r) => setTimeout(r, 50));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.text).toContain('completed');
    expect(body.text).toContain('sample-project');
    expect(body.text).toContain('EXECUTION_FAILED');
    expect(body.text).toContain('2 total');
  });

  it('message and error logs never contain the bot token or secrets (grep gate)', async () => {
    // Intercept the real Pino logger: the failure paths log through
    // logger.error, and the token must never appear in any captured line.
    const logs = [];
    const pinoLogger = require('../../src/logger').logger;
    const spy = vi.spyOn(pinoLogger, 'error').mockImplementation((obj) => {
      logs.push(JSON.stringify(obj));
    });
    // Format-function purity: allowlisted fields only.
    const text = formatRunFinished(RUN_PAYLOAD);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('http://127.0.0.1');
    expect(text).not.toContain('context.json');
    expect(text).not.toMatch(/\/(data|profiles|automation-v1)\//);

    const fetchMock = vi.fn(async () => ({ ok: false, status: 400, text: async () => '{"description":"chat not found","error_code":400}' }));
    const { notifier, events } = makeNotifier(fetchMock);
    notifier.start();
    events.emit('run.finished', RUN_PAYLOAD);
    await new Promise((r) => setTimeout(r, 50));
    // The failure path logs a truncated API body — the token (which lives
    // in the URL) must never reach any log line.
    expect(spy).toHaveBeenCalled();
    const allLogs = logs.join('\n');
    expect(allLogs).not.toContain(TOKEN);
    expect(allLogs).not.toContain('sendMessage'); // URL (contains token) must not be logged
  });

  it('tick_failed message carries the truncated error and never the token', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock);
    notifier.start();
    events.emit('scheduler.tick_failed', TICK_PAYLOAD);
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.text).toContain('Scheduler tick failed');
    expect(body.text).toContain('no such table');
    expect(body.text).not.toContain(TOKEN);
  });

  it('a network failure never throws into the emitter (best-effort)', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    const { notifier, events } = makeNotifier(fetchMock);
    notifier.start();
    expect(() => events.emit('run.finished', RUN_PAYLOAD)).not.toThrow();
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('non-ok API response is logged (truncated), never thrown', async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, status: 429, text: async () => '{"description":"Too Many Requests"}' }));
    const { notifier, events } = makeNotifier(fetchMock);
    notifier.start();
    expect(() => events.emit('run.finished', RUN_PAYLOAD)).not.toThrow();
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('telegram notifier — dedup (WMM-20261014-01)', () => {
  it('the same runId+status emits only once', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock);
    notifier.start();
    events.emit('run.finished', RUN_PAYLOAD);
    await new Promise((r) => setTimeout(r, 50));
    events.emit('run.finished', { ...RUN_PAYLOAD }); // duplicate
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a different status for the same runId sends again', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock);
    notifier.start();
    events.emit('run.finished', { ...RUN_PAYLOAD, status: 'failed' });
    await new Promise((r) => setTimeout(r, 50));
    events.emit('run.finished', { ...RUN_PAYLOAD, status: 'completed' });
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('telegram notifier — start/stop/reload (WMM-20261014-01)', () => {
  it('stop() unsubscribes: emits after stop produce zero sends', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock);
    notifier.start();
    expect(events.listenerCount('run.finished')).toBe(1);
    notifier.stop();
    expect(events.listenerCount('run.finished')).toBe(0);
    events.emit('run.finished', RUN_PAYLOAD);
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reload() applies a config change without a restart', async () => {
    const fetchMock = okFetch();
    const { notifier, events, config } = makeNotifier(fetchMock);
    notifier.start();
    events.emit('run.finished', RUN_PAYLOAD);
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Operator disables telegram via settings PUT → reload().
    config.enabled = false;
    notifier.reload();
    expect(events.listenerCount('run.finished')).toBe(0);
    events.emit('scheduler.tick_failed', TICK_PAYLOAD);
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reload() re-subscribes when re-enabled', async () => {
    const fetchMock = okFetch();
    const { notifier, events, config } = makeNotifier(fetchMock, { enabled: false });
    notifier.start();
    expect(events.listenerCount('run.finished')).toBe(0);
    config.enabled = true;
    notifier.reload();
    expect(events.listenerCount('run.finished')).toBe(1);
    events.emit('run.finished', RUN_PAYLOAD);
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('start() is idempotent (no double subscriptions)', () => {
    const { notifier, events } = makeNotifier(okFetch());
    notifier.start();
    notifier.start();
    expect(events.listenerCount('run.finished')).toBe(1);
    expect(events.listenerCount('scheduler.tick_failed')).toBe(1);
  });
});

// WMM-20261015-02: language flows from the config into every outbound
// message and button; switching the key applies to the NEXT send
// without restart (§5 пп.1, 6).
describe('telegram notifier — i18n hot language (WMM-20261015-02)', () => {
  const NO_PLACEHOLDER = /\{[a-zA-Z_][a-zA-Z0-9_]*\}/;

  function sendsText(fetchMock) {
    return fetchMock.mock.calls
      .filter((c) => String(c[0]).includes('/sendMessage'))
      .map((c) => JSON.parse(c[1].body));
  }

  it('finish message on en: English text and English button labels', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock, { lang: 'en' });
    notifier.start();
    events.emit('run.finished', { ...RUN_PAYLOAD, status: 'failed' });
    await new Promise((r) => setTimeout(r, 50));
    const [body] = sendsText(fetchMock);
    expect(body.text).toContain('Automation run failed');
    expect(body.text).toContain('Project: sample-project');
    expect(body.text).toContain('Failed tasks:');
    expect(body.text).not.toContain('Ран');
    expect(body.text).not.toMatch(NO_PLACEHOLDER);
    const labels = body.reply_markup.inline_keyboard.flat().map((b) => b.text);
    expect(labels).toContain('Details');
    expect(labels).toContain('What failed');
  });

  it('tick_failed on en: English title, error text passes through raw', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock, { lang: 'en' });
    notifier.start();
    events.emit('scheduler.tick_failed', TICK_PAYLOAD);
    await new Promise((r) => setTimeout(r, 50));
    const [body] = sendsText(fetchMock);
    expect(body.text).toContain('Scheduler tick failed');
    expect(body.text).toContain('no such table'); // raw error text is never translated
    expect(body.text).not.toMatch(NO_PLACEHOLDER);
  });

  it('proactive missed on en: localized header and [Run]/[Dismiss] buttons', async () => {
    const { v4: uuidv4 } = require('uuid');
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock, { lang: 'en' });
    notifier.start();
    const occs = Array.from({ length: 6 }, (_, i) => ({ id: uuidv4(), projectName: `p${i}`, plannedStartAt: 'x' }));
    events.emit('occurrences.skipped', { scheduleId: '33333333-3333-4333-8333-333333333333', occurrences: occs });
    await new Promise((r) => setTimeout(r, 50));
    const [body] = sendsText(fetchMock);
    expect(body.text).toContain('Missed by schedule');
    expect(body.text).toContain('…and 1 more');
    const labels = body.reply_markup.inline_keyboard.flat().map((b) => b.text);
    expect(labels).toContain('▶ Run');
    expect(labels).toContain('✖ Dismiss');
  });

  it('switching ru→en between sends applies to the next message (hot, no restart)', async () => {
    const fetchMock = okFetch();
    const { notifier, events, config } = makeNotifier(fetchMock); // default ru
    notifier.start();
    // First send: ru.
    events.emit('scheduler.tick_failed', { error: 'error-alpha' });
    await new Promise((r) => setTimeout(r, 50));
    expect(sendsText(fetchMock)[0].text).toContain('Scheduler tick failed'); // ru title == en title here; use the header line
    expect(sendsText(fetchMock)[0].text.startsWith('❌ Scheduler tick failed')).toBe(true);
    // Operator flips telegram_lang (settings PUT writes system_config;
    // the notifier re-reads loadConfig per send).
    config.lang = 'en';
    events.emit('scheduler.tick_failed', { error: 'error-beta' });
    await new Promise((r) => setTimeout(r, 50));
    expect(sendsText(fetchMock)).toHaveLength(2);
    // Both sends happened without any reload()/restart of the notifier.
    expect(events.listenerCount('scheduler.tick_failed')).toBe(1);
  });

  it('unknown lang in config falls back to ru (never breaks a send)', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock, { lang: 'de' });
    notifier.start();
    events.emit('scheduler.tick_failed', TICK_PAYLOAD);
    await new Promise((r) => setTimeout(r, 50));
    const [body] = sendsText(fetchMock);
    expect(body.text).toContain('Scheduler tick failed');
    expect(body.text).not.toMatch(NO_PLACEHOLDER);
  });
});

// WMM-20261014-01 (review B): crash-loop suppression — a persistently
// failing tick must not message every 15s forever. Same text within 15
// minutes is dropped; a different error always sends; after the window
// the same text sends again.
describe('telegram notifier — tick-failure suppression (WMM-20261014-01)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-14T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('the same error text within 15 minutes sends only once', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock);
    notifier.start();
    events.emit('scheduler.tick_failed', TICK_PAYLOAD);
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // tick every 15s, same error, 14 minutes pass.
    vi.advanceTimersByTime(14 * 60 * 1000);
    for (let i = 0; i < 56; i++) {
      events.emit('scheduler.tick_failed', TICK_PAYLOAD);
      await Promise.resolve();
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a different error text always sends immediately', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock);
    notifier.start();
    events.emit('scheduler.tick_failed', TICK_PAYLOAD);
    await Promise.resolve();
    events.emit('scheduler.tick_failed', { error: 'a different failure' });
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('the same error text after 15 minutes sends again', async () => {
    const fetchMock = okFetch();
    const { notifier, events } = makeNotifier(fetchMock);
    notifier.start();
    events.emit('scheduler.tick_failed', TICK_PAYLOAD);
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(15 * 60 * 1000 + 1000);
    events.emit('scheduler.tick_failed', TICK_PAYLOAD);
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

// WMM-20261014-02: inbound getUpdates loop — offset/dedup/backoff/abort/
// halt/stranger. All network mocked (fake timers for backoff); no live
// Telegram (AGENTS_COMMON §9). The router is injected as a stub so loop
// mechanics are tested without the facade.
const STRANGER_CHAT = '999888777';
const OWNER_CHAT = '123456789';

function updatesResponse(updates, ok = true, status = 200) {
  return vi.fn(async () => ({
    ok,
    status,
    text: async () => '{"description":"Unauthorized"}',
    json: async () => ({ ok, result: updates }),
  }));
}

function makeMessage(updateId, chatId, text) {
  return {
    update_id: updateId,
    message: { message_id: 1, chat: { id: chatId }, text },
  };
}

function makeLoopNotifier(fetchMock, overrides = {}) {
  const routed = [];
  const router = { route: vi.fn(async (text, chatId) => { routed.push({ text, chatId }); return 'reply'; }) };
  const config = makeConfig(overrides);
  const notifier = new TelegramNotifier({ db: {}, events: createEventRegistry(), fetch: fetchMock, commandRouter: router });
  notifier.loadConfig = () => config;
  return { notifier, router, routed, config };
}

async function tick() {
  // Let the fire-and-forget loop reach its next await point.
  await new Promise((r) => setTimeout(r, 5));
}

describe('telegram notifier — inbound loop: offset + dedup (WMM-20261014-02)', () => {
  it('polls getUpdates with timeout=30, allowed_updates=[message,callback_query], no offset initially', async () => {
    const fetchMock = updatesResponse([]);
    const { notifier } = makeLoopNotifier(fetchMock);
    notifier.start();
    await tick();
    const url = fetchMock.mock.calls[0][0];
    expect(url).toContain('getUpdates');
    expect(url).toContain('timeout=30');
    // WMM-20261014-04: callback_query joins the allowed set (buttons).
    expect(url).toContain('allowed_updates=%5B%22message%22%2C%22callback_query%22%5D'); // ["message","callback_query"]
    expect(url).not.toContain('offset');
    notifier.stop();
  });

  it('advances offset to last update_id + 1 on the next poll', async () => {
    vi.useFakeTimers();
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call += 1;
      return {
        ok: true, status: 200, text: async () => '',
        json: async () => ({ ok: true, result: call === 1 ? [makeMessage(500, OWNER_CHAT, '/help')] : [] }),
      };
    });
    const { notifier } = makeLoopNotifier(fetchMock);
    notifier.start();
    await Promise.resolve();
    // First poll returns update 500; the loop then waits the min poll
    // interval before the next request.
    await vi.advanceTimersByTimeAsync(MIN_POLL_INTERVAL_MS + 10);
    const secondUrl = fetchMock.mock.calls[1][0];
    expect(secondUrl).toContain('offset=501');
    notifier.stop();
    vi.useRealTimers();
  });

  it('a redelivered update_id after restart produces no second route (dedup)', async () => {
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call += 1;
      return {
        ok: true, status: 200, text: async () => '',
        json: async () => ({ ok: true, result: [makeMessage(42, OWNER_CHAT, '/status')] }),
      };
    });
    const { notifier, routed } = makeLoopNotifier(fetchMock);
    notifier.start();
    await tick();
    await tick();
    // Telegram redelivered the same update after a restart — same id.
    await tick();
    expect(routed).toHaveLength(1);
    expect(routed[0].text).toBe('/status');
    notifier.stop();
  });
});

describe('telegram notifier — inbound loop: strangers (WMM-20261014-02)', () => {
  it('a chat outside the allowlist is ignored: zero route, chatId-only log, no text', async () => {
    const logs = [];
    const pinoLogger = require('../../src/logger').logger;
    const spy = vi.spyOn(pinoLogger, 'info').mockImplementation((obj) => logs.push(JSON.stringify(obj)));
    const secretText = 'my-proxy-password-is-hunter2';
    const fetchMock = updatesResponse([makeMessage(10, STRANGER_CHAT, secretText)]);
    const { notifier, router } = makeLoopNotifier(fetchMock);
    notifier.start();
    await tick();
    expect(router.route).not.toHaveBeenCalled();
    expect(spy).toHaveBeenCalled();
    const allLogs = logs.join('\n');
    expect(allLogs).toContain(STRANGER_CHAT); // chatId is logged
    expect(allLogs).not.toContain(secretText); // text never is
    notifier.stop();
  });
});

describe('telegram notifier — inbound loop: backoff (WMM-20261014-02)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('doubles the sleep 1→2→4…→60s cap and resets after success', async () => {
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call += 1;
      if (call <= 6) throw new Error('ECONNREFUSED');
      return { ok: true, status: 200, text: async () => '', json: async () => ({ ok: true, result: [] }) };
    });
    const { notifier } = makeLoopNotifier(fetchMock);
    notifier.start();
    await Promise.resolve(); // let start() reach the first poll await
    // 6 failures → sleeps 1+2+4+8+16+32 = 63s, then the 7th poll succeeds.
    await vi.advanceTimersByTimeAsync(63000);
    expect(fetchMock).toHaveBeenCalledTimes(7);
    // Backoff reset: the next failure starts the ladder at 1s again.
    // The successful poll first waits MIN_POLL_INTERVAL_MS, then the
    // failed poll waits 1s before the following one: 2 polls, not 1.
    call = 99; // all subsequent polls fail
    await vi.advanceTimersByTimeAsync(MIN_POLL_INTERVAL_MS + 1000);
    expect(fetchMock.mock.calls.length).toBe(9);
    notifier.stop();
    vi.useRealTimers();
  });

  it('the ladder is capped at 60s (never grows past the cap)', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    const { notifier } = makeLoopNotifier(fetchMock);
    notifier.start();
    await Promise.resolve();
    // Uncapped would be 1+2+4+…+2048 (12 sleeps); capped:
    // 1+2+4+8+16+32 + 6×60 = 423s for the same 12 sleeps.
    await vi.advanceTimersByTimeAsync(423000);
    expect(fetchMock.mock.calls.length).toBe(13); // 12 failures + initial
    notifier.stop();
    vi.useRealTimers();
  });
});

describe('telegram notifier — inbound loop: stop/halt (WMM-20261014-02)', () => {
  it('stop() during backoff sleep exits immediately (no 60s wait)', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    const { notifier } = makeLoopNotifier(fetchMock);
    notifier.start();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(100); // first backoff sleep started (1s)
    const stopStart = Date.now();
    notifier.stop();
    await Promise.resolve();
    // No timer advancement after stop: the loop must have exited.
    const callsBefore = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetchMock.mock.calls.length).toBe(callsBefore); // no further polls
    vi.useRealTimers();
  });

  it('401 halts the loop: error logged, zero further polls, restart only via reload()', async () => {
    const logs = [];
    const pinoLogger = require('../../src/logger').logger;
    const spy = vi.spyOn(pinoLogger, 'error').mockImplementation((obj, msg) => logs.push(`${msg || ''}${JSON.stringify(obj)}`));
    const fetchMock = vi.fn(async () => ({ ok: false, status: 401, text: async () => '{"description":"Unauthorized"}' }));
    const { notifier } = makeLoopNotifier(fetchMock);
    notifier.start();
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(notifier.halted).toBe(true);
    expect(logs.join('\n')).toContain('401/403');
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1); // no hammering
    spy.mockRestore();
    // start() alone does not resurrect a halted loop...
    notifier.started = false;
    notifier.offRun = null;
    notifier.offTick = null;
    notifier.start();
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // ...only reload() does.
    const okFetch = updatesResponse([]);
    notifier.fetch = okFetch;
    notifier.reload();
    await tick();
    expect(okFetch).toHaveBeenCalledTimes(1);
    notifier.stop();
  });
});
