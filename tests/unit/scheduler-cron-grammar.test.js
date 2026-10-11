import { describe, it, expect } from 'vitest';

/**
 * WMM-20261011-02 §4.1/§4.2: full cron grammar (ranges/steps/lists),
 * Vixie dom/dow OR semantics and wall-clock timezone matching (DST gap
 * skipped, overlap fires both instants). Deterministic dates only.
 */

const { parseCron, getWallParts, nextCronMatch } = require('../../src/scheduler/scheduler-v1.js');

// Berlin DST 2025: forward gap 2025-03-30 02:00->03:00; overlap 2025-10-26 02:00->01:00.
const TZ = 'Europe/Berlin';

describe('parseCron grammar', () => {
  it('accepts plain numbers, lists, stars (baseline contract)', () => {
    expect(parseCron('0 9 * * 1,3,5').match(new Date('2025-01-06T09:00:00Z'))).toBe(true);
    expect(parseCron('0 9 * * 1,3,5').match(new Date('2025-01-07T09:00:00Z'))).toBe(false);
    expect(parseCron('30 8 * * *').match(new Date('2025-01-06T08:30:00Z'))).toBe(true);
    expect(parseCron('* * * * *').match(new Date('2025-01-06T13:47:00Z'))).toBe(true);
  });

  it('accepts ranges: 0 9 * * 1-5 fires on weekdays only', () => {
    const c = parseCron('0 9 * * 1-5');
    expect(c.match(new Date('2025-01-06T09:00:00Z'))).toBe(true);  // Monday
    expect(c.match(new Date('2025-01-10T09:00:00Z'))).toBe(true);  // Friday
    expect(c.match(new Date('2025-01-11T09:00:00Z'))).toBe(false); // Saturday
    expect(c.match(new Date('2025-01-12T09:00:00Z'))).toBe(false); // Sunday
  });

  it('accepts steps: */15, 0-23/2, 1-10/3', () => {
    const every15 = parseCron('*/15 9 * * *');
    for (const m of [0, 15, 30, 45]) expect(every15.match(new Date(`2025-01-06T09:${String(m).padStart(2, '0')}:00Z`))).toBe(true);
    for (const m of [7, 16, 44]) expect(every15.match(new Date(`2025-01-06T09:${String(m).padStart(2, '0')}:00Z`))).toBe(false);

    const evenHours = parseCron('0 0-23/2 * * *');
    expect(evenHours.match(new Date('2025-01-06T00:00:00Z'))).toBe(true);
    expect(evenHours.match(new Date('2025-01-06T02:00:00Z'))).toBe(true);
    expect(evenHours.match(new Date('2025-01-06T03:00:00Z'))).toBe(false);

    const thirds = parseCron('1-10/3 * * * *');
    expect([1, 4, 7, 10].every((m) => thirds.match(new Date(`2025-01-06T00:${String(m).padStart(2, '0')}:00Z`)))).toBe(true);
    expect([2, 3, 5, 9].every((m) => !thirds.match(new Date(`2025-01-06T00:${String(m).padStart(2, '0')}:00Z`)))).toBe(true);
  });

  it('accepts range+list combos: 1-5,7 in dow and minute fields', () => {
    const c = parseCron('0 9 * * 1-5,7');
    expect(c.match(new Date('2025-01-06T09:00:00Z'))).toBe(true);  // Monday
    expect(c.match(new Date('2025-01-10T09:00:00Z'))).toBe(true);  // Friday
    expect(c.match(new Date('2025-01-12T09:00:00Z'))).toBe(true);  // Sunday (via 7 alias)
    expect(c.match(new Date('2025-01-11T09:00:00Z'))).toBe(false); // Saturday
    const m = parseCron('0-2,30 * * * *');
    expect(m.match(new Date('2025-01-06T00:01:00Z'))).toBe(true);
    expect(m.match(new Date('2025-01-06T00:30:00Z'))).toBe(true);
    expect(m.match(new Date('2025-01-06T00:15:00Z'))).toBe(false);
  });

  it('dow 7 is Sunday alias (normalised to 0)', () => {
    const c = parseCron('0 0 * * 7');
    expect(c.match(new Date('2025-01-12T00:00:00Z'))).toBe(true); // Sunday
    expect(c.match(new Date('2025-01-13T00:00:00Z'))).toBe(false);
  });

  it('field bounds enforced: minute 60, hour 24, dom 0, dom 32, month 13, dow 8', () => {
    for (const bad of ['60 * * * *', '* 24 * * *', '0 0 0 * *', '0 0 32 * *', '0 0 * 13 *', '0 0 * * 8']) {
      expect(() => parseCron(bad)).toThrow(/^invalid cron expression: /);
    }
    for (const ok of ['59 * * * *', '* 23 * * *', '0 0 1 * *', '0 0 31 * *', '0 0 * 12 *', '0 0 * * 7']) {
      expect(() => parseCron(ok)).not.toThrow();
    }
  });

  it('rejects malformed grammar with the stable error contract', () => {
    const bad = [
      '/15 * * * *',       // bare step
      '*/0 * * * *',       // zero step
      '5-1 * * * *',       // inverted range
      '1-5,,7 * * * *',    // empty item
      ',1 * * * *',        // leading comma
      '1, * * * *',        // trailing comma
      'MON * * * *',       // day names
      '0 0 * * MON',
      '0 * * * * *',       // 6 fields (seconds)
      '* * * *',           // 4 fields
      '',                  // empty
      '  0   9 * * 1 ',    // trimmed ok but empty segments not — this is valid
      '1-2-3 * * * *',
      'a * * * *',
      '1..5 * * * *',
      '*/15/2 * * * *',
      '0 0 * * 1#2',       // hash
      '0 0 L * *',         // L
    ];
    for (const expr of bad) {
      if (expr === '  0   9 * * 1 ') {
        expect(() => parseCron(expr)).not.toThrow(); // extra whitespace allowed
      } else {
        expect(() => parseCron(expr)).toThrow(`invalid cron expression: ${expr}`);
      }
    }
    const long = '0 '.repeat(30) + '9 * * *';
    expect(() => parseCron(long)).toThrow();
    expect(() => parseCron('0'.repeat(65))).toThrow();
  });

  it('rejects invalid timezone (API maps to 400)', () => {
    expect(() => parseCron('0 9 * * *', 'Not/AZone')).toThrow();
  });
});

describe('parseCron Vixie dom/dow semantics', () => {
  it('both restricted -> OR (day-of-month OR day-of-week)', () => {
    const c = parseCron('0 0 13 * 5'); // 13th OR Friday
    expect(c.match(new Date('2025-06-13T00:00:00Z'))).toBe(true);  // Friday the 13th (both)
    expect(c.match(new Date('2025-06-06T00:00:00Z'))).toBe(true);  // 6th, a Friday
    expect(c.match(new Date('2025-06-20T00:00:00Z'))).toBe(true);  // 20th is not Friday? (Fri) -> check below
    expect(c.match(new Date('2025-06-01T00:00:00Z'))).toBe(false); // Sunday 1st
  });

  it('dom restricted, dow star -> dom decides', () => {
    const c = parseCron('0 0 15 * *');
    expect(c.match(new Date('2025-06-15T00:00:00Z'))).toBe(true);
    expect(c.match(new Date('2025-06-14T00:00:00Z'))).toBe(false);
  });

  it('dow restricted, dom star -> dow decides', () => {
    const c = parseCron('0 0 * * 1');
    expect(c.match(new Date('2025-06-02T00:00:00Z'))).toBe(true);  // Monday
    expect(c.match(new Date('2025-06-03T00:00:00Z'))).toBe(false); // Tuesday
  });

  it('never-fires: 30 Feb — dayMatches never sees a valid day in the scan', () => {
    const c = parseCron('0 0 30 2 *');
    // 2028 is a leap year: Feb 29 exists, Feb 30 does not.
    expect(c.dayMatches(2028, 2, 29)).toBe(false); // dom=30 ≠ 29
    const from = new Date('2028-01-01T00:00:00Z');
    expect(nextCronMatch(c, from, 366)).toBeNull();
    // Control: Feb 29 schedule fires on the leap day.
    const feb29 = parseCron('0 0 29 2 *');
    expect(feb29.dayMatches(2028, 2, 29)).toBe(true);
    expect(nextCronMatch(feb29, from, 366).toISOString()).toBe('2028-02-29T00:00:00.000Z');
  });
});

describe('getWallParts', () => {
  it('wall parts in Europe/Berlin differ from UTC', () => {
    // 2025-01-06T08:30:00Z == 09:30 Berlin (CET, UTC+1)
    const p = getWallParts(new Date('2025-01-06T08:30:00Z'), TZ);
    expect(p).toMatchObject({ hour: 9, minute: 30, day: 6, month: 1, dow: 1 });
  });

  it('winter vs summer wall time for the same schedule hour', () => {
    const winter = getWallParts(new Date('2025-01-15T08:30:00Z'), TZ); // CET
    const summer = getWallParts(new Date('2025-07-15T07:30:00Z'), TZ); // CEST
    expect(winter).toMatchObject({ hour: 9, minute: 30 });
    expect(summer).toMatchObject({ hour: 9, minute: 30 });
  });
});

describe('nextCronMatch in timezone (DST)', () => {
  it('fires at 09:30 Berlin wall in winter (CET)', () => {
    const c = parseCron('30 9 * * *', TZ);
    const from = new Date('2025-01-05T12:00:00Z');
    const next = nextCronMatch(c, from, 2);
    // 09:30 CET == 08:30 UTC
    expect(next.toISOString()).toBe('2025-01-06T08:30:00.000Z');
  });

  it('fires at 09:30 Berlin wall in summer (CEST) — same wall hour, different UTC', () => {
    const c = parseCron('30 9 * * *', TZ);
    const from = new Date('2025-07-14T12:00:00Z');
    const next = nextCronMatch(c, from, 2);
    // 09:30 CEST == 07:30 UTC
    expect(next.toISOString()).toBe('2025-07-15T07:30:00.000Z');
  });

  it('DST forward gap (02:00-03:00 on 2025-03-30) is skipped, no failed fire', () => {
    const c = parseCron('30 2 * * *', TZ); // 02:30 daily
    // From just before the gap day: 2025-03-29 12:00 UTC
    const from = new Date('2025-03-29T12:00:00Z');
    const next = nextCronMatch(c, from, 5);
    // 03-30 02:30 Berlin does not exist (gap); next valid is 03-31 02:30 CEST.
    // 03-31 is already CEST (UTC+2) -> 02:30 wall == 00:30 UTC.
    expect(next.toISOString()).toBe('2025-03-31T00:30:00.000Z');
    // Sanity: the wall time of that instant is 02:30 in Berlin.
    expect(getWallParts(next, TZ)).toMatchObject({ hour: 2, minute: 30, day: 31 });
  });

  it('DST overlap (2025-10-26 02:00->01:00) fires both 02:30 instants', () => {
    const c = parseCron('30 2 * * *', TZ);
    const fires = [];
    let cursor = new Date('2025-10-26T00:00:00Z'); // before the ambiguous 02:30
    // 02:30 CEST (00:30 UTC) occurs first, then 02:30 CET (01:30 UTC) an hour later
    fires.push(nextCronMatch(c, cursor, 2));
    fires.push(nextCronMatch(c, fires[0], 2));
    expect(fires[0].toISOString()).toBe('2025-10-26T00:30:00.000Z'); // 02:30 CEST
    expect(fires[1].toISOString()).toBe('2025-10-26T01:30:00.000Z'); // 02:30 CET (second occurrence)
    expect(fires[0].getTime()).not.toBe(fires[1].getTime());
  });

  it('weekday 09:30 in Berlin across the weekend', () => {
    const c = parseCron('30 9 * * 1-5', TZ);
    // Friday 2025-01-10 evening UTC -> next is Monday 2025-01-13 09:30 CET
    const from = new Date('2025-01-10T20:00:00Z');
    const next = nextCronMatch(c, from, 4);
    expect(next.toISOString()).toBe('2025-01-13T08:30:00.000Z');
  });
});
