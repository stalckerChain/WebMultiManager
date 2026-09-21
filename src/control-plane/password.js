'use strict';

/**
 * Control-plane password hashing (WMM-20260921-01).
 *
 * Memory-hard KDF via Node built-in `crypto.scrypt` — no dependency/lock
 * change. Explicit current parameters are versioned in the stored format so
 * future tasks can rotate them without breaking verification.
 *
 * Stored format: `scrypt$v1$N=<n>,r=<r>,p=<p>,k=<keylen>$<saltHex>$<hashHex>`
 * - salt: 16 random bytes per password;
 * - verification: constant-time `crypto.timingSafeEqual`;
 * - plaintext never leaves the caller; this module never logs.
 */

const crypto = require('crypto');

// Current parameters (documented, explicit, versioned as v1).
const SCRYPT_VERSION = 'v1';
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_MAX_MEM = 32 * 1024 * 1024;

function currentParameters() {
  return { version: SCRYPT_VERSION, N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, keylen: SCRYPT_KEYLEN };
}

function hashPassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password must be a non-empty string');
  }
  const salt = crypto.randomBytes(SCRYPT_SALT_BYTES);
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAX_MEM,
  });
  return `scrypt$${SCRYPT_VERSION}$N=${SCRYPT_N},r=${SCRYPT_R},p=${SCRYPT_P},k=${SCRYPT_KEYLEN}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  // Expected: ['scrypt', 'v1', 'N=..,r=..,p=..,k=..', saltHex, hashHex]
  if (parts.length !== 5 || parts[0] !== 'scrypt' || parts[1] !== SCRYPT_VERSION) return false;
  const paramMatch = parts[2].match(/^N=(\d+),r=(\d+),p=(\d+),k=(\d+)$/);
  if (!paramMatch) return false;
  const N = Number(paramMatch[1]);
  const r = Number(paramMatch[2]);
  const p = Number(paramMatch[3]);
  const k = Number(paramMatch[4]);
  if (!Number.isSafeInteger(N) || !Number.isSafeInteger(r) || !Number.isSafeInteger(p) || !Number.isSafeInteger(k)) return false;
  if (N <= 0 || r <= 0 || p <= 0 || k <= 0 || k > 256) return false;
  // Bound work factor so a hostile stored row cannot force unbounded KDF cost.
  if (N > 1 << 20 || r > 32 || p > 8) return false;
  let salt;
  let expected;
  try {
    salt = Buffer.from(parts[3], 'hex');
    expected = Buffer.from(parts[4], 'hex');
  } catch {
    return false;
  }
  if (salt.length !== SCRYPT_SALT_BYTES || expected.length !== k) return false;
  let actual;
  try {
    actual = crypto.scryptSync(password, salt, k, {
      N,
      r,
      p,
      maxmem: SCRYPT_MAX_MEM,
    });
  } catch {
    return false;
  }
  if (actual.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

module.exports = {
  hashPassword,
  verifyPassword,
  currentParameters,
  SCRYPT_N,
  SCRYPT_R,
  SCRYPT_P,
  SCRYPT_KEYLEN,
};
