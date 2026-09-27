'use strict';

/**
 * Public cookie import validation (WMM-20260928-02 §5).
 *
 * The import body is strictly `{ format: "json"|"netscape", content: string }`
 * with exactly those two keys. Content is bounded to 500 KiB at this
 * boundary (the runtime adapter enforces the same bound again). Validation
 * performs no filesystem or network I/O and never echoes cookie content.
 */

const { z } = require('zod');

const MAX_COOKIE_IMPORT_BYTES = 500 * 1024;

const cookieImportSchema = z.object({
  format: z.enum(['json', 'netscape']),
  content: z.string().min(1).max(MAX_COOKIE_IMPORT_BYTES * 4),
}).strict();

function invalidCookieInput(message) {
  const err = new Error(message || 'Invalid cookie input');
  err.code = 'INVALID_COOKIE_INPUT';
  return err;
}

function parseImportOrThrow(body) {
  const result = cookieImportSchema.safeParse(body);
  if (!result.success) throw invalidCookieInput('Invalid cookie input');
  const { format, content } = result.data;
  if (Buffer.byteLength(content, 'utf8') > MAX_COOKIE_IMPORT_BYTES) {
    throw invalidCookieInput('Cookie import exceeds 500 KiB');
  }
  return { format, content };
}

function bodyByteSize(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value === undefined ? null : value), 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

module.exports = {
  MAX_COOKIE_IMPORT_BYTES,
  cookieImportSchema,
  invalidCookieInput,
  parseImportOrThrow,
  bodyByteSize,
};
