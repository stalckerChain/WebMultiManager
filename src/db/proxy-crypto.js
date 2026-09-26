'use strict';

/**
 * Proxy credential encryption at rest (WMM-20260926-02 §5).
 *
 * - Authenticated encryption with Node built-ins only (AES-256-GCM).
 * - Fresh random 12-byte nonce per field, versioned envelope.
 * - Key comes ONLY from `WEBMM_DATA_ENCRYPTION_KEY` (runtime environment):
 *   strict base64/base64url or hex decoding to at least 32 random bytes.
 *   First 32 bytes are the AES key. Missing/malformed/short fails closed.
 * - Never derived from `WEBMM_RUNTIME_AUTH_KEY`; never logged.
 *
 * Stored envelope per field (base64): nonce(12) | tag(16) | ciphertext.
 * `enc_version` column carries the envelope version (currently 1).
 */

const crypto = require('crypto');

const PROXY_ENC_VERSION = 1;
const PROXY_ENC_KEY_MIN_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

function invalidKey(message) {
  const err = new Error(message || 'Invalid WEBMM_DATA_ENCRYPTION_KEY (required, base64 or hex with at least 32 random bytes)');
  err.code = 'INVALID_DATA_ENCRYPTION_KEY';
  return err;
}

function cryptoFailure(message) {
  const err = new Error(message || 'Proxy credential crypto failure');
  err.code = 'PROXY_CRYPTO_ERROR';
  return err;
}

function isHexString(value) {
  return typeof value === 'string' && value.length > 0 && /^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0;
}

function base64ToBuffer(value) {
  // Accept standard and URL-safe base64, with or without padding.
  const normalized = String(value).trim().replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  if (!/^[A-Za-z0-9+/=]+$/.test(padded)) return null;
  try {
    return Buffer.from(padded, 'base64');
  } catch {
    return null;
  }
}

/**
 * Parse the deployment key into a 32-byte AES key. Throws fail-closed.
 */
function parseDataEncryptionKey(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalidKey();
  }
  const trimmed = value.trim();
  let raw = null;
  if (isHexString(trimmed)) {
    try {
      raw = Buffer.from(trimmed, 'hex');
    } catch {
      raw = null;
    }
  } else {
    raw = base64ToBuffer(trimmed);
  }
  if (!raw || raw.length < PROXY_ENC_KEY_MIN_BYTES) {
    throw invalidKey();
  }
  return raw.slice(0, 32);
}

function getDataEncryptionKeyFromEnv(env = process.env) {
  const raw = env ? env.WEBMM_DATA_ENCRYPTION_KEY : null;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    throw invalidKey('WEBMM_DATA_ENCRYPTION_KEY is required in the runtime environment');
  }
  return parseDataEncryptionKey(String(raw));
}

function resolveKey(keyOrEnv) {
  if (Buffer.isBuffer(keyOrEnv) && keyOrEnv.length >= 32) {
    return keyOrEnv.slice(0, 32);
  }
  if (typeof keyOrEnv === 'string' && keyOrEnv.length > 0) {
    return parseDataEncryptionKey(keyOrEnv);
  }
  return getDataEncryptionKeyFromEnv();
}

function encryptProxyField(plaintext, keyOrEnv) {
  if (typeof plaintext !== 'string' || plaintext.length === 0) {
    throw cryptoFailure('Nothing to encrypt');
  }
  const key = resolveKey(keyOrEnv);
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, tag, ciphertext]).toString('base64');
}

function decryptProxyField(envelope, keyOrEnv) {
  if (typeof envelope !== 'string' || envelope.length === 0) {
    throw cryptoFailure('Nothing to decrypt');
  }
  const key = resolveKey(keyOrEnv);
  let raw;
  try {
    raw = Buffer.from(String(envelope), 'base64');
  } catch {
    throw cryptoFailure('Malformed credential envelope');
  }
  if (raw.length < NONCE_BYTES + TAG_BYTES + 1) {
    throw cryptoFailure('Malformed credential envelope');
  }
  const nonce = raw.slice(0, NONCE_BYTES);
  const tag = raw.slice(NONCE_BYTES, NONCE_BYTES + TAG_BYTES);
  const ciphertext = raw.slice(NONCE_BYTES + TAG_BYTES);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw cryptoFailure('Credential authentication failed');
  }
}

module.exports = {
  PROXY_ENC_VERSION,
  PROXY_ENC_KEY_MIN_BYTES,
  parseDataEncryptionKey,
  getDataEncryptionKeyFromEnv,
  encryptProxyField,
  decryptProxyField,
};
