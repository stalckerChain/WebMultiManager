import { describe, it, expect } from 'vitest';

// WMM-20261212-01: allowlist-гейт для runs-history list на automation
// gateway. Паттерн — tests/unit/control-plane-proxy-ops-gateway.test.js:
// литеральная форма op-пути, строгие методы и requestFn-seam для
// подстановки limit/offset; никакого сетевого I/O.
const {
  RUNTIME_AUTOMATION_OPS,
  isAllowedRuntimePath,
  isAllowedRuntimeMethod,
  requestRuntime,
  requestAutomationRuntime,
} = require('../../src/control-plane/runtime-gateway.js');

function unavailableError() {
  return expect.objectContaining({ code: 'RUNTIME_UNAVAILABLE' });
}

const HOST = 'runtime-0123456789ab';

describe('runs-history gateway allowlist (WMM-20261212-01)', () => {
  it('listRuns — литеральный op-путь с path-encoded пагинацией', () => {
    expect(RUNTIME_AUTOMATION_OPS.listRuns).toEqual({
      method: 'GET',
      path: '/api/automation-runtime/runs/list/:limit/:offset',
    });
    // Инвариант «gateway без query»: в op-пути нет ни ? ни &.
    expect(RUNTIME_AUTOMATION_OPS.listRuns.path).not.toMatch(/[?&]/);
  });

  it('isAllowedRuntimePath: только цифровые сегменты list-пути', () => {
    const good = [
      '/api/automation-runtime/runs/list/1/0',
      '/api/automation-runtime/runs/list/20/0',
      '/api/automation-runtime/runs/list/100/999999',
      '/api/automation-runtime/runs/list/1/1',
    ];
    for (const p of good) {
      expect(isAllowedRuntimePath(p), p).toBe(true);
    }
    const bad = [
      '/api/automation-runtime/runs/list',
      '/api/automation-runtime/runs/list/20',
      '/api/automation-runtime/runs/list/20/0/extra',
      '/api/automation-runtime/runs/list/abc/0',
      '/api/automation-runtime/runs/list/20/-1',
      '/api/automation-runtime/runs/list/20/10000000', // 7 цифр — вне \d{1,6}
      '/api/automation-runtime/runs/list/20/0?limit=5',
      '/api/automation-runtime/runs/list/../../etc',
      '/api/automation-runtime/other/list/20/0',
    ];
    for (const p of bad) {
      expect(isAllowedRuntimePath(p), p).toBe(false);
    }
  });

  it('isAllowedRuntimeMethod: только GET для list-пути', () => {
    const p = '/api/automation-runtime/runs/list/20/0';
    expect(isAllowedRuntimeMethod('GET', p)).toBe(true);
    expect(isAllowedRuntimeMethod('POST', p)).toBe(false);
    expect(isAllowedRuntimeMethod('DELETE', p)).toBe(false);
    expect(isAllowedRuntimeMethod('PATCH', p)).toBe(false);
  });

  it('requestRuntime: подставляет валидные limit/offset в путь', async () => {
    const calls = [];
    const requestFn = async (call) => {
      calls.push(call);
      return { status: 200, body: { runs: [], total: 0 } };
    };
    const res = await requestRuntime({
      bearerToken: 't', host: HOST, op: 'listRuns', limit: 20, offset: 40, requestFn,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].path).toBe('/api/automation-runtime/runs/list/20/40');
    expect(calls[0].body).toBeUndefined();
    expect(res).toEqual({ status: 200, body: { runs: [], total: 0 } });
  });

  it('requestRuntime: limit/offset вне границ, не-integer и строковые -> UNAVAILABLE, requestFn не вызван', async () => {
    const badLimits = [0, 101, -1, 1.5, '20', null, undefined, NaN, Infinity];
    for (const limit of badLimits) {
      let called = false;
      const requestFn = async () => { called = true; return { status: 200, body: {} }; };
      await expect(
        requestRuntime({ bearerToken: 't', host: HOST, op: 'listRuns', limit, offset: 0, requestFn }),
        `limit=${String(limit)}`,
      ).rejects.toEqual(unavailableError());
      expect(called, `limit=${String(limit)}`).toBe(false);
    }

    const badOffsets = [-1, 1000000, 1.5, '0', null, NaN, Infinity];
    for (const offset of badOffsets) {
      let called = false;
      const requestFn = async () => { called = true; return { status: 200, body: {} }; };
      await expect(
        requestRuntime({ bearerToken: 't', host: HOST, op: 'listRuns', limit: 20, offset, requestFn }),
        `offset=${String(offset)}`,
      ).rejects.toEqual(unavailableError());
      expect(called, `offset=${String(offset)}`).toBe(false);
    }
  });

  it('requestRuntime: pagination для op без :limit и лишние runId -> UNAVAILABLE', async () => {
    let called = false;
    const requestFn = async () => { called = true; return { status: 200, body: {} }; };
    // getRun не имеет :limit — limit/offset тут мусор, а не «просто игнор».
    await expect(requestRuntime({
      bearerToken: 't', host: HOST, op: 'getRun',
      runId: '22222222-2222-4222-8222-222222222222', limit: 20, offset: 0, requestFn,
    })).rejects.toEqual(unavailableError());
    // listRuns не имеет :runId — runId тут мусор.
    await expect(requestRuntime({
      bearerToken: 't', host: HOST, op: 'listRuns',
      limit: 20, offset: 0, runId: '22222222-2222-4222-8222-222222222222', requestFn,
    })).rejects.toEqual(unavailableError());
    expect(called).toBe(false);
  });

  it('requestAutomationRuntime: прокидывает pagination в requestRuntime', async () => {
    const calls = [];
    const requestFn = async (call) => {
      calls.push(call);
      return { status: 200, body: { runs: [], total: 7 } };
    };
    const res = await requestAutomationRuntime({
      bearerToken: 't', host: HOST, op: 'listRuns', limit: 1, offset: 999999, requestFn,
    });
    expect(calls[0].path).toBe('/api/automation-runtime/runs/list/1/999999');
    expect(res.body.total).toBe(7);
  });
});
