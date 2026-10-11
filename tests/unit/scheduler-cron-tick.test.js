import { describe, it, expect } from 'vitest';

/**
 * WMM-20261011-02 §7 step 4: tick-path coverage for cron schedules.
 * The due-chain, next-fire recomputation and DST behaviour of the cron
 * cursor are engine paths that existed but were never exercised for cron
 * rows (prod never wrote cron_expr). computeDue advances the cursor via
 * computeNextFromCron; the integration tick recomputes next_fire_at the
 * same way — both now pass the schedule timezone so cron matches wall
 * clock. Deterministic dates only.
 */

const { computeDue } = require('../../src/scheduler/scheduler-v1.js');
const { v4: uuidv4 } = require('uuid');

function makeCronSchedule(overrides = {}) {
  return {
    id: uuidv4(),
    userId: 'user-1',
    projectName: 'projA',
    profileId: 'prof-1',
    templateRunId: uuidv4(),
    cronExpr: '30 9 * * 1-5',
    timeOfDay: '00:00',
    daysOfWeek: '[]',
    timezone: 'Europe/Berlin',
    isActive: 1,
    nextFireAt: null,
    lastFireAt: null,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('computeDue cron chain (WMM-20261011-02 §7.4)', () => {
  it('materialises occurrences on cron wall times, cursor advances strictly', () => {
    // nextFireAt Monday 2025-01-06 08:30Z == 09:30 Berlin (CET)
    const schedule = makeCronSchedule({ nextFireAt: '2025-01-06T08:30:00Z' });
    const now = new Date('2025-01-10T09:00:00Z'); // Friday morning UTC
    const occurrences = computeDue(schedule, now);
    expect(occurrences.length).toBeGreaterThan(0);
    const times = occurrences.map((o) => new Date(o.planned_start_at).getTime());
    // Strictly ascending
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThan(times[i - 1]);
    // All <= now
    for (const t of times) expect(t).toBeLessThanOrEqual(now.getTime());
    // Weekdays only: 01-06..01-10 all 09:30 CET = 08:30Z
    const expected = ['2025-01-06', '2025-01-07', '2025-01-08', '2025-01-09', '2025-01-10'];
    expect(occurrences.map((o) => o.planned_start_at.slice(0, 10))).toEqual(expected);
    for (const o of occurrences) {
      expect(o.planned_start_at.slice(11, 16)).toBe('08:30');
      expect(o.status).toBe('pending');
    }
  });

  it('DST forward gap day produces no occurrence for a 02:30 schedule', () => {
    // Schedule 02:30 daily Berlin; gap on 2025-03-30 (02:00->03:00)
    const schedule = makeCronSchedule({
      cronExpr: '30 2 * * *',
      nextFireAt: '2025-03-29T01:30:00Z', // 02:30 CET on 03-29
    });
    const now = new Date('2025-04-01T00:00:00Z');
    const occurrences = computeDue(schedule, now);
    const days = occurrences.map((o) => o.planned_start_at.slice(0, 10));
    expect(days).toContain('2025-03-29');
    expect(days).not.toContain('2025-03-30'); // gap day skipped
    expect(days).toContain('2025-03-31');
  });

  it('DST overlap day fires twice (both 02:30 instants)', () => {
    const schedule = makeCronSchedule({
      cronExpr: '30 2 * * *',
      nextFireAt: '2025-10-25T00:30:00Z', // 02:30 CEST on 10-25
    });
    const now = new Date('2025-10-27T00:00:00Z');
    const occurrences = computeDue(schedule, now);
    const oct26 = occurrences.filter((o) => o.planned_start_at.startsWith('2025-10-26'));
    expect(oct26.map((o) => o.planned_start_at)).toEqual([
      '2025-10-26T00:30:00.000Z', // 02:30 CEST (first pass)
      '2025-10-26T01:30:00.000Z', // 02:30 CET (repeat hour)
    ]);
  });

  it('weekly fallback unchanged for rows without cron_expr', () => {
    const schedule = makeCronSchedule({
      cronExpr: null,
      timeOfDay: '09:30',
      daysOfWeek: '[1,3,5]',
      nextFireAt: '2025-01-06T09:30:00Z',
    });
    const now = new Date('2025-01-08T12:00:00Z');
    const occurrences = computeDue(schedule, now);
    expect(occurrences.map((o) => o.planned_start_at)).toEqual([
      '2025-01-06T09:30:00.000Z',
      '2025-01-08T09:30:00.000Z',
    ]);
  });

  it('maxOccurrences cap still protects every-minute cron', () => {
    const schedule = makeCronSchedule({ cronExpr: '* * * * *', timezone: 'UTC' });
    const now = new Date('2025-01-01T03:00:00Z');
    const occurrences = computeDue(schedule, now);
    expect(occurrences.length).toBeLessThanOrEqual(100);
    expect(occurrences.length).toBeGreaterThan(90);
  });
});
