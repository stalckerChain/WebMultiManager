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

// WMM-20261207-03: allowlist-ответ единичной проверки. Ровно четыре ключа
// {ok, ip, timezone, error}; никаких credentials/last_ip/location/rotation.
// Малейшее отклонение типа/длины → null (malformed → RUNTIME_UNAVAILABLE).
function serializeProxyCheckResult(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (typeof body.ok !== 'boolean') return null;
  const ip = body.ip === null || body.ip === undefined ? null : body.ip;
  const timezone = body.timezone === null || body.timezone === undefined ? null : body.timezone;
  const error = body.error === null || body.error === undefined ? null : body.error;
  if (ip !== null && (typeof ip !== 'string' || ip.length === 0 || ip.length > 200)) return null;
  if (timezone !== null && (typeof timezone !== 'string' || timezone.length === 0 || timezone.length > 64)) return null;
  if (error !== null && (typeof error !== 'string' || error.length === 0 || error.length > 500)) return null;
  return { ok: body.ok, ip, timezone, error };
}

// WMM-20261207-03: allowlist-ответ импорта — два non-negative счётчика.
// Массивы записей/дубликатов сюда не попадают (нет echo credentials).
function serializeProxyImportResult(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { count, duplicate_count: duplicateCount } = body;
  if (!Number.isInteger(count) || count < 0) return null;
  if (!Number.isInteger(duplicateCount) || duplicateCount < 0) return null;
  return { count, duplicate_count: duplicateCount };
}

// WMM-20261214-01: export-форматтеры. Принимают результат
// serializeProxyList (owner DTO) и возвращают готовое тело ответа; любой
// malformed-вход → null (роут маппит в RUNTIME_UNAVAILABLE). В формат не
// идут id/timestamps/has_auth, rotation URL, last_ip и location — только
// поля формата. Credentials в text/JSON — осознанное owner-исключение
// (TS.md §11.2): в логи, audit, ошибки и URL они не попадают.
function isExportRow(item) {
  return !!item && typeof item === 'object' && !Array.isArray(item)
    && typeof item.type === 'string' && item.type.length > 0
    && typeof item.host === 'string' && item.host.length > 0
    && Number.isInteger(item.port)
    && (item.username === null || typeof item.username === 'string')
    && (item.password === null || typeof item.password === 'string')
    && typeof item.is_active === 'boolean';
}

// text: по одной строке `type://user:pass@host:port`, без пары —
// `type://host:port`; `\n`-разделители, trailing newline; пустой список →
// пустая строка (роут отдаёт пустое тело 200).
function serializeProxyExportText(list) {
  if (!Array.isArray(list)) return null;
  const lines = [];
  for (const item of list) {
    if (!isExportRow(item)) return null;
    const auth = item.username !== null || item.password !== null
      ? `${item.username ?? ''}:${item.password ?? ''}@`
      : '';
    lines.push(`${item.type}://${auth}${item.host}:${item.port}`);
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

// JSON: массив элементов ровно с шестью ключами в фиксированном порядке
// {type, host, port, username, password, is_active}; порядок listProxies;
// пустой список → []. Тело роут отправляет через res.json.
function serializeProxyExportJson(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const item of list) {
    if (!isExportRow(item)) return null;
    out.push({
      type: item.type,
      host: item.host,
      port: item.port,
      username: item.username,
      password: item.password,
      is_active: item.is_active,
    });
  }
  return out;
}

// WMM-20261215-01: per-id элемент bulk-проверки. Обёртка над
// serializeProxyCheckResult: ровно пять ключей {id, ok, ip, timezone,
// error}, тот же allowlist (никаких credentials/last_ip/rotation/хостов).
// Любое отклонение → null (роут маппит в RUNTIME_UNAVAILABLE).
function serializeProxyCheckSelectedResult(id, body) {
  if (!Number.isInteger(id) || id <= 0) return null;
  const item = serializeProxyCheckResult(body);
  if (!item) return null;
  return { id, ok: item.ok, ip: item.ip, timezone: item.timezone, error: item.error };
}

module.exports = {
  serializeProxyRecord,
  serializeProxyList,
  serializeProxyCheckResult,
  serializeProxyImportResult,
  serializeProxyExportText,
  serializeProxyExportJson,
  serializeProxyCheckSelectedResult,
  intOrNull,
  textOrNull,
};
