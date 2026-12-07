import { describe, it, expect } from 'vitest';

// WMM-20261207-03: allowlist-гейт для check/import на internal-адаптере
// /api/internal/proxy-ops. Паттерн — tests/unit/control-plane-distribute-
// gateway.test.js: литеральные формы путей, строгие методы, per-op таймауты
// и отдельный body-limit импорта; никакого сетевого I/O (requestFn-seam).
const {
  RUNTIME_PROFILE_OPS,
  isAllowedRuntimePath,
  isAllowedRuntimeMethod,
  requestRuntime,
  proxyTimeoutForOp,
  RUNTIME_PROXY_CHECK_TIMEOUT_MS,
  RUNTIME_PROXY_IMPORT_TIMEOUT_MS,
  RUNTIME_PROXY_IMPORT_MAX_BODY_BYTES,
  RUNTIME_PROFILE_TIMEOUT_MS,
} = require('../../src/control-plane/runtime-gateway.js');

function unavailableError() {
  return expect.objectContaining({ code: 'RUNTIME_UNAVAILABLE' });
}

describe('proxy-ops gateway allowlist (WMM-20261207-03)', () => {
  it('две литеральные операции в общем профильном мапе', () => {
    expect(RUNTIME_PROFILE_OPS.checkProxy).toEqual({ method: 'POST', path: '/api/internal/proxy-ops/:proxyId/check' });
    expect(RUNTIME_PROFILE_OPS.importProxies).toEqual({ method: 'POST', path: '/api/internal/proxy-ops/import' });
  });

  it('isAllowedRuntimePath: только канонический check и литеральный import', () => {
    const good = [
      '/api/internal/proxy-ops/import',
      '/api/internal/proxy-ops/1/check',
      '/api/internal/proxy-ops/2147483647/check',
    ];
    for (const p of good) expect(isAllowedRuntimePath(p), p).toBe(true);

    const bad = [
      '/api/internal/proxy-ops',
      '/api/internal/proxy-ops/',
      '/api/internal/proxy-ops/0/check',
      '/api/internal/proxy-ops/-1/check',
      '/api/internal/proxy-ops/1.5/check',
      '/api/internal/proxy-ops/01/check',
      '/api/internal/proxy-ops/99999999999999999999/check',
      '/api/internal/proxy-ops/1/check/extra',
      '/api/internal/proxy-ops/1',
      '/api/internal/proxy-ops/import/extra',
      '/api/internal/proxy-ops/1/import',
      '/api/proxies/1/check',
      '/api/proxies/import',
      '/api/internal/proxy-ops/../../profiles',
      '//api/internal/proxy-ops/import',
      '/api/internal/proxy-ops/1/check?x=1',
    ];
    for (const p of bad) expect(isAllowedRuntimePath(p), p).toBe(false);
  });

  it('isAllowedRuntimeMethod: обе операции только POST', () => {
    expect(isAllowedRuntimeMethod('POST', '/api/internal/proxy-ops/import')).toBe(true);
    expect(isAllowedRuntimeMethod('POST', '/api/internal/proxy-ops/1/check')).toBe(true);
    for (const m of ['GET', 'PUT', 'DELETE', 'PATCH']) {
      expect(isAllowedRuntimeMethod(m, '/api/internal/proxy-ops/import'), m).toBe(false);
      expect(isAllowedRuntimeMethod(m, '/api/internal/proxy-ops/1/check'), m).toBe(false);
    }
  });

  it('per-op таймауты: check 45с, import 15с, остальное прежние 5с', () => {
    expect(proxyTimeoutForOp('checkProxy')).toBe(45000);
    expect(RUNTIME_PROXY_CHECK_TIMEOUT_MS).toBe(45000);
    expect(proxyTimeoutForOp('importProxies')).toBe(15000);
    expect(RUNTIME_PROXY_IMPORT_TIMEOUT_MS).toBe(15000);
    expect(proxyTimeoutForOp('listProxies')).toBe(RUNTIME_PROFILE_TIMEOUT_MS);
    expect(proxyTimeoutForOp('createProfile')).toBe(RUNTIME_PROFILE_TIMEOUT_MS);
    // Бюджет check: rotate 10 + sleep 3 + check fallback 20 + timezone 5 + запас.
    expect(RUNTIME_PROXY_CHECK_TIMEOUT_MS).toBeGreaterThanOrEqual(43000);
  });

  it('body-limit импорта отдельный от CRUD 64 КиБ', () => {
    expect(RUNTIME_PROXY_IMPORT_MAX_BODY_BYTES).toBe(128 * 1024);
    expect(RUNTIME_PROXY_IMPORT_MAX_BODY_BYTES).toBeGreaterThan(100000);
  });

  it('requestRuntime: unknown op / bad proxyId / forbidden target -> UNAVAILABLE', async () => {
    await expect(requestRuntime({ host: 'runtime-0123456789ab' })).rejects.toEqual(unavailableError());
    await expect(requestRuntime({ bearerToken: 't', host: 'runtime-0123456789ab', op: 'checkEverything' })).rejects.toEqual(unavailableError());
    await expect(requestRuntime({ bearerToken: 't', host: 'runtime-0123456789ab', op: 'checkProxy', proxyId: 'x' })).rejects.toEqual(unavailableError());
    await expect(requestRuntime({ bearerToken: 't', host: 'runtime-0123456789ab', op: 'checkProxy', proxyId: '0' })).rejects.toEqual(unavailableError());
    // import не принимает proxyId (путь литеральный).
    await expect(requestRuntime({ bearerToken: 't', host: 'runtime-0123456789ab', op: 'importProxies', proxyId: '1' })).rejects.toEqual(unavailableError());
    // Спец-операции распределения/браузера через профильный мап недоступны.
    await expect(requestRuntime({ bearerToken: 't', host: 'runtime-0123456789ab', op: 'distributePreviewStart' })).rejects.toEqual(unavailableError());
    await expect(requestRuntime({ bearerToken: 't', host: 'runtime-0123456789ab', op: 'browserStart' })).rejects.toEqual(unavailableError());
  });

  it('requestRuntime: import-тело больше 128 КиБ отклоняется до транспорта', async () => {
    let called = false;
    const requestFn = async () => { called = true; return { status: 201, body: { count: 0, duplicate_count: 0 } }; };
    await expect(requestRuntime({
      bearerToken: 't',
      host: 'runtime-0123456789ab',
      op: 'importProxies',
      body: { text: 'a'.repeat(200000) },
      requestFn,
    })).rejects.toEqual(unavailableError());
    expect(called).toBe(false);
  });

  it('requestFn-seam: check подставляет канонический id в путь, import — литеральный', async () => {
    const calls = [];
    const requestFn = async (call) => {
      calls.push(call);
      return { status: 200, body: { ok: true, ip: '1.2.3.4', timezone: null, error: null } };
    };
    await requestRuntime({ bearerToken: 't', host: 'runtime-0123456789ab', op: 'checkProxy', proxyId: '42', requestFn });
    expect(calls[0].path).toBe('/api/internal/proxy-ops/42/check');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].body).toBeUndefined();

    await requestRuntime({ bearerToken: 't', host: 'runtime-0123456789ab', op: 'importProxies', body: { text: 'h.example.com:8080' }, requestFn });
    expect(calls[1].path).toBe('/api/internal/proxy-ops/import');
    expect(calls[1].method).toBe('POST');
    expect(calls[1].body).toEqual({ text: 'h.example.com:8080' });
  });
});
