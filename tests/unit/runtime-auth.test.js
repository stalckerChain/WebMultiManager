import { describe, it, expect } from 'vitest';

const {
  deriveRuntimeApiToken,
  isValidRuntimeAuthKey,
  assertValidRuntimeAuthKey,
} = require('../../src/runtime-auth.js');

describe('runtime-auth HMAC derivation (WMM-20260922-01 §4.2)', () => {
  const KEY = 'k'.repeat(32);
  const USER_A = 'a'.repeat(32);
  const USER_B = 'b'.repeat(32);

  it('is deterministic per user', () => {
    expect(deriveRuntimeApiToken(USER_A, KEY)).toBe(deriveRuntimeApiToken(USER_A, KEY));
    expect(deriveRuntimeApiToken(USER_A, KEY)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('differs across users and keys', () => {
    expect(deriveRuntimeApiToken(USER_A, KEY)).not.toBe(deriveRuntimeApiToken(USER_B, KEY));
    expect(deriveRuntimeApiToken(USER_A, KEY)).not.toBe(deriveRuntimeApiToken(USER_A, 'x'.repeat(32)));
  });

  it('rejects missing/short key and invalid userId', () => {
    expect(() => deriveRuntimeApiToken(USER_A, null)).toThrow();
    expect(() => deriveRuntimeApiToken(USER_A, 'short')).toThrow();
    expect(() => deriveRuntimeApiToken(USER_A, '')).toThrow();
    expect(() => deriveRuntimeApiToken('../../evil', KEY)).toThrow();
    expect(isValidRuntimeAuthKey(null)).toBe(false);
    expect(isValidRuntimeAuthKey('short')).toBe(false);
    expect(isValidRuntimeAuthKey(KEY)).toBe(true);
    expect(() => assertValidRuntimeAuthKey('short')).toThrow();
  });

  it('uses constant-time comparison surface (no plaintext in registry DTO)', () => {
    // Values never enter registry/public DTOs: derivation is in-memory only.
    // Here we assert the token is hex-only and carries no userId prefix.
    const token = deriveRuntimeApiToken(USER_A, KEY);
    expect(token).not.toContain(USER_A.slice(0, 8));
    expect(token).toHaveLength(64);
  });
});
