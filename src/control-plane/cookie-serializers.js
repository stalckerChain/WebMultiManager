'use strict';

/**
 * Owner cookie serializers (WMM-20260928-02 §5).
 *
 * The owner DTO is `{ name, value, domain, path, expires, http_only, secure,
 * same_site }` — cookie data intentionally reaches the authenticated owner
 * session routed to their own runtime. Serializers accept only well-shaped
 * upstream records and return null on anything malformed so the router maps
 * it to RUNTIME_UNAVAILABLE instead of relaying. Cookie values, domains and
 * names never enter logs, audit, errors, URLs, events or evidence; only the
 * import count is logged.
 */

const SAME_SITE_VALUES = new Set(['Lax', 'Strict', 'None', 'NoRestriction']);

function serializeCookieRecord(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (typeof row.name !== 'string' || row.name.length === 0) return null;
  if (typeof row.value !== 'string') return null;
  if (typeof row.domain !== 'string' || row.domain.length === 0) return null;
  const sameSite = row.same_site;
  return {
    name: row.name,
    value: row.value,
    domain: row.domain,
    path: typeof row.path === 'string' ? row.path : '/',
    expires: Number.isInteger(row.expires) ? row.expires : -1,
    http_only: row.http_only === true,
    secure: row.secure === true,
    same_site: typeof sameSite === 'string' && SAME_SITE_VALUES.has(sameSite) ? sameSite : 'Lax',
  };
}

function serializeCookieList(body) {
  if (!Array.isArray(body)) return null;
  const out = [];
  for (const row of body) {
    const item = serializeCookieRecord(row);
    if (!item) return null;
    out.push(item);
  }
  return out;
}

function serializeImportResult(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (!Number.isInteger(body.count) || body.count < 0) return null;
  return { count: body.count };
}

module.exports = {
  serializeCookieRecord,
  serializeCookieList,
  serializeImportResult,
};
