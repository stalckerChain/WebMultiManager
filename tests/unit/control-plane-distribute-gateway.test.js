import { describe, it, expect } from 'vitest';

const {
  RUNTIME_DISTRIBUTE_OPS,
  isAllowedDistributePath,
  isAllowedDistributeMethod,
  requestDistributeRuntime,
  DISTRIBUTE_OP_MAX_BODY_BYTES,
} = require('../../src/control-plane/runtime-gateway.js');

const OK_UUID = '11111111-1111-4111-8111-111111111111';

function unavailableError() {
  return expect.objectContaining({ code: 'RUNTIME_UNAVAILABLE' });
}

describe('distribute gateway allowlist (WMM-20261013-02)', () => {
  it('пять литеральных операций, методы фиксированы', () => {
    expect(RUNTIME_DISTRIBUTE_OPS.distributePreviewStart).toEqual({ method: 'POST', path: '/api/internal/distribute/preview' });
    expect(RUNTIME_DISTRIBUTE_OPS.distributePreviewActive).toEqual({ method: 'GET', path: '/api/internal/distribute/preview/active' });
    expect(RUNTIME_DISTRIBUTE_OPS.distributePreviewStatus).toEqual({ method: 'GET', path: '/api/internal/distribute/preview/:operationId' });
    expect(RUNTIME_DISTRIBUTE_OPS.distributePreviewStop).toEqual({ method: 'POST', path: '/api/internal/distribute/preview/:operationId/stop' });
    expect(RUNTIME_DISTRIBUTE_OPS.distributeApply).toEqual({ method: 'POST', path: '/api/internal/distribute/apply' });
  });

  it('isAllowedDistributePath: только пять форм; traversal/extra сегменты вне', () => {
    const good = [
      '/api/internal/distribute/preview',
      '/api/internal/distribute/preview/active',
      `/api/internal/distribute/preview/${OK_UUID}`,
      `/api/internal/distribute/preview/${OK_UUID}/stop`,
      '/api/internal/distribute/apply',
    ];
    for (const p of good) expect(isAllowedDistributePath(p), p).toBe(true);
    const bad = [
      '/api/internal/distribute',
      '/api/internal/distribute/preview/active/extra',
      `/api/internal/distribute/preview/${OK_UUID}/check`,
      `/api/internal/distribute/preview/${OK_UUID}/stop/extra`,
      '/api/internal/distribute/preview/not-uuid',
      `/api/internal/distribute/preview/${OK_UUID}?x=1`,
      '/api/proxies/distribute',
      '/api/internal/proxies',
      `//api/internal/distribute/preview`,
    ];
    for (const p of bad) expect(isAllowedDistributePath(p), p).toBe(false);
  });

  it('isAllowedDistributeMethod: строгие методы', () => {
    expect(isAllowedDistributeMethod('POST', '/api/internal/distribute/preview')).toBe(true);
    expect(isAllowedDistributeMethod('GET', '/api/internal/distribute/preview')).toBe(false);
    expect(isAllowedDistributeMethod('GET', '/api/internal/distribute/preview/active')).toBe(true);
    expect(isAllowedDistributeMethod('POST', `/api/internal/distribute/preview/${OK_UUID}`)).toBe(false);
    expect(isAllowedDistributeMethod('GET', `/api/internal/distribute/preview/${OK_UUID}`)).toBe(true);
    expect(isAllowedDistributeMethod('POST', `/api/internal/distribute/preview/${OK_UUID}/stop`)).toBe(true);
    expect(isAllowedDistributeMethod('POST', '/api/internal/distribute/apply')).toBe(true);
    expect(isAllowedDistributeMethod('DELETE', '/api/internal/distribute/apply')).toBe(false);
  });

  it('requestDistributeRuntime: missing credential / invalid alias / unknown op / bad UUID -> UNAVAILABLE', async () => {
    await expect(requestDistributeRuntime({ host: 'runtime-0123456789ab' })).rejects.toEqual(unavailableError());
    await expect(requestDistributeRuntime({ bearerToken: 't', host: 'bad host' })).rejects.toEqual(unavailableError());
    await expect(requestDistributeRuntime({ bearerToken: 't', host: 'runtime-0123456789ab', op: 'nope' })).rejects.toEqual(unavailableError());
    await expect(requestDistributeRuntime({ bearerToken: 't', host: 'runtime-0123456789ab', op: 'distributePreviewStatus', operationId: 'x' })).rejects.toEqual(unavailableError());
    await expect(requestDistributeRuntime({ bearerToken: 't', host: 'runtime-0123456789ab', op: 'distributePreviewStart', operationId: 'x' })).rejects.toEqual(unavailableError());
  });

  it('requestFn seam: 202 проходит как 2xx (normalizeUpstreamResult)', async () => {
    const result = await requestDistributeRuntime({
      bearerToken: 't',
      host: 'runtime-0123456789ab',
      op: 'distributePreviewStart',
      body: { mode: 'used' },
      requestFn: async (call) => {
        expect(call.method).toBe('POST');
        expect(call.path).toBe('/api/internal/distribute/preview');
        return { status: 202, body: { operation_id: OK_UUID } };
      },
    });
    expect(result.status).toBe(202);
    expect(result.body.operation_id).toBe(OK_UUID);
  });

  it('requestFn seam: UUID подставляется в путь; stop без тела', async () => {
    const seen = [];
    await requestDistributeRuntime({
      bearerToken: 't',
      host: 'runtime-0123456789ab',
      op: 'distributePreviewStop',
      operationId: OK_UUID.toUpperCase(),
      requestFn: async (call) => {
        seen.push(call);
        return { status: 200, body: {} };
      },
    });
    expect(seen[0].path).toBe(`/api/internal/distribute/preview/${OK_UUID}/stop`);
    expect(seen[0].body).toBeUndefined();
  });

  it('stop/active с телом -> UNAVAILABLE (граница)', async () => {
    await expect(requestDistributeRuntime({
      bearerToken: 't', host: 'runtime-0123456789ab', op: 'distributePreviewActive', body: { x: 1 },
      requestFn: async () => ({ status: 200, body: {} }),
    })).rejects.toEqual(unavailableError());
    await expect(requestDistributeRuntime({
      bearerToken: 't', host: 'runtime-0123456789ab', op: 'distributePreviewStop', operationId: OK_UUID, body: { x: 1 },
      requestFn: async () => ({ status: 200, body: {} }),
    })).rejects.toEqual(unavailableError());
  });

  it('oversize apply body -> UNAVAILABLE', async () => {
    const huge = Array.from({ length: 20000 }, (_, i) => i + 1); // > 10000 ids -> zod CP отсекает, но лимит байт тоже
    await expect(requestDistributeRuntime({
      bearerToken: 't', host: 'runtime-0123456789ab', op: 'distributeApply',
      body: { mode: 'used', working_proxy_ids: huge },
      requestFn: async () => ({ status: 200, body: {} }),
    })).rejects.toEqual(unavailableError());
    expect(DISTRIBUTE_OP_MAX_BODY_BYTES).toBe(64 * 1024);
  });

  it('upstream error через requestFn пробрасывается как RUNTIME_UPSTREAM со статусом', async () => {
    await expect(requestDistributeRuntime({
      bearerToken: 't', host: 'runtime-0123456789ab', op: 'distributePreviewStatus', operationId: OK_UUID,
      requestFn: async () => ({ status: 404, body: { code: 'NOT_FOUND' } }),
    })).rejects.toEqual(expect.objectContaining({ code: 'RUNTIME_UPSTREAM', upstreamStatus: 404 }));
  });
});
