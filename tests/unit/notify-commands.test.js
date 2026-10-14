import { describe, it, expect, vi } from 'vitest';

// WMM-20261014-02: chat command router contract tests. The router is
// driven with an in-memory fixture facade (no db, no network, no live
// Telegram — AGENTS_COMMON §9). Covers: /status /profiles /help content,
// caps, unknown-command hint, non-command silence, truncation, secret
// grep, and the structural invariant (facade mutation impossible).
const { createCommandRouter, parseCommand, MAX_REPLY_LENGTH } = require('../../src/notify/commands');

const TOKEN = 'test-bot-token-abc123';
const SECRETS = [
  TOKEN,
  'http://127.0.0.1', // CDP endpoint shape
  'context.json',
  '/data/',
  '/profiles/',
  'user:pass@', // proxy credentials shape
];

function makeFacade(overrides = {}) {
  const runs = overrides.runs || [
    { id: 'run-1', project_id: 'proj-a', status: 'completed', error_code: null },
    { id: 'run-2', project_id: 'proj-b', status: 'failed', error_code: 'EXECUTION_FAILED' },
  ];
  const tally = overrides.tally || {
    'run-1': { completed: 2 },
    'run-2': { completed: 1, failed: 1, timed_out: 1 },
  };
  const schedules = overrides.schedules || [
    { id: 'sched-1', project_name: 'daily-job', next_fire_at: '2026-10-15T04:00:00.000Z' },
  ];
  const profiles = overrides.profiles || [
    { id: 'p1', name: 'auto_001', status: 'running' },
    { id: 'p2', name: 'auto_002', status: 'starting' },
    { id: 'p3', name: 'auto_003', status: 'stopped' },
  ];
  const facade = {
    listRecentRuns: vi.fn((limit) => runs.slice(0, limit)),
    getTaskCounts: vi.fn((runId) => tally[runId] || {}),
    getActiveSchedules: vi.fn(() => schedules),
    listProfiles: vi.fn(() => profiles),
  };
  return { facade, runs, schedules, profiles };
}

function makeRouter(facade) {
  const sent = [];
  const send = vi.fn(async (chatId, text) => { sent.push({ chatId, text }); });
  return { router: createCommandRouter({ queries: facade, send }), send, sent };
}

describe('telegram commands — parser (WMM-20261014-02)', () => {
  it('extracts command names, strips @botname, normalizes case', () => {
    expect(parseCommand('/status')).toBe('/status');
    expect(parseCommand('/Status@my_bot')).toBe('/status');
    expect(parseCommand('  /profiles  ')).toBe('/profiles');
  });

  it('returns null for non-command text (silence, no spam)', () => {
    expect(parseCommand('hello there')).toBeNull();
    expect(parseCommand('')).toBeNull();
    expect(parseCommand('status without slash')).toBeNull();
    expect(parseCommand('/')).toBeNull();
  });
});

describe('telegram commands — /status (WMM-20261014-02)', () => {
  it('lists active schedules and recent runs with counters and failed codes', async () => {
    const { facade } = makeFacade();
    const { router, sent } = makeRouter(facade);
    const reply = await router.route('/status', '123456789');
    expect(sent).toHaveLength(1);
    expect(sent[0].chatId).toBe('123456789');
    expect(reply).toContain('daily-job');
    expect(reply).toContain('proj-a');
    expect(reply).toContain('completed');
    expect(reply).toContain('всего 2'); // run-1: 2 completed tasks
    expect(reply).toContain('успешно 1');
    expect(reply).toContain('EXECUTION_FAILED'); // failed run code
  });

  it('caps runs at 5 and schedules at 10, marks the overflow', async () => {
    const runs = Array.from({ length: 12 }, (_, i) => ({
      id: `run-${i}`, project_id: `p-${i}`, status: 'completed', error_code: null,
    }));
    const schedules = Array.from({ length: 14 }, (_, i) => ({
      id: `s-${i}`, project_name: `job-${i}`, next_fire_at: '2026-10-15T04:00:00.000Z',
    }));
    const { facade } = makeFacade({ runs, schedules, tally: {} });
    const { router } = makeRouter(facade);
    const reply = await router.route('/status', '1');
    // 5 runs listed; jobs 0..9 listed, overflow marked.
    expect(facade.listRecentRuns).toHaveBeenCalledWith(5);
    const runLines = reply.split('\n').filter((l) => l.startsWith('- p-'));
    expect(runLines).toHaveLength(5);
    expect(reply).toContain('job-9');
    expect(reply).not.toContain('job-10');
    expect(reply).toContain('…и ещё 4'); // 14 - 10 schedules
  });

  it('empty data yields an explicit empty-state line, not a crash', async () => {
    const { facade } = makeFacade({ runs: [], schedules: [], tally: {} });
    const { router } = makeRouter(facade);
    const reply = await router.route('/status', '1');
    expect(reply).toContain('ранов нет');
    expect(reply).toContain('Активные расписания: 0');
  });

  it('a throwing facade read degrades the section without killing the reply', async () => {
    const { facade } = makeFacade();
    facade.getActiveSchedules = vi.fn(() => { throw new Error('db locked'); });
    const { router } = makeRouter(facade);
    const reply = await router.route('/status', '1');
    expect(reply).toContain('Активные расписания: 0');
    expect(reply).toContain('proj-a'); // runs section still renders
  });
});

describe('telegram commands — /profiles (WMM-20261014-02)', () => {
  it('lists running/starting profiles and counts stopped', async () => {
    const { facade } = makeFacade();
    const { router } = makeRouter(facade);
    const reply = await router.route('/profiles', '123456789');
    expect(reply).toContain('auto_001');
    expect(reply).toContain('auto_002');
    expect(reply).toContain('running');
    expect(reply).toContain('starting');
    expect(reply).toContain('Остановлено: 1');
    expect(reply).not.toContain('auto_003'); // stopped not listed by name
  });

  it('caps the active list at 30 and marks the overflow', async () => {
    const profiles = Array.from({ length: 35 }, (_, i) => ({ id: `p${i}`, name: `auto_${i}`, status: 'running' }));
    const { facade } = makeFacade({ profiles });
    const { router } = makeRouter(facade);
    const reply = await router.route('/profiles', '1');
    const activeLines = reply.split('\n').filter((l) => l.startsWith('- auto_'));
    expect(activeLines).toHaveLength(30);
    expect(reply).toContain('…и ещё 5');
  });
});

describe('telegram commands — /help + unknown (WMM-20261014-02)', () => {
  it('/help lists the three commands with descriptions', async () => {
    const { facade } = makeFacade();
    const { router } = makeRouter(facade);
    const reply = await router.route('/help', '1');
    expect(reply).toContain('/status');
    expect(reply).toContain('/profiles');
    expect(reply).toContain('/help');
    expect(facade.listRecentRuns).not.toHaveBeenCalled();
  });

  it('unknown command yields the short hint', async () => {
    const { facade } = makeFacade();
    const { router, sent } = makeRouter(facade);
    const reply = await router.route('/deploy', '1');
    expect(reply).toContain('Неизвестная команда');
    expect(reply).toContain('/status /profiles /missed /help');
    expect(sent).toHaveLength(1);
  });

  it('non-command text is silently ignored (zero sends)', async () => {
    const { facade } = makeFacade();
    const { router, sent } = makeRouter(facade);
    const reply = await router.route('привет, бот', '1');
    expect(reply).toBeNull();
    expect(sent).toHaveLength(0);
  });
});

describe('telegram commands — boundary (WMM-20261014-02)', () => {
  it('replies never contain tokens, CDP endpoints, paths or credentials', async () => {
    const { facade } = makeFacade();
    const { router } = makeRouter(facade);
    for (const cmd of ['/status', '/profiles', '/help']) {
      const reply = await router.route(cmd, '1');
      for (const secret of SECRETS) {
        expect(reply).not.toContain(secret);
      }
    }
  });

  it('every reply is bounded to the 4096 message limit (truncation)', async () => {
    const bigRuns = Array.from({ length: 5 }, (_, i) => ({
      id: `run-${i}`,
      project_id: 'x'.repeat(2000), // 5 × 2000 > 4096 without truncation
      status: 'completed',
      error_code: 'E'.repeat(500),
    }));
    const { facade } = makeFacade({ runs: bigRuns, tally: {} });
    const { router, sent } = makeRouter(facade);
    await router.route('/status', '1');
    expect(sent[0].text.length).toBeLessThanOrEqual(MAX_REPLY_LENGTH + 1); // +1 for the ellipsis
  });

  it('the facade is read-only from the router side: route only calls read methods', async () => {
    const { facade } = makeFacade();
    const { router } = makeRouter(facade);
    await router.route('/status', '1');
    const called = Object.keys(facade).filter((k) => facade[k].mock.calls.length > 0);
    // All invoked facade members must be pure reads (list*/get*).
    for (const key of called) {
      expect(key).toMatch(/^(list|get)/);
    }
  });
});
