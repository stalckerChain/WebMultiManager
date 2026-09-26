import { describe, it, expect } from 'vitest';
import crypto from 'crypto';
import {
  PROXY_ENC_VERSION,
  parseDataEncryptionKey,
  encryptProxyField,
  decryptProxyField,
} from '../../src/db/proxy-crypto.js';

const HEX_KEY = crypto.randomBytes(32).toString('hex');
const B64_KEY = crypto.randomBytes(32).toString('base64');

describe('proxy-crypto key parsing', () => {
  it('accepts hex with at least 32 bytes', () => {
    expect(parseDataEncryptionKey(HEX_KEY).length).toBe(32);
    expect(parseDataEncryptionKey(crypto.randomBytes(64).toString('hex')).length).toBe(32);
  });

  it('accepts base64 with at least 32 bytes', () => {
    expect(parseDataEncryptionKey(B64_KEY).length).toBe(32);
  });

  it('fails closed on missing/malformed/short keys', () => {
    for (const bad of [undefined, null, '', '   ', 'short', 'zzzz!!', crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('base64')]) {
      expect(() => parseDataEncryptionKey(bad)).toThrowError(expect.objectContaining({ code: 'INVALID_DATA_ENCRYPTION_KEY' }));
    }
  });

  it('never derives from the runtime auth key variable', () => {
    const savedData = process.env.WEBMM_DATA_ENCRYPTION_KEY;
    const savedRuntime = process.env.WEBMM_RUNTIME_AUTH_KEY;
    try {
      delete process.env.WEBMM_DATA_ENCRYPTION_KEY;
      process.env.WEBMM_RUNTIME_AUTH_KEY = crypto.randomBytes(32).toString('hex');
      // A valid runtime auth key alone must not unlock proxy crypto.
      expect(() => encryptProxyField('secret')).toThrowError(
        expect.objectContaining({ code: 'INVALID_DATA_ENCRYPTION_KEY' }),
      );
    } finally {
      if (savedData === undefined) delete process.env.WEBMM_DATA_ENCRYPTION_KEY;
      else process.env.WEBMM_DATA_ENCRYPTION_KEY = savedData;
      if (savedRuntime === undefined) delete process.env.WEBMM_RUNTIME_AUTH_KEY;
      else process.env.WEBMM_RUNTIME_AUTH_KEY = savedRuntime;
    }
  });
});

describe('proxy-crypto round-trip', () => {
  it('encrypts and decrypts', () => {
    const enc = encryptProxyField('s3cr3t-p@ss', HEX_KEY);
    expect(typeof enc).toBe('string');
    expect(enc).not.toContain('s3cr3t');
    expect(decryptProxyField(enc, HEX_KEY)).toBe('s3cr3t-p@ss');
  });

  it('uses a fresh nonce per encryption', () => {
    const a = encryptProxyField('same', HEX_KEY);
    const b = encryptProxyField('same', HEX_KEY);
    expect(a).not.toBe(b);
    expect(decryptProxyField(a, HEX_KEY)).toBe('same');
    expect(decryptProxyField(b, HEX_KEY)).toBe('same');
  });

  it('rejects tampered envelopes', () => {
    const enc = encryptProxyField('same', HEX_KEY);
    const raw = Buffer.from(enc, 'base64');
    raw[raw.length - 1] ^= 0x01;
    expect(() => decryptProxyField(raw.toString('base64'), HEX_KEY)).toThrowError(
      expect.objectContaining({ code: 'PROXY_CRYPTO_ERROR' }),
    );
  });

  it('rejects wrong key', () => {
    const enc = encryptProxyField('same', HEX_KEY);
    const other = crypto.randomBytes(32).toString('hex');
    expect(() => decryptProxyField(enc, other)).toThrowError(
      expect.objectContaining({ code: 'PROXY_CRYPTO_ERROR' }),
    );
  });

  it('exposes envelope version 1', () => {
    expect(PROXY_ENC_VERSION).toBe(1);
  });
});
