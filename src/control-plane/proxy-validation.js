'use strict';

/**
 * Public proxy input validation (WMM-20260926-02 §4).
 *
 * Canonical proxyId: positive decimal integer without signs, whitespace,
 * decimals or leading zeros (1..2147483647). Anything else is
 * 400 INVALID_PROXY_INPUT before any runtime contact.
 *
 * ProxyWrite accepts exactly type/host/port, optional username/password
 * pair and optional is_active. Unknown keys are rejected. Validation
 * performs no DNS or network I/O.
 *
 * Credential semantics mirror the runtime: omitted pair leaves stored
 * credentials unchanged (PUT); explicit null pair clears; non-empty pair
 * replaces. One-sided or empty-string credentials are rejected.
 */

const { z } = require('zod');

const PROXY_ID_MAX = 2147483647;

function isCanonicalProxyId(value) {
  const s = String(value);
  if (!/^[1-9][0-9]*$/.test(s)) return false;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n > PROXY_ID_MAX) return false;
  return String(n) === s;
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/;

const hostSchema = z.string().min(1).max(253).refine((v) => {
  if (v !== v.trim()) return false;
  if (/\s/.test(v) || CONTROL_CHARS_RE.test(v)) return false;
  if (v.includes('://') || v.includes('/') || v.includes('?') || v.includes('#') || v.includes('@')) return false;
  const lower = v.toLowerCase();
  if (lower === 'localhost' || lower === '::1') return true;
  if (/^[0-9a-f:]+$/i.test(lower)) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(lower)) return true;
  if (/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i.test(lower)) return true;
  return false;
});

const proxyWriteSchema = z.object({
  type: z.enum(['http', 'https', 'socks5']),
  host: hostSchema,
  port: z.number().int().min(1).max(65535),
  username: z.string().min(1).max(200).refine((v) => !CONTROL_CHARS_RE.test(v)).optional(),
  password: z.string().min(1).max(500).refine((v) => !CONTROL_CHARS_RE.test(v)).optional(),
  is_active: z.boolean().optional(),
}).strict().superRefine((data, ctx) => {
  const hasU = Object.prototype.hasOwnProperty.call(data, 'username');
  const hasP = Object.prototype.hasOwnProperty.call(data, 'password');
  if (hasU !== hasP) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Username and password must both be present or absent' });
  }
});

const proxyUpdateSchema = z.object({
  type: z.enum(['http', 'https', 'socks5']).optional(),
  host: hostSchema.optional(),
  port: z.number().int().min(1).max(65535).optional(),
  username: z.union([
    z.string().min(1).max(200).refine((v) => !CONTROL_CHARS_RE.test(v)),
    z.null(),
  ]).optional(),
  password: z.union([
    z.string().min(1).max(500).refine((v) => !CONTROL_CHARS_RE.test(v)),
    z.null(),
  ]).optional(),
  is_active: z.boolean().optional(),
}).strict().superRefine((data, ctx) => {
  const hasU = Object.prototype.hasOwnProperty.call(data, 'username');
  const hasP = Object.prototype.hasOwnProperty.call(data, 'password');
  if (hasU !== hasP) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Username and password must both be present or absent' });
  }
  if (hasU && (data.username === '' || data.password === '')) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Empty credential strings are not accepted' });
  }
});

function invalidProxyInput(message) {
  const err = new Error(message || 'Invalid proxy input');
  err.code = 'INVALID_PROXY_INPUT';
  return err;
}

// WMM-20261207-03: bulk import текстом. Ровно один ключ {text}, длина
// 1..100000 симв. (наследие legacy proxyImportSchema, src/api/validate.js);
// парс/дедуп — на runtime. Unknown keys отклоняются (.strict()).
const proxyImportSchema = z.object({
  text: z.string().min(1).max(100000),
}).strict();

// WMM-20261215-01: bulk check выделенных строк. Ровно один ключ
// {proxy_ids}: 1..1000 положительных canonical int (1..2147483647).
// Дедуп — в роуте (порядок первого вхождения); unknown keys и пустой
// массив отклоняются (.strict(), min(1)). Валидация без сетевого I/O.
const proxyCheckSelectedSchema = z.object({
  proxy_ids: z.array(z.number().int().positive().max(PROXY_ID_MAX)).min(1).max(1000),
}).strict();

function parseProxyIdOrThrow(value) {
  if (!isCanonicalProxyId(value)) throw invalidProxyInput('Invalid proxy id');
  return Number(String(value));
}

function parseOrThrow(schema, body) {
  const result = schema.safeParse(body);
  if (!result.success) throw invalidProxyInput('Invalid proxy input');
  return result.data;
}

module.exports = {
  PROXY_ID_MAX,
  isCanonicalProxyId,
  proxyWriteSchema,
  proxyUpdateSchema,
  proxyImportSchema,
  proxyCheckSelectedSchema,
  invalidProxyInput,
  parseProxyIdOrThrow,
  parseOrThrow,
};
