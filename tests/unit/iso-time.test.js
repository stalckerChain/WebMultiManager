import { describe, it, expect } from 'vitest';

const { toIsoUtc } = require('../../src/core/iso-time');

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

describe('toIsoUtc', () => {
  it('passes ISO-8601 UTC through unchanged', () => {
    expect(toIsoUtc('2026-09-25T07:11:54.000Z')).toBe('2026-09-25T07:11:54.000Z');
    expect(toIsoUtc('2026-09-25T07:11:54Z')).toBe('2026-09-25T07:11:54.000Z');
  });

  it('converts SQLite UTC convention to ISO-8601 UTC', () => {
    expect(toIsoUtc('2026-09-25 07:11:54')).toBe('2026-09-25T07:11:54.000Z');
    expect(toIsoUtc('2026-09-25 07:11:54.123')).toBe('2026-09-25T07:11:54.123Z');
  });

  it('converts explicit offsets to UTC', () => {
    expect(toIsoUtc('2026-09-25T09:11:54+02:00')).toBe('2026-09-25T07:11:54.000Z');
  });

  it('falls back to now-shaped ISO for garbage input', () => {
    for (const bad of [null, undefined, 123, '', 'yesterday', '2026-13-99 99:99:99']) {
      expect(ISO_RE.test(toIsoUtc(bad))).toBe(true);
    }
  });
});
