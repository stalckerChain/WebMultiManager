/**
 * Shared timestamp parser/formatter for renderer.
 * All absolute instants are stored as UTC on backend (SQLite CURRENT_TIMESTAMP without zone or ISO UTC with Z).
 * This module normalizes both to UTC and formats via runtime local timezone.
 */

const SQLITE_RE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)?$/;
const ISO_NO_ZONE_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(\.\d+)?$/;
const TZ_SUFFIX_RE = /(?:Z|[+-]\d{2}:\d{2})$/;

function normalizeTimestampString(value) {
  const str = value.trim();
  if (!str) return null;
  if (TZ_SUFFIX_RE.test(str)) return str;
  const sqlite = str.match(SQLITE_RE);
  if (sqlite) {
    return `${sqlite[1]}T${sqlite[2]}${sqlite[3] || ''}Z`;
  }
  const iso = str.match(ISO_NO_ZONE_RE);
  if (iso) {
    return `${iso[1]}T${iso[2]}${iso[3] || ''}Z`;
  }
  return str;
}

export function parseTimestamp(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? new Date(t) : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? new Date(value) : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = normalizeTimestampString(trimmed);
  if (normalized == null) return null;
  const d = new Date(normalized);
  const t = d.getTime();
  return Number.isFinite(t) ? d : null;
}

export function getTimestampMs(value) {
  const d = parseTimestamp(value);
  return d ? d.getTime() : null;
}

function resolveFallback(arg, defaultFallback) {
  if (typeof arg === 'string') return { fallback: arg, options: {} };
  if (arg && typeof arg === 'object') {
    const fallback = arg.fallback !== undefined ? String(arg.fallback) : defaultFallback;
    return { fallback, options: arg };
  }
  return { fallback: defaultFallback, options: {} };
}

export function formatLocalDateTime(value, fallbackOrOptions) {
  const { fallback } = resolveFallback(fallbackOrOptions, '');
  const d = parseTimestamp(value);
  if (!d) return fallback;
  return d.toLocaleString();
}

export function formatLocalTime(value, fallbackOrOptions) {
  const { fallback, options } = resolveFallback(fallbackOrOptions, '');
  const d = parseTimestamp(value);
  if (!d) return fallback;
  const withMilliseconds = options.withMilliseconds !== false;
  const timePart = d.toLocaleTimeString(undefined, { hour12: false });
  if (!withMilliseconds) return timePart;
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${timePart}.${ms}`;
}

export default {
  parseTimestamp,
  getTimestampMs,
  formatLocalDateTime,
  formatLocalTime,
};
