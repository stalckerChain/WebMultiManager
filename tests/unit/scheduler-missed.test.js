import { describe, it, expect } from 'vitest';

/**
 * WMM-20261014-03 §7 step 5: engine-level unit tests for the missed
 * classifier. Pure function — no DB. Covers skip / run_once / grace
 * boundary (59s stays, 61s classifies) / idempotency-of-shape.
 */

const { classifyOverdue, MISSED_GRACE_MS } = require('../../src/scheduler/scheduler-v1.js');

const NOW = new Date('2025-01-01T12:00:00Z');

function occ(id, plannedStartAt, extra = {}) {
  return { id, planned_start_at: plannedStartAt, scheduled_for: plannedStartAt, ...extra };
}

function ids(list) {
  return list.map((o) => o.id);
}

describe('classifyOverdue — missed policy (WMM-20261014-03)', () => {
  it('MISSED_GRACE_MS is 60s (4x the 15s tick cadence)', () => {
    expect(MISSED_GRACE_MS).toBe(60000);
  });

  it('grace boundary: 59s-old stays pending, 61s-old is overdue', () => {
    const nowMs = NOW.getTime();
    const at59 = new Date(nowMs - 59000).toISOString();
    const at61 = new Date(nowMs - 61000).toISOString();
    const occurrences = [occ('a', at59), occ('b', at61)];
    const { keep, skip } = classifyOverdue(occurrences, 'skip', NOW);
    expect(ids(keep)).toEqual(['a']);
    expect(ids(skip)).toEqual(['b']);
  });

  it('exactly at the grace cutoff (60s) is NOT overdue (strictly older)', () => {
    const at60 = new Date(NOW.getTime() - 60000).toISOString();
    const { keep, skip } = classifyOverdue([occ('a', at60)], 'skip', NOW);
    expect(ids(keep)).toEqual(['a']);
    expect(ids(skip)).toEqual([]);
  });

  it('skip policy: every overdue occurrence is skipped, none kept', () => {
    const occurrences = [
      occ('a', new Date(NOW.getTime() - 100000).toISOString()),
      occ('b', new Date(NOW.getTime() - 200000).toISOString()),
      occ('c', new Date(NOW.getTime() - 300000).toISOString()),
    ];
    const { keep, skip } = classifyOverdue(occurrences, 'skip', NOW);
    expect(keep).toEqual([]);
    expect(ids(skip)).toEqual(['c', 'b', 'a']); // sorted oldest first
  });

  it('run_once policy: exactly the OLDEST overdue stays pending, rest skipped', () => {
    const occurrences = [
      occ('a', new Date(NOW.getTime() - 100000).toISOString()),
      occ('b', new Date(NOW.getTime() - 200000).toISOString()),
      occ('c', new Date(NOW.getTime() - 300000).toISOString()),
    ];
    const { keep, skip } = classifyOverdue(occurrences, 'run_once', NOW);
    expect(ids(keep)).toEqual(['c']); // oldest = earliest planned_start
    expect(ids(skip)).toEqual(['b', 'a']);
  });

  it('run_once with a single overdue: it is kept, nothing skipped', () => {
    const occurrences = [occ('only', new Date(NOW.getTime() - 90000).toISOString())];
    const { keep, skip } = classifyOverdue(occurrences, 'run_once', NOW);
    expect(ids(keep)).toEqual(['only']);
    expect(skip).toEqual([]);
  });

  it('run_once keeps only pending overdue, skips the rest (fresh + old mixed)', () => {
    const occurrences = [
      occ('fresh', new Date(NOW.getTime() - 30000).toISOString()),
      occ('old1', new Date(NOW.getTime() - 120000).toISOString()),
      occ('old2', new Date(NOW.getTime() - 240000).toISOString()),
    ];
    const { keep, skip } = classifyOverdue(occurrences, 'run_once', NOW);
    // keep returns ALL non-skipped: fresh stays + oldest overdue stays.
    expect(ids(keep).sort()).toEqual(['fresh', 'old2']);
    expect(ids(skip)).toEqual(['old1']);
  });

  it('nothing overdue: everything kept, nothing skipped (healthy tick)', () => {
    const occurrences = [
      occ('a', new Date(NOW.getTime() - 5000).toISOString()),
      occ('b', new Date(NOW.getTime() - 30000).toISOString()),
    ];
    for (const policy of ['skip', 'run_once']) {
      const { keep, skip } = classifyOverdue(occurrences, policy, NOW);
      expect(keep.length).toBe(2);
      expect(skip).toEqual([]);
    }
  });

  it('idempotent shape: classifying an already-skipped-free pending set twice yields the same split', () => {
    const occurrences = [
      occ('a', new Date(NOW.getTime() - 100000).toISOString()),
      occ('b', new Date(NOW.getTime() - 200000).toISOString()),
    ];
    const first = classifyOverdue(occurrences, 'skip', NOW);
    // Apply the result (drop skipped), re-classify the kept set.
    const second = classifyOverdue(first.keep, 'skip', NOW);
    expect(second.keep).toEqual([]);
    expect(second.skip).toEqual([]);
  });

  it('unknown policy defaults to skip behaviour (defensive: pre-slice rows)', () => {
    const occurrences = [occ('a', new Date(NOW.getTime() - 90000).toISOString())];
    const { keep, skip } = classifyOverdue(occurrences, 'nonsense', NOW);
    expect(keep).toEqual([]);
    expect(ids(skip)).toEqual(['a']);
  });

  it('accepts camelCase row shape (plannedStartAt)', () => {
    const occurrences = [{ id: 'a', plannedStartAt: new Date(NOW.getTime() - 90000).toISOString() }];
    const { skip } = classifyOverdue(occurrences, 'skip', NOW);
    expect(ids(skip)).toEqual(['a']);
  });

  it('empty input is safe', () => {
    const { keep, skip } = classifyOverdue([], 'skip', NOW);
    expect(keep).toEqual([]);
    expect(skip).toEqual([]);
  });
});
