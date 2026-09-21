import { describe, it, expect } from 'vitest';
import { hashPassword, verifyPassword, currentParameters } from '../../src/control-plane/password.js';

describe('control-plane password hashing (scrypt)', () => {
  it('exposes explicit current parameters', () => {
    expect(currentParameters()).toEqual({ version: 'v1', N: 16384, r: 8, p: 1, keylen: 64 });
  });

  it('hashes and verifies with constant-time comparison', () => {
    const stored = hashPassword('correct-horse-12');
    expect(stored.startsWith('scrypt$v1$N=16384,r=8,p=1,k=64$')).toBe(true);
    expect(verifyPassword('correct-horse-12', stored)).toBe(true);
    expect(verifyPassword('wrong-password-__', stored)).toBe(false);
  });

  it('uses a random per-password salt', () => {
    const a = hashPassword('same-password-01');
    const b = hashPassword('same-password-01');
    expect(a).not.toBe(b);
    expect(verifyPassword('same-password-01', a)).toBe(true);
    expect(verifyPassword('same-password-01', b)).toBe(true);
  });

  it('rejects malformed stored rows without throwing', () => {
    expect(verifyPassword('x', 'not-a-hash')).toBe(false);
    expect(verifyPassword('x', 'scrypt$v1$N=1,r=1,p=1,k=64$zzzz$zzzz')).toBe(false);
    expect(verifyPassword('x', null)).toBe(false);
    expect(verifyPassword(null, hashPassword('valid-password-1'))).toBe(false);
  });

  it('bounds hostile KDF parameters', () => {
    const evil = 'scrypt$v1$N=104857600,r=8,p=1,k=64$' + 'aa'.repeat(16) + '$' + 'bb'.repeat(64);
    expect(verifyPassword('x', evil)).toBe(false);
  });

  it('never embeds plaintext in the stored value', () => {
    const stored = hashPassword('my-plaintext-pw');
    expect(stored).not.toContain('my-plaintext-pw');
  });
});
