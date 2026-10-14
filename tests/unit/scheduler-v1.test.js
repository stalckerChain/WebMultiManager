import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
const { v4: uuidv4 } = require('uuid');

/**
 * WMM-20261007-01: tests for the runtime scheduler v1 (computeDue, queries).
 */

const { SCHEDULER_V1_TABLES_SQL, createSchedulerV1Queries, computeDue, computeNextFromTimeOfDay, parseCron } = require('../../src/scheduler/scheduler-v1.js');

let db;
let sq;
let tmpFile;

beforeEach(() => {
  tmpFile = ':memory:';
  db = new Database(tmpFile);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEDULER_V1_TABLES_SQL);
  sq = createSchedulerV1Queries(db);
});

afterEach(() => {
  try { db.close(); } catch { /* ignore */ }
});

function nowIso() {
  return new Date().toISOString();
}

function makeSchedule(overrides = {}) {
  return {
    id: uuidv4(),
    userId: 'user-1',
    projectName: 'projA',
    profileId: 'prof-1',
    templateRunId: uuidv4(),
    cronExpr: null,
    timeOfDay: '09:30',
    daysOfWeek: '[1,3,5]',
    timezone: 'UTC',
    isActive: 1,
    nextFireAt: null,
    lastFireAt: null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ...overrides,
  };
}

describe('parseCron', () => {
  it('parses 5-field cron and matches correctly', () => {
    const c = parseCron('0 9 * * 1,3,5');
    const mon = new Date('2025-01-06T09:00:00Z'); // Monday
    const tue = new Date('2025-01-07T09:00:00Z'); // Tuesday
    expect(c.match(mon)).toBe(true);
    expect(c.match(tue)).toBe(false);
  });
});

describe('computeNextFromTimeOfDay', () => {
  it('finds next matching time-of-day on specified weekdays', () => {
    const from = new Date('2025-01-06T10:00:00Z'); // Monday 10:00 UTC
    const next = computeNextFromTimeOfDay(from, '09:30', [1, 3, 5], 'UTC');
    // Monday 09:30 already passed (10:00 > 09:30), next is Wednesday 09:30
    expect(next).not.toBeNull();
    expect(next.getUTCHours()).toBe(9);
    expect(next.getUTCMinutes()).toBe(30);
  });

  it('returns null if no match within 14 days', () => {
    const from = new Date('2025-01-06T10:00:00Z');
    const next = computeNextFromTimeOfDay(from, '09:30', [], 'UTC');
    expect(next).toBeNull();
  });
});

describe('computeDue', () => {
  it('creates pending occurrences for overdue schedule', () => {
    const schedule = makeSchedule({
      nextFireAt: '2025-01-01T09:30:00Z',
      createdAt: '2025-01-01T09:00:00Z',
    });
    const now = new Date('2025-01-06T12:00:00Z');
    const occurrences = computeDue(schedule, now);
    expect(occurrences.length).toBeGreaterThan(0);
    for (const o of occurrences) {
      expect(o.status).toBe('pending');
      expect(o.schedule_id).toBe(schedule.id);
      expect(o.user_id).toBe(schedule.userId);
      expect(o.project_name).toBe(schedule.projectName);
      const planned = new Date(o.planned_start_at);
      expect(planned.getTime()).toBeLessThanOrEqual(now.getTime());
    }
  });

  it('generates no occurrences if schedule not yet due', () => {
    const schedule = makeSchedule({
      nextFireAt: '2025-01-10T09:30:00Z',
      createdAt: '2025-01-01T09:00:00Z',
    });
    const now = new Date('2025-01-06T12:00:00Z');
    const occurrences = computeDue(schedule, now);
    expect(occurrences.length).toBe(0);
  });

  it('respects maxOccurrences safety cap of 100', () => {
    // Cron: every minute
    const schedule = makeSchedule({
      cronExpr: '* * * * *',
      nextFireAt: '2025-01-01T00:00:00Z',
      createdAt: '2025-01-01T00:00:00Z',
    });
    const now = new Date('2025-01-01T03:00:00Z'); // 180 minutes = 180 occurrences
    const occurrences = computeDue(schedule, now);
    expect(occurrences.length).toBeLessThanOrEqual(100);
  });
});

describe('scheduler v1 queries', () => {
  it('create + getSchedule round-trips', () => {
    const sched = makeSchedule({
      nextFireAt: '2025-01-06T09:30:00Z',
    });
    sq.create(sched);
    const fetched = sq.getSchedule(sched.id);
    expect(fetched).not.toBeNull();
    expect(fetched.project_name).toBe(sched.projectName);
    expect(fetched.is_active).toBe(1);
  });

  it('createOccurrences + getDueOccurrences', () => {
    const sched = makeSchedule({
      nextFireAt: '2025-01-06T09:30:00Z',
      createdAt: '2025-01-06T00:00:00Z',
    });
    sq.create(sched);
    const now = new Date('2025-01-06T12:00:00Z');
    const occurrences = computeDue(sched, now);
    sq.createOccurrences(occurrences);

    const due = sq.getDueOccurrences('2025-01-06T13:00:00Z', 50);
    expect(due.length).toBe(occurrences.length);
    // They should be sorted by planned_start_at ASC
    for (let i = 1; i < due.length; i++) {
      expect(due[i].planned_start_at >= due[i - 1].planned_start_at).toBe(true);
    }
  });

  it('updateStatus transitions occurrence state', () => {
    const sched = makeSchedule({
      nextFireAt: '2025-01-06T09:30:00Z',
      createdAt: '2025-01-06T00:00:00Z',
    });
    sq.create(sched);
    const now = new Date('2025-01-06T12:00:00Z');
    const [occ] = computeDue(sched, now);
    sq.createOccurrences([occ]);

    const updated = sq.updateStatus(occ.id, 'offered');
    expect(updated.status).toBe('offered');

    const updated2 = sq.updateStatus(occ.id, 'granted', {
      grantedAt: nowIso(),
      grantId: uuidv4(),
    });
    expect(updated2.status).toBe('granted');
    expect(updated2.grant_id).toBeTruthy();

    const updated3 = sq.updateStatus(occ.id, 'executing');
    expect(updated3.status).toBe('executing');

    const updated4 = sq.updateStatus(occ.id, 'completed', { completedAt: nowIso() });
    expect(updated4.status).toBe('completed');
    expect(updated4.completed_at).toBeTruthy();
  });

  it('getByStatus filters correctly', () => {
    const sched = makeSchedule({
      nextFireAt: '2025-01-06T09:30:00Z',
      createdAt: '2025-01-06T00:00:00Z',
    });
    sq.create(sched);
    const now = new Date('2025-01-06T12:00:00Z');
    const occurrences = computeDue(sched, now);
    sq.createOccurrences(occurrences);

    const pending = sq.getByStatus('pending');
    expect(pending.length).toBe(occurrences.length);
    expect(pending.every(o => o.status === 'pending')).toBe(true);
  });

  // WMM-20261014-04 §7 step 1: rependSkipped — the callback «Выполнить»
  // query. Conditional UPDATE = atomic idempotency; fresh times are
  // load-bearing (a re-pended occurrence with the OLD planned_start_at
  // would be re-classified as overdue by the next missed tick).
  it('rependSkipped: skipped occurrence → pending with fresh times and attempt+1', () => {
    const sched = makeSchedule({
      nextFireAt: '2025-01-06T09:30:00Z',
      createdAt: '2025-01-06T00:00:00Z',
    });
    sq.create(sched);
    const [occ] = computeDue(sched, new Date('2025-01-06T12:00:00Z'));
    sq.createOccurrences([occ]);
    sq.updateStatus(occ.id, 'skipped');
    expect(sq.getOccurrence(occ.id).status).toBe('skipped');

    const atIso = new Date().toISOString();
    const res = sq.rependSkipped(occ.id, atIso);
    expect(res.changes).toBe(1);
    const after = res.occurrence;
    expect(after.status).toBe('pending');
    expect(after.planned_start_at).toBe(atIso);
    expect(after.scheduled_for).toBe(atIso);
    expect(after.attempt_count).toBe(2); // updateStatus bump + repend bump
    expect(after.run_id).toBeNull();
    // The re-pended row passes the missed classifier (fresh time is
    // load-bearing: the classifier would skip it again on the old time).
    const { classifyOverdue } = require('../../src/scheduler/scheduler-v1.js');
    const { skip } = classifyOverdue([after], 'skip', new Date());
    expect(skip).toEqual([]);
  });

  it('rependSkipped: second call on the now-pending row is a no-op (changes 0, row untouched)', () => {
    const sched = makeSchedule({
      nextFireAt: '2025-01-06T09:30:00Z',
      createdAt: '2025-01-06T00:00:00Z',
    });
    sq.create(sched);
    const [occ] = computeDue(sched, new Date('2025-01-06T12:00:00Z'));
    sq.createOccurrences([occ]);
    sq.updateStatus(occ.id, 'skipped');

    const first = sq.rependSkipped(occ.id, '2025-01-07T08:00:00Z');
    expect(first.changes).toBe(1);
    const second = sq.rependSkipped(occ.id, '2025-01-07T09:00:00Z');
    expect(second.changes).toBe(0);
    // Double-tap must not move the times or bump the attempt again.
    expect(second.occurrence.planned_start_at).toBe('2025-01-07T08:00:00Z');
    expect(second.occurrence.scheduled_for).toBe('2025-01-07T08:00:00Z');
    expect(second.occurrence.attempt_count).toBe(2); // unchanged by the second call
    expect(second.occurrence.status).toBe('pending');
  });

  it('rependSkipped: only skipped rows move (pending/terminal states untouched, changes 0)', () => {
    const sched = makeSchedule({
      nextFireAt: '2025-01-06T09:30:00Z',
      createdAt: '2025-01-06T00:00:00Z',
    });
    sq.create(sched);
    const [occ] = computeDue(sched, new Date('2025-01-06T12:00:00Z'));
    sq.createOccurrences([occ]);
    // pending — not overdue-marked
    expect(sq.rependSkipped(occ.id, '2025-01-07T08:00:00Z').changes).toBe(0);
    expect(sq.getOccurrence(occ.id).status).toBe('pending');
    // terminal with a run — must never be resurrected
    sq.updateStatus(occ.id, 'skipped');
    sq.rependSkipped(occ.id, '2025-01-07T08:00:00Z');
    db.prepare('UPDATE automation_schedule_occurrences_v1 SET run_id = ? WHERE id = ?').run(uuidv4(), occ.id);
    sq.updateStatus(occ.id, 'completed', { runId: uuidv4(), completedAt: nowIso() });
    expect(sq.rependSkipped(occ.id, '2025-01-07T08:00:00Z').changes).toBe(0);
    expect(sq.getOccurrence(occ.id).status).toBe('completed');
    // unknown id — changes 0, occurrence null
    expect(sq.rependSkipped(uuidv4(), '2025-01-07T08:00:00Z')).toEqual({ changes: 0, occurrence: null });
  });

  it('countByStatus returns aggregate map', () => {
    const sched = makeSchedule({
      nextFireAt: '2025-01-06T09:30:00Z',
      createdAt: '2025-01-06T00:00:00Z',
    });
    sq.create(sched);
    const now = new Date('2025-01-06T12:00:00Z');
    const occurrences = computeDue(sched, now);
    sq.createOccurrences(occurrences);

    const counts = sq.countByStatus();
    expect(counts.pending).toBe(occurrences.length);
    expect(counts.offered).toBeUndefined();
  });

  it('getActiveSchedules returns only active schedules with due nextFireAt', () => {
    const active = makeSchedule({ nextFireAt: '2025-01-05T00:00:00Z' });
    const inactive = makeSchedule({ isActive: 0, nextFireAt: '2025-01-05T00:00:00Z' });
    const futuredue = makeSchedule({ nextFireAt: '2025-12-31T00:00:00Z' });
    sq.create(active);
    sq.create(inactive);
    sq.create(futuredue);

    const actives = sq.getActiveSchedules('2025-06-01T00:00:00Z');
    const ids = actives.map(s => s.id);
    expect(ids).toContain(active.id);
    expect(ids).not.toContain(inactive.id);
    expect(ids).not.toContain(futuredue.id);
  });

  it('non-terminal states are correct', () => {
    const { SCHEDULE_OCCURRENCE_NON_TERMINAL, SCHEDULE_OCCURRENCE_TERMINAL, SCHEDULE_OCCURRENCE_STATES } = require('../../src/scheduler/scheduler-v1.js');
    expect(SCHEDULE_OCCURRENCE_NON_TERMINAL).toContain('pending');
    expect(SCHEDULE_OCCURRENCE_NON_TERMINAL).toContain('granted');
    expect(SCHEDULE_OCCURRENCE_TERMINAL).toContain('completed');
    expect(SCHEDULE_OCCURRENCE_TERMINAL).toContain('failed');
    // WMM-20261014-03: skipped joins as the 8th state — terminal, never offered.
    expect(SCHEDULE_OCCURRENCE_STATES).toHaveLength(8);
    expect(SCHEDULE_OCCURRENCE_TERMINAL).toContain('skipped');
  });
});
