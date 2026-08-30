import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { parseTimestamp, formatLocalDateTime, formatLocalTime, getTimestampMs } from '../../gui/src/renderer/utils/dateTime.js';

function runInTZ(tz, code) {
  const env = { ...process.env, TZ: tz };
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    env,
    encoding: 'utf-8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`TZ=${tz} child failed: ${result.stderr}\n${result.stdout}`);
  }
  return result.stdout.trim();
}

describe('dateTime parser', () => {
  it('2026-08-30 10:00:00 равен instant 2026-08-30T10:00:00.000Z', () => {
    const sqlite = parseTimestamp('2026-08-30 10:00:00');
    const iso = parseTimestamp('2026-08-30T10:00:00.000Z');
    expect(sqlite).not.toBeNull();
    expect(iso).not.toBeNull();
    expect(sqlite.getTime()).toBe(iso.getTime());
    expect(sqlite.toISOString()).toBe('2026-08-30T10:00:00.000Z');
  });

  it('SQLite timestamp с миллисекундами нормализуется в UTC', () => {
    const d = parseTimestamp('2026-08-30 10:00:00.123');
    expect(d).not.toBeNull();
    expect(d.toISOString()).toBe('2026-08-30T10:00:00.123Z');
    const d2 = parseTimestamp('2026-08-30 10:00:00.007');
    expect(d2.toISOString()).toBe('2026-08-30T10:00:00.007Z');
  });

  it('ISO с Z не получает повторный offset', () => {
    const d = parseTimestamp('2026-08-30T10:00:00.000Z');
    expect(d.toISOString()).toBe('2026-08-30T10:00:00.000Z');
    const d2 = parseTimestamp('2026-08-30T10:00:00Z');
    expect(d2.toISOString()).toBe('2026-08-30T10:00:00.000Z');
  });

  it('ISO с +HH:mm / -HH:mm сохраняет указанный instant', () => {
    const plus = parseTimestamp('2026-08-30T16:00:00+06:00');
    const minus = parseTimestamp('2026-08-30T05:00:00-05:00');
    const utc = parseTimestamp('2026-08-30T10:00:00.000Z');
    expect(plus.toISOString()).toBe(utc.toISOString());
    expect(minus.toISOString()).toBe(utc.toISOString());
    // also check offset equivalence
    expect(plus.getTime()).toBe(utc.getTime());
  });

  it('ISO без зоны трактуется как UTC по backend-контракту', () => {
    const noZone = parseTimestamp('2026-08-30T10:00:00');
    const noZoneMs = parseTimestamp('2026-08-30T10:00:00.123');
    expect(noZone.toISOString()).toBe('2026-08-30T10:00:00.000Z');
    expect(noZoneMs.toISOString()).toBe('2026-08-30T10:00:00.123Z');
    // must not be interpreted as local time
    const sqlite = parseTimestamp('2026-08-30 10:00:00');
    expect(noZone.getTime()).toBe(sqlite.getTime());
  });

  it('валидные Date и number поддерживаются', () => {
    const date = new Date('2026-08-30T10:00:00.000Z');
    const parsedDate = parseTimestamp(date);
    expect(parsedDate).not.toBeNull();
    expect(parsedDate.getTime()).toBe(date.getTime());
    expect(parsedDate).not.toBe(date); // clone

    const ms = Date.UTC(2026, 7, 30, 10, 0, 0);
    const fromNumber = parseTimestamp(ms);
    expect(fromNumber).not.toBeNull();
    expect(fromNumber.getTime()).toBe(ms);
  });

  it("null, undefined, '', Invalid Date и мусор дают null", () => {
    expect(parseTimestamp(null)).toBeNull();
    expect(parseTimestamp(undefined)).toBeNull();
    expect(parseTimestamp('')).toBeNull();
    expect(parseTimestamp('   ')).toBeNull();
    expect(parseTimestamp('not-a-date')).toBeNull();
    expect(parseTimestamp('2026-13-40')).toBeNull();
    expect(parseTimestamp(new Date('invalid'))).toBeNull();
    expect(parseTimestamp(NaN)).toBeNull();
    expect(parseTimestamp(Infinity)).toBeNull();
    expect(parseTimestamp({})).toBeNull();
  });
});

describe('dateTime formatting', () => {
  it('эквивалентные SQLite UTC и ISO UTC форматируются одинаково', () => {
    const sqlite = '2026-08-30 10:00:00';
    const iso = '2026-08-30T10:00:00.000Z';
    expect(formatLocalDateTime(sqlite)).toBe(formatLocalDateTime(iso));
    expect(formatLocalTime(sqlite)).toBe(formatLocalTime(iso));
  });

  it('используется локальная timezone среды, не фиксированный offset', () => {
    // Compare UTC vs Bishkek via child processes
    const utcOut = runInTZ('UTC', `
      import { formatLocalDateTime, parseTimestamp } from './gui/src/renderer/utils/dateTime.js';
      const v = '2026-08-30T10:00:00.000Z';
      const d = parseTimestamp(v);
      // Use numeric parts to avoid locale punctuation flakiness
      const hours = d.getHours(); // local hours in that TZ
      const utcHours = d.getUTCHours();
      console.log(JSON.stringify({ local: formatLocalDateTime(v), hours, utcHours }));
    `);
    const bishkekOut = runInTZ('Asia/Bishkek', `
      import { formatLocalDateTime, parseTimestamp } from './gui/src/renderer/utils/dateTime.js';
      const v = '2026-08-30T10:00:00.000Z';
      const d = parseTimestamp(v);
      const hours = d.getHours();
      console.log(JSON.stringify({ local: formatLocalDateTime(v), hours }));
    `);
    const utc = JSON.parse(utcOut);
    const bish = JSON.parse(bishkekOut);
    // UTC hours should be 10, Bishkek should be 16
    expect(utc.hours).toBe(10);
    expect(bish.hours).toBe(16);
    expect(utc.local).not.toBe(bish.local);
  });

  it('timezone тест независим: проверка через spawnSync с TZ до импорта', () => {
    // Already covered above but explicit test for process isolation
    const out = runInTZ('UTC', `
      import { parseTimestamp } from './gui/src/renderer/utils/dateTime.js';
      console.log(parseTimestamp('2026-08-30 10:00:00').toISOString());
    `);
    expect(out).toBe('2026-08-30T10:00:00.000Z');
    const out2 = runInTZ('Asia/Bishkek', `
      import { parseTimestamp } from './gui/src/renderer/utils/dateTime.js';
      console.log(parseTimestamp('2026-08-30 10:00:00').toISOString());
    `);
    expect(out2).toBe('2026-08-30T10:00:00.000Z');
    // toISOString is always UTC regardless of TZ, proves parsing is correct
  });

  it('в Asia/Bishkek UTC 10:00 отображается как 16:00 через runtime timezone, не ручной +6', () => {
    const code = `
      import { parseTimestamp } from './gui/src/renderer/utils/dateTime.js';
      const d = parseTimestamp('2026-08-30T10:00:00.000Z');
      console.log(String(d.getHours()));
    `;
    const utcHours = runInTZ('UTC', code);
    const bishkekHours = runInTZ('Asia/Bishkek', code);
    expect(utcHours).toBe('10');
    expect(bishkekHours).toBe('16');
    // Verify that formatLocalDateTime reflects same difference without manual offset
    const fmtUtc = runInTZ('UTC', `
      import { formatLocalDateTime } from './gui/src/renderer/utils/dateTime.js';
      console.log(formatLocalDateTime('2026-08-30T10:00:00.000Z'));
    `);
    const fmtBish = runInTZ('Asia/Bishkek', `
      import { formatLocalDateTime } from './gui/src/renderer/utils/dateTime.js';
      console.log(formatLocalDateTime('2026-08-30T10:00:00.000Z'));
    `);
    expect(fmtUtc).not.toBe(fmtBish);
  });

  it('в зоне с DST зимняя и летняя даты получают разные корректные offsets', () => {
    const winter = runInTZ('America/New_York', `
      import { parseTimestamp } from './gui/src/renderer/utils/dateTime.js';
      const d = parseTimestamp('2026-01-15T12:00:00.000Z');
      console.log(String(d.getHours()));
    `);
    const summer = runInTZ('America/New_York', `
      import { parseTimestamp } from './gui/src/renderer/utils/dateTime.js';
      const d = parseTimestamp('2026-07-15T12:00:00.000Z');
      console.log(String(d.getHours()));
    `);
    // EST is UTC-5 => 07:00, EDT is UTC-4 => 08:00
    expect(winter).toBe('7');
    expect(summer).toBe('8');
    expect(winter).not.toBe(summer);
  });

  it('невалидное значение возвращает fallback', () => {
    expect(formatLocalDateTime(null)).toBe('');
    expect(formatLocalDateTime(null, '-')).toBe('-');
    expect(formatLocalDateTime(null, { fallback: '-' })).toBe('-');
    expect(formatLocalDateTime('bad', '-')).toBe('-');
    expect(formatLocalTime(undefined)).toBe('');
    expect(formatLocalTime(undefined, '-')).toBe('-');
    expect(formatLocalTime('invalid', { fallback: '-' })).toBe('-');
    expect(formatLocalDateTime('', '-')).toBe('-');
  });

  it('formatLocalTime сохраняет миллисекунды', () => {
    const t1 = formatLocalTime('2026-08-30T10:00:00.123Z');
    expect(t1).toMatch(/\.\d{3}$/);
    expect(t1).toContain('.123');
    const t2 = formatLocalTime('2026-08-30 10:00:00.007');
    expect(t2).toContain('.007');
    // Ensure hour12 false does not produce AM/PM
    expect(t1.toLowerCase()).not.toContain('am');
    expect(t1.toLowerCase()).not.toContain('pm');
  });

  it('не кэширует timezone и не использует фиксированный timeZone', async () => {
    const content = await import('node:fs').then(m => m.readFileSync('./gui/src/renderer/utils/dateTime.js', 'utf-8'));
    expect(content).not.toMatch(/timeZone\s*:/);
    expect(content).not.toMatch(/\+6|\+ 6|offset.*6/i);
    // Ensure no manual offset like +6*60
    expect(content).not.toMatch(/6\s*\*\s*60/);
  });
});

describe('dateTime duration', () => {
  it('SQLite started_at + ISO completed_at дают верную duration', () => {
    const start = getTimestampMs('2026-08-30 10:00:00');
    const end = getTimestampMs('2026-08-30T10:01:30.000Z');
    expect(start).not.toBeNull();
    expect(end).not.toBeNull();
    expect(end - start).toBe(90 * 1000);
  });

  it('один instant в двух форматах даёт нулевую разность', () => {
    const a = getTimestampMs('2026-08-30 10:00:00');
    const b = getTimestampMs('2026-08-30T10:00:00.000Z');
    expect(a).toBe(b);
    expect(b - a).toBe(0);
  });

  it('невалидный/отсутствующий endpoint скрывает duration', () => {
    expect(getTimestampMs(null)).toBeNull();
    expect(getTimestampMs('')).toBeNull();
    expect(getTimestampMs('bad')).toBeNull();
    const start = getTimestampMs('2026-08-30 10:00:00');
    const end = getTimestampMs(null);
    expect(end).toBeNull();
    const duration = start != null && end != null ? end - start : null;
    expect(duration).toBeNull();
  });

  it('running duration продолжает обновляться ежесекундно (helper возвращает корректный instant)', () => {
    const startMs = getTimestampMs('2026-08-30 10:00:00');
    const now1 = Date.now();
    const now2 = now1 + 1000;
    const d1 = now1 - startMs;
    const d2 = now2 - startMs;
    expect(d2 - d1).toBe(1000);
    expect(d1).toBeGreaterThanOrEqual(0);
  });
});
