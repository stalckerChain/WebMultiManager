'use strict';

/**
 * Public proxy serializers (WMM-20260926-02 §4).
 *
 * The only read DTO is { id, type, host, port, has_auth, is_active,
 * created_at, updated_at }. Every upstream response passes through here;
 * usernames, passwords, ciphertext, key versions, rotation URLs, last IPs,
 * filesystem/process/runtime data and raw legacy rows never leave, including
 * malformed upstreams (which serialize to null so the router maps them to
 * RUNTIME_UNAVAILABLE instead of relaying).
 */

function intOrNull(value) {
  return Number.isInteger(value) ? value : null;
}

function textOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function serializeProxyRecord(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (row.id === undefined || row.id === null || !Number.isInteger(row.id) || row.id <= 0) return null;
  if (typeof row.type !== 'string' || typeof row.host !== 'string') return null;
  if (!Number.isInteger(row.port)) return null;
  // has_auth arrives as a boolean from the v1 runtime; legacy-shaped rows
  // carry raw credential fields instead, from which presence is derived.
  // Either way no secret value is ever copied to the DTO.
  const hasAuth = typeof row.has_auth === 'boolean'
    ? row.has_auth
    : !!(row.username || row.password || row.username_enc || row.password_enc);
  return {
    id: row.id,
    type: row.type,
    host: row.host,
    port: row.port,
    has_auth: hasAuth,
    is_active: row.is_active === 0 || row.is_active === false ? false : true,
    created_at: typeof row.created_at === 'string' ? row.created_at : null,
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
  };
}

function serializeProxyList(body) {
  if (!Array.isArray(body)) return null;
  const out = [];
  for (const row of body) {
    const item = serializeProxyRecord(row);
    if (!item) return null;
    out.push(item);
  }
  return out;
}

module.exports = {
  serializeProxyRecord,
  serializeProxyList,
  intOrNull,
  textOrNull,
};
