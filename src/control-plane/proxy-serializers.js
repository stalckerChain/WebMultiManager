'use strict';

/**
 * Owner proxy serializers (WMM-20260926-02 rev3 §3.1).
 *
 * The owner read DTO is { id, type, host, port, username, password,
 * has_auth, is_active, created_at, updated_at }. It is served only to the
 * authenticated owner session routed to their own runtime. Usernames and
 * passwords never enter logs, audit, errors, URLs, events or evidence;
 * rotation URLs, last IPs, filesystem/process/runtime data and raw legacy
 * rows never leave either. Malformed upstreams serialize to null so the
 * router maps them to RUNTIME_UNAVAILABLE instead of relaying.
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
  const hasAuth = typeof row.has_auth === 'boolean'
    ? row.has_auth
    : !!(row.username || row.password);
  return {
    id: row.id,
    type: row.type,
    host: row.host,
    port: row.port,
    // Owner-only credential values. The router serves this DTO exclusively
    // to the authenticated owner session; serializers for logs, audit,
    // errors and events must never reuse these fields.
    username: typeof row.username === 'string' ? row.username : null,
    password: typeof row.password === 'string' ? row.password : null,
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
