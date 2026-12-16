import { describe, it, expect } from 'vitest';

// WMM-20261216-02: allowlist-гейт для log-retention slice (TS §23.4, FR5).
// Паттерн — tests/unit/control-plane-system-gateway.test.js: литеральная
// форма путей, строгие методы, фиксированные таймауты/лимиты ответа и
// requestFn-seam вместо сетевого I/O.
const {
  RUNTIME_RETENTION_OPS,
  RUNTIME_RETENTION_PATH,
  RUNTIME_RETENTION_RUN_PATH,
  RUNTIME_RETENTION_TIMEOUT_MS,
  RUNTIME_RETENTION_RUN_TIMEOUT_MS,
  RUNTIME_RETENTION_MAX_RESPONSE_BYTES,
  isAllowedRetentionPath,
  isAllowedRetentionMethod,
  requestRetentionRuntime,
  requestRuntime,
} = require('../../src/control-plane/runtime-gateway.js');

const HOST = 'runtime-0123456789ab';

function unavailableError() {
  return expect.objectContaining({ code: 'RUNTIME_UNAVAILABLE' });
}

describe('log-retention gateway allowlist (WMM-20261216-02)', () => {
  it('ровно три литеральные операции: GET/PUT retention + POST run', () => {
    expect(RUNTIME_RETENTION_OPS).toEqual({
      getLogRetention: { method: 'GET', path: '/api/settings/retention', timeoutMs: 5000 },
      updateLogRetention: { method: 'PUT', path: '/api/settings/retention', timeoutMs: 5000 },
      runLogCleanup: { method: 'POST', path: '/api/settings/retention/run', timeoutMs: 30000 },
    });
    expect(RUNTIME_RETENTION_PATH).toBe('/api/settings/retention');
    expect(RUNTIME_RETENTION_RUN_PATH).toBe('/api/settings/retention/run');
  });

  it('таймауты: 5с на чтение/запись, 30с на run; лимит ответа 16 КиБ', () => {
    expect(RUNTIME_RETENTION_TIMEOUT_MS).toBe(5000);
    expect(RUNTIME_RETENTION_RUN_TIMEOUT_MS).toBe(30000);
    expect(RUNTIME_RETENTION_MAX_RESPONSE_BYTES).toBe(16 * 1024);
  });

  it('isAllowedRetentionPath: только два точных литеральных пути', () => {
    expect(isAllowedRetentionPath('/api/settings/retention')).toBe(true);
    expect(isAllowedRetentionPath('/api/settings/retention/run')).toBe(true);

    // Всё прочее — false: wildcard, suffixes, query, чужие роуты.
    expect(isAllowedRetentionPath('/api/settings')).toBe(false);
    expect(isAllowedRetentionPath('/api/settings/retention/')).toBe(false);
    expect(isAllowedRetentionPath('/api/settings/retention?x=1')).toBe(false);
    expect(isAllowedRetentionPath('/api/settings/retention/run/extra')).toBe(false);
    expect(isAllowedRetentionPath('/api/settings/retentionXXX')).toBe(false);
    expect(isAllowedRetentionPath('/api/settings/automation')).toBe(false);
    expect(isAllowedRetentionPath('/health')).toBe(false);
    expect(isAllowedRetentionPath('')).toBe(false);
  });

  it('isAllowedRetentionMethod: строгая пара path×method', () => {
    expect(isAllowedRetentionMethod('GET', '/api/settings/retention')).toBe(true);
    expect(isAllowedRetentionMethod('PUT', '/api/settings/retention')).toBe(true);
    expect(isAllowedRetentionMethod('POST', '/api/settings/retention/run')).toBe(true);

    // Кросс-матчи запрещены.
    expect(isAllowedRetentionMethod('POST', '/api/settings/retention')).toBe(false);
    expect(isAllowedRetentionMethod('DELETE', '/api/settings/retention')).toBe(false);
    expect(isAllowedRetentionMethod('GET', '/api/settings/retention/run')).toBe(false);
    expect(isAllowedRetentionMethod('POST', '/api/settings/retention/other')).toBe(false);
    expect(isAllowedRetentionMethod('get', '/api/settings/retention')).toBe(true); // нормализация регистра
  });

  it('retention-опы НЕ пробрасываются в общий requestRuntime-мап', async () => {
    await expect(requestRuntime({ host: HOST, op: 'getLogRetention' })).rejects.toEqual(unavailableError());
    await expect(requestRuntime({ bearerToken: 't', host: HOST, op: 'runLogCleanup' })).rejects.toEqual(unavailableError());
  });

  it('requestRetentionRuntime: неизвестный op / нет bearer / плохой алиас -> UNAVAILABLE', async () => {
    await expect(requestRetentionRuntime({ bearerToken: 't', host: HOST, op: 'nope' })).rejects.toEqual(unavailableError());
    await expect(requestRetentionRuntime({ host: HOST, op: 'getLogRetention' })).rejects.toEqual(unavailableError());
    await expect(requestRetentionRuntime({ bearerToken: '', host: HOST, op: 'getLogRetention' })).rejects.toEqual(unavailableError());
    await expect(requestRetentionRuntime({ bearerToken: 't', host: 'bad-host', op: 'getLogRetention' })).rejects.toEqual(unavailableError());
    await expect(requestRetentionRuntime({ bearerToken: 't', host: 'runtime-../../etc', op: 'getLogRetention' })).rejects.toEqual(unavailableError());
  });

  it('тело: GET — никогда; PUT — только объект; POST — только {} (FR8)', async () => {
    // GET с телом -> отказ до транспорта.
    await expect(requestRetentionRuntime({
      bearerToken: 't', host: HOST, op: 'getLogRetention', body: { x: 1 },
      requestFn: async () => { throw new Error('must not be called'); },
    })).rejects.toEqual(unavailableError());

    // POST с непустым телом -> отказ.
    await expect(requestRetentionRuntime({
      bearerToken: 't', host: HOST, op: 'runLogCleanup', body: { x: 1 },
      requestFn: async () => { throw new Error('must not be called'); },
    })).rejects.toEqual(unavailableError());

    // GET без тела -> проходит (раньше баг: GET всегда отклонялся).
    await expect(requestRetentionRuntime({
      bearerToken: 't', host: HOST, op: 'getLogRetention',
      requestFn: async () => ({ status: 200, body: { log_retention_days: 30 } }),
    })).resolves.toEqual({ status: 200, body: { log_retention_days: 30 } });

    // PUT без тела -> отказ.
    await expect(requestRetentionRuntime({
      bearerToken: 't', host: HOST, op: 'updateLogRetention',
      requestFn: async () => { throw new Error('must not be called'); },
    })).rejects.toEqual(unavailableError());
  });

  it('requestFn-seam: путь/метод/оп фиксированы; PUT прокидывает тело', async () => {
    const calls = [];
    const policy = { log_retention_days: 7, log_retention_max_bytes: 10485760, last_cleanup: null };
    const result = await requestRetentionRuntime({
      bearerToken: 't',
      host: HOST,
      op: 'updateLogRetention',
      body: { log_retention_days: 7 },
      requestFn: async (call) => {
        calls.push(call);
        return { status: 200, body: policy };
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'PUT',
      path: '/api/settings/retention',
      op: 'updateLogRetention',
      body: { log_retention_days: 7 },
    });
    expect(calls[0].bearerToken).toBe('t');
    expect(result).toEqual({ status: 200, body: policy });

    // POST run: пустое тело уходит как есть.
    await requestRetentionRuntime({
      bearerToken: 't', host: HOST, op: 'runLogCleanup', body: {},
      requestFn: async (call) => {
        expect(call).toMatchObject({ method: 'POST', path: '/api/settings/retention/run', op: 'runLogCleanup' });
        return { status: 200, body: { removed: 1, freed_bytes: 2, skipped_active: 0 } };
      },
    });
  });

  it('requestFn-seam: сбой транспорта -> UNAVAILABLE; не-2xx -> UPSTREAM со статусом', async () => {
    await expect(requestRetentionRuntime({
      bearerToken: 't', host: HOST, op: 'getLogRetention',
      requestFn: async () => { throw new Error('boom'); },
    })).rejects.toEqual(unavailableError());

    // 409 CLEANUP_IN_PROGRESS дойдёт до CP со статусом и телом (контракт §6).
    await expect(requestRetentionRuntime({
      bearerToken: 't', host: HOST, op: 'runLogCleanup', body: {},
      requestFn: async () => ({ status: 409, body: { error: 'CLEANUP_IN_PROGRESS' } }),
    })).rejects.toEqual(expect.objectContaining({
      code: 'RUNTIME_UPSTREAM',
      upstreamStatus: 409,
      upstreamBody: { error: 'CLEANUP_IN_PROGRESS' },
    }));

    // Мусор вместо JSON-объекта не ретранслируется наружу.
    await expect(requestRetentionRuntime({
      bearerToken: 't', host: HOST, op: 'getLogRetention',
      requestFn: async () => ({ status: 200, body: 'not-an-object' }),
    })).rejects.toEqual(unavailableError());
    await expect(requestRetentionRuntime({
      bearerToken: 't', host: HOST, op: 'getLogRetention',
      requestFn: async () => ({ status: 200, body: [1, 2] }),
    })).rejects.toEqual(unavailableError());
  });

  it('requestFn-seam: ответ больше 16 КиБ отклоняется (oversized)', async () => {
    const huge = { note: 'x'.repeat(20000) };
    await expect(requestRetentionRuntime({
      bearerToken: 't', host: HOST, op: 'getLogRetention',
      requestFn: async () => ({ status: 200, body: huge }),
    })).rejects.toEqual(unavailableError());
  });
});
