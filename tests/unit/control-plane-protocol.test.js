import { describe, it, expect } from 'vitest';
import { validateRequest, buildRequest, PROTOCOL_VERSION } from '../../src/provisioner/protocol.js';
import { checkOrigin } from '../../src/control-plane/web-auth.js';

describe('provisioner protocol allowlist', () => {
  it('accepts the five methods with exact shapes', () => {
    for (const method of ['ensureRuntime', 'getRuntimeStatus', 'stopRuntime', 'removeRuntime']) {
      const v = validateRequest(buildRequest(method, { userId: 'a'.repeat(32) }, 'corr-1'));
      expect(v.ok).toBe(true);
    }
    expect(validateRequest(buildRequest('reconcileRuntimes', {}, 'corr-2')).ok).toBe(true);
  });

  it('fails closed on unknown methods, fields and Docker parameters', () => {
    expect(validateRequest({ v: 1, method: 'createContainer', params: {}, id: null }).ok).toBe(false);
    expect(validateRequest({ v: 1, method: 'ensureRuntime', params: { userId: 'a'.repeat(32), image: 'evil' }, id: null }).ok).toBe(false);
    expect(validateRequest({ v: 1, method: 'ensureRuntime', params: { userId: 'a'.repeat(32), env: ['X=1'] }, id: null }).ok).toBe(false);
    expect(validateRequest({ v: 1, method: 'ensureRuntime', params: { userId: 'a'.repeat(32) }, id: null, extra: 1 }).ok).toBe(false);
    expect(validateRequest({ v: 2, method: 'ensureRuntime', params: { userId: 'a'.repeat(32) }, id: null }).ok).toBe(false);
    expect(validateRequest('not-json-shaped').ok).toBe(false);
    expect(PROTOCOL_VERSION).toBe(1);
  });

  it('rejects reconcile with params', () => {
    expect(validateRequest({ v: 1, method: 'reconcileRuntimes', params: { userId: 'a'.repeat(32) }, id: null }).ok).toBe(false);
  });
});

describe('CSRF Origin validation', () => {
  const req = (headers) => ({ get: (name) => headers[name.toLowerCase()] || undefined });

  it('allows missing Origin/Referer (CSRF token still enforced separately)', () => {
    expect(checkOrigin(req({ host: '127.0.0.1:3101' }))).toBe(true);
  });

  it('allows matching origin', () => {
    expect(checkOrigin(req({ host: '127.0.0.1:3101', origin: 'http://127.0.0.1:3101' }))).toBe(true);
  });

  it('rejects foreign origin and unparseable values', () => {
    expect(checkOrigin(req({ host: '127.0.0.1:3101', origin: 'https://evil.example' }))).toBe(false);
    expect(checkOrigin(req({ host: '127.0.0.1:3101', origin: '::not-a-url::' }))).toBe(false);
    expect(checkOrigin(req({ host: '127.0.0.1:3101', referer: 'https://evil.example/x' }))).toBe(false);
  });
});
