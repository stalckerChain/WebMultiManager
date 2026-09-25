'use strict';

/**
 * Normalize a timestamp to ISO-8601 UTC (`YYYY-MM-DDTHH:mm:ss.sssZ`).
 *
 * Accepts ISO-8601 with an explicit zone and the SQLite UTC convention
 * `YYYY-MM-DD HH:MM:SS[.mmm]` (space or `T` separator, no zone), which the
 * runtime SQLite layer stores. Anything else falls back to the current time
 * so public DTOs never carry a non-ISO value.
 */

const SQLITE_UTC_RE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d{1,3})?$/;
const ZONED_RE = /[zZ]|[+-]\d{2}:?\d{2}$/;

function toIsoUtc(value) {
  if (typeof value === 'string') {
    const s = value.trim();
    if (ZONED_RE.test(s)) {
      const t = new Date(s);
      if (!Number.isNaN(t.getTime())) return t.toISOString();
    } else {
      const m = SQLITE_UTC_RE.exec(s);
      if (m) {
        const t = new Date(`${m[1]}T${m[2]}${m[3] || ''}Z`);
        if (!Number.isNaN(t.getTime())) return t.toISOString();
      }
    }
  }
  return new Date().toISOString();
}

module.exports = { toIsoUtc };
