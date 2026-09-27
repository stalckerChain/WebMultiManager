'use strict';

/**
 * Strict in-memory cookie import parsing (WMM-20260928-02 §5-6.1).
 *
 * - No filesystem access: the caller passes the already-bounded request
 *   string. Untrusted content is never written to tmp/data/log/audit.
 * - Accepted formats: `json` (array or `{ cookies: [...] }`) and `netscape`
 *   (tab-separated cookie file). Anything else is INVALID_COOKIE_INPUT.
 * - Returns normalized records shaped for `createCookieQueries(db).import`:
 *   `{ name, value, domain, path, expires, httpOnly, secure, sameSite }`.
 * - Field validation happens before any write, so the caller can replace the
 *   pending queue transactionally only on success. Error messages never echo
 *   cookie values, domains/names, source content or parser internals.
 */

const MAX_COOKIE_IMPORT_BYTES = 500 * 1024;
const MAX_COOKIE_COUNT = 5000;
const MAX_NAME_LENGTH = 200;
const MAX_VALUE_LENGTH = 4096;
const MAX_DOMAIN_LENGTH = 253;
const MAX_PATH_LENGTH = 200;

const SAME_SITE_VALUES = new Set(['Lax', 'Strict', 'None', 'NoRestriction']);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/;

function invalidCookieInput() {
  const err = new Error('Invalid cookie input');
  err.code = 'INVALID_COOKIE_INPUT';
  return err;
}

function checkByteBound(content) {
  if (typeof content !== 'string' || content.length === 0) throw invalidCookieInput();
  if (Buffer.byteLength(content, 'utf8') > MAX_COOKIE_IMPORT_BYTES) throw invalidCookieInput();
}

function normalizeDomain(value) {
  if (typeof value !== 'string') throw invalidCookieInput();
  const domain = value.trim();
  if (domain.length === 0 || domain.length > MAX_DOMAIN_LENGTH) throw invalidCookieInput();
  if (/\s/.test(domain) || CONTROL_CHARS_RE.test(domain)) throw invalidCookieInput();
  if (domain.includes('://') || domain.includes('/') || domain.includes('?') || domain.includes('#')) {
    throw invalidCookieInput();
  }
  return domain;
}

function normalizeName(value) {
  if (typeof value !== 'string') throw invalidCookieInput();
  const name = value.trim();
  if (name.length === 0 || name.length > MAX_NAME_LENGTH) throw invalidCookieInput();
  // eslint-disable-next-line no-control-regex
  if (/[\s\x00-\x1F\x7F]/.test(name)) throw invalidCookieInput();
  return name;
}

function normalizeValue(value) {
  if (typeof value !== 'string') throw invalidCookieInput();
  if (value.length > MAX_VALUE_LENGTH) throw invalidCookieInput();
  if (CONTROL_CHARS_RE.test(value)) throw invalidCookieInput();
  return value;
}

function normalizePath(value) {
  if (value === undefined || value === null || value === '') return '/';
  if (typeof value !== 'string') throw invalidCookieInput();
  if (value.length > MAX_PATH_LENGTH) throw invalidCookieInput();
  if (CONTROL_CHARS_RE.test(value) || /\s/.test(value)) throw invalidCookieInput();
  if (!value.startsWith('/')) throw invalidCookieInput();
  return value;
}

function normalizeExpires(value) {
  if (value === undefined || value === null || value === -1 || value === 0 || value === '') return -1;
  if (typeof value === 'boolean') throw invalidCookieInput();
  const num = Number(value);
  if (!Number.isFinite(num)) throw invalidCookieInput();
  return Math.trunc(num);
}

function normalizeBoolean(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return value;
  // DB-shaped exports carry 0/1 integers; accept them as booleans.
  if (value === 0 || value === 1) return value === 1;
  throw invalidCookieInput();
}

function normalizeSameSite(value) {
  if (value === undefined || value === null || value === '') return 'Lax';
  if (typeof value !== 'string' || !SAME_SITE_VALUES.has(value)) throw invalidCookieInput();
  return value;
}

function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidCookieInput();
  const expires = raw.expires !== undefined ? raw.expires
    : raw.expirationDate !== undefined ? raw.expirationDate
      : -1;
  const httpOnly = raw.httpOnly !== undefined ? raw.httpOnly : raw.http_only;
  const sameSite = raw.sameSite !== undefined ? raw.sameSite : raw.same_site;
  return {
    name: normalizeName(raw.name),
    value: normalizeValue(raw.value),
    domain: normalizeDomain(raw.domain),
    path: normalizePath(raw.path),
    expires: normalizeExpires(expires),
    httpOnly: normalizeBoolean(httpOnly),
    secure: normalizeBoolean(raw.secure),
    sameSite: normalizeSameSite(sameSite),
  };
}

function checkCount(records) {
  if (records.length > MAX_COOKIE_COUNT) throw invalidCookieInput();
}

function parseJsonString(content) {
  let data;
  try {
    data = JSON.parse(content);
  } catch {
    throw invalidCookieInput();
  }
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.cookies) ? data.cookies : null);
  if (!list) throw invalidCookieInput();
  const records = list.map(normalizeRecord);
  checkCount(records);
  return records;
}

function parseNetscapeString(content) {
  const lines = String(content).split('\n');
  const records = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = line.split('\t');
    if (parts.length < 7) throw invalidCookieInput();
    const expiresRaw = (parts[4] || '').trim();
    let expires = -1;
    if (expiresRaw !== '' && expiresRaw !== '-1' && expiresRaw !== '0') {
      if (!/^-?\d+$/.test(expiresRaw)) throw invalidCookieInput();
      expires = Number(expiresRaw);
    }
    records.push(normalizeRecord({
      domain: (parts[0] || '').trim(),
      httpOnly: (parts[1] || '').trim() === 'TRUE',
      path: (parts[2] || '').trim() || '/',
      secure: (parts[3] || '').trim() === 'TRUE',
      expires,
      name: (parts[5] || '').trim(),
      value: (parts[6] || '').replace(/\r?$/, ''),
    }));
  }
  checkCount(records);
  return records;
}

/**
 * Parse an in-memory cookie import body. Throws INVALID_COOKIE_INPUT on any
 * malformed, unknown, over-limit or invalid-field input. Never touches the
 * filesystem and never echoes untrusted content in the error.
 */
function parseCookieImportString(format, content) {
  if (format !== 'json' && format !== 'netscape') throw invalidCookieInput();
  checkByteBound(content);
  if (format === 'json') return parseJsonString(content);
  return parseNetscapeString(content);
}

/**
 * Serialize normalized/DB-shaped cookies to Netscape text for the
 * `export/netscape` literal path. Accepts camelCase (normalized) or
 * snake_case (DB/CDP-api) field shapes.
 */
function serializeCookiesToNetscape(cookies) {
  return (cookies || []).map((c) => {
    const httpOnly = c.httpOnly !== undefined ? c.httpOnly : c.http_only;
    const secure = c.secure;
    const expires = c.expires === undefined || c.expires === null ? 0 : c.expires;
    return [
      c.domain,
      httpOnly ? 'TRUE' : 'FALSE',
      c.path || '/',
      secure ? 'TRUE' : 'FALSE',
      expires,
      c.name,
      c.value,
    ].join('\t');
  }).join('\n');
}

module.exports = {
  MAX_COOKIE_IMPORT_BYTES,
  MAX_COOKIE_COUNT,
  parseCookieImportString,
  serializeCookiesToNetscape,
  invalidCookieInput,
};
