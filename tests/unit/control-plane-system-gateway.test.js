import { describe, it, expect } from 'vitest';

// WMM-20261216-01: allowlist-гейт для system-stats slice (TS §23.3).
// Паттерн — tests/unit/control-plane-proxy-ops-gateway.test.js: литеральная
// форма пути, строгий метод, фиксированный таймаут/лимит ответа и
// requestFn-seam вместо сетевого I/O.
const {
  RUNTIME_SYSTEM_OPS,
  RUNTIME_SYSTEM_STATS_PATH,
  RUNTIME_SYSTEM_TIMEOUT_MS,
  RUNTIME_SYSTEM_MAX_RESPONSE_BYTES,
  isAllowedSystemPath,
  isAllowedSystemMethod,
  requestSystemStats,
  requestRuntime,
} = require('../../src/control-plane/runtime-gateway.js');

const HOST = 'runtime-0123456789ab';

function unavailableError() {
  return expect.objectContaining({ code: 'RUNTIME_UNAVAILABLE' });
}

describe('system-stats gateway allowlist (WMM-20261216-01)', () => {
  it('ровно одна литеральная операция GET /api/internal/system/stats', () => {
    expect(RUNTIME_SYSTEM_OPS).toEqual({
      systemStats: { method: 'GET', path: '/api/internal/system/stats' },
    });
    expect(RUNTIME_SYSTEM_STATS_PATH).toBe('/api/internal/system/stats');
  });

  it('isAllowedSystemPath: только точный литеральный путь', () => {
    expect(isAllowedSystemPath('/api/internal/system/stats')).toBe(true);

    const bad = [
      '/api/internal/system/stats/',
      '/api/internal/system/stats/..',
      '/api/internal/system/stats?x=1',
      '/api/internal/system/stats/extra',
      '/api/internal/system',
      '/api/internal/system/',
      '/api/internal/system/statsx',
      '/api/internal/system/stats/../../profiles',
      '//api/internal/system/stats',
      '/api/internal/profiles',
      '/health',
      '',
      null,
      undefined,
      42,
    ];
    for (const p of bad) expect(isAllowedSystemPath(p), String(p)).toBe(false);
  });

  it('isAllowedSystemMethod: только GET на литеральном пути', () => {
    expect(isAllowedSystemMethod('GET', '/api/internal/system/stats')).toBe(true);
    expect(isAllowedSystemMethod('get', '/api/internal/system/stats')).toBe(true);
    for (const m of ['POST', 'PUT', 'DELETE', 'PATCH', 'HEAD']) {
      expect(isAllowedSystemMethod(m, '/api/internal/system/stats'), m).toBe(false);
    }
    // Метод GET на чужом пути — тоже запрещён.
    expect(isAllowedSystemMethod('GET', '/api/internal/system/stats/extra')).toBe(false);
    expect(isAllowedSystemMethod('GET', '/health')).toBe(false);
  });

  it('таймаут 5с и лимит ответа 16 КиБ (как у /health)', () => {
    expect(RUNTIME_SYSTEM_TIMEOUT_MS).toBe(5000);
    expect(RUNTIME_SYSTEM_MAX_RESPONSE_BYTES).toBe(16 * 1024);
  });

  it('systemStats НЕ пробрасывается в общий requestRuntime-мап', async () => {
    await expect(requestRuntime({ host: HOST, op: 'systemStats' })).rejects.toEqual(unavailableError());
    await expect(requestRuntime({ bearerToken: 't', host: HOST, op: 'systemStats' })).rejects.toEqual(unavailableError());
  });

  it('requestSystemStats: без bearer / с плохим алиасом -> UNAVAILABLE', async () => {
    await expect(requestSystemStats({ host: HOST })).rejects.toEqual(unavailableError());
    await expect(requestSystemStats({ bearerToken: '', host: HOST })).rejects.toEqual(unavailableError());
    await expect(requestSystemStats({ bearerToken: 't', host: 'bad-host' })).rejects.toEqual(unavailableError());
    await expect(requestSystemStats({ bearerToken: 't', host: 'runtime-../../etc' })).rejects.toEqual(unavailableError());
    // Без транспорта (requestFn отсутствует) — сетевой вызов не выполняется
    // в юнит-контексте: проверяем отказ по невалидному входу до транспорта.
    await expect(requestSystemStats({})).rejects.toEqual(unavailableError());
  });

  it('requestFn-seam: успех резолвится в {status, body} без интерпретации тела', async () => {
    const calls = [];
    const body = { collected_at: '2026-12-16T00:00:00.000Z', streams: { bridge_active: 3 } };
    const result = await requestSystemStats({
      bearerToken: 't',
      host: HOST,
      requestFn: async (call) => {
        calls.push(call);
        return { status: 200, body };
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/api/internal/system/stats', op: 'systemStats' });
    expect(calls[0].bearerToken).toBe('t');
    expect(calls[0].body).toBeUndefined();
    expect(result).toEqual({ status: 200, body });
  });

  it('requestFn-seam: сбой транспорта и не-2xx -> UNAVAILABLE / UPSTREAM', async () => {
    await expect(requestSystemStats({
      bearerToken: 't',
      host: HOST,
      requestFn: async () => { throw new Error('boom'); },
    })).rejects.toEqual(unavailableError());

    await expect(requestSystemStats({
      bearerToken: 't',
      host: HOST,
      requestFn: async () => ({ status: 500, body: { error: 'x' } }),
    })).rejects.toEqual(expect.objectContaining({ code: 'RUNTIME_UPSTREAM' }));

    // Мусор вместо JSON-объекта не ретранслируется наружу.
    await expect(requestSystemStats({
      bearerToken: 't',
      host: HOST,
      requestFn: async () => ({ status: 200, body: 'not-an-object' }),
    })).rejects.toEqual(unavailableError());
    await expect(requestSystemStats({
      bearerToken: 't',
      host: HOST,
      requestFn: async () => ({ status: 200, body: [1, 2] }),
    })).rejects.toEqual(unavailableError());
  });

  it('requestFn-seam: ответ больше 16 КиБ отклоняется (oversized)', async () => {
    const huge = { collected_at: 'x'.repeat(20000) };
    await expect(requestSystemStats({
      bearerToken: 't',
      host: HOST,
      requestFn: async () => ({ status: 200, body: huge }),
    })).rejects.toEqual(unavailableError());
  });
});
