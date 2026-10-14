import { describe, it, expect } from 'vitest';
import { OCC_STATUSES, occStatusMeta, shortId, emptyOccCounts, formatHold } from '../../gui/src/renderer/utils/schedule-status.js';

// Grant-indicator presentation matrix (WMM-20261009-01): every arbiter stage
// from occDto must map to a distinct badge; unknown values degrade gracefully.
// WMM-20261014-03: `skipped` joins as the 8th status (missed occurrences) —
// plain default color (a deliberate non-run, not an error), so color
// distinctness no longer holds for it (shares 'default' with pending/unknown
// by design — the badge text, not the color, carries the meaning).
describe('schedule-status matrix (WMM-20261009-01)', () => {
  it('covers all 8 occurrence statuses with labels', async () => {
    expect(OCC_STATUSES).toEqual(['pending', 'offered', 'granted', 'executing', 'completed', 'failed', 'cancelled', 'skipped']);
    for (const s of OCC_STATUSES) {
      const meta = occStatusMeta(s);
      expect(meta.label).toMatch(/^schedules\.st[A-Z]/);
    }
    // The 7 arbiter stages keep distinct colors (regression guard for 09-01).
    const arbiterColors = new Set(OCC_STATUSES.filter((s) => s !== 'skipped').map((s) => occStatusMeta(s).color));
    expect(arbiterColors.size).toBe(7);
  });

  it('maps each status to its label key', async () => {
    expect(occStatusMeta('pending')).toEqual({ color: 'default', label: 'schedules.stPending' });
    expect(occStatusMeta('offered')).toEqual({ color: 'blue', label: 'schedules.stOffered' });
    expect(occStatusMeta('granted')).toEqual({ color: 'cyan', label: 'schedules.stGranted' });
    expect(occStatusMeta('executing')).toEqual({ color: 'processing', label: 'schedules.stExecuting' });
    expect(occStatusMeta('completed')).toEqual({ color: 'success', label: 'schedules.stCompleted' });
    expect(occStatusMeta('failed')).toEqual({ color: 'error', label: 'schedules.stFailed' });
    expect(occStatusMeta('cancelled')).toEqual({ color: 'warning', label: 'schedules.stCancelled' });
    expect(occStatusMeta('skipped')).toEqual({ color: 'default', label: 'schedules.stSkipped' });
  });

  it('falls back for unknown/empty statuses', async () => {
    for (const bad of [undefined, null, '', 'bogus', 'GRANTED']) {
      expect(occStatusMeta(bad)).toEqual({ color: 'default', label: 'schedules.stUnknown' });
    }
  });

  it('shortId truncates long ids and dashes empties', async () => {
    expect(shortId('abbb9b12-337f-4224-9651-ad909eb3d2eb')).toBe('abbb9b12…');
    expect(shortId('short')).toBe('short');
    expect(shortId('12345678')).toBe('12345678');
    for (const bad of [undefined, null, '', 42]) {
      expect(shortId(bad)).toBe('—');
    }
  });

  it('emptyOccCounts starts all eight stages at zero', async () => {
    expect(emptyOccCounts()).toEqual({
      pending: 0, offered: 0, granted: 0, executing: 0, completed: 0, failed: 0, cancelled: 0, skipped: 0,
    });
  });

  it('formatHold counts down a future hold and flags a passed one (WMM-20261009-02)', async () => {
    const now = Date.parse('2026-10-09T00:00:00.000Z');
    expect(formatHold('2026-10-09T00:12:28.000Z', now)).toEqual({ ok: true, passed: false, mm: '12', ss: '28', left: 748 });
    expect(formatHold('2026-10-09T00:00:00.000Z', now)).toEqual({ ok: true, passed: false, mm: '00', ss: '00', left: 0 });
    expect(formatHold('2026-10-08T23:59:00.000Z', now).passed).toBe(true);
    expect(formatHold('bogus', now)).toEqual({ ok: false, passed: false, mm: '—', ss: '—', left: 0 });
    expect(formatHold(undefined, now).ok).toBe(false);
  });

  it('grant-indicator DTO sample carries no secrets, paths, ports or argv', async () => {
    const sample = {
      id: 'occ-1', scheduleId: 'sched-1', projectName: 'projA',
      profileId: '22222222-2222-4222-8222-222222222222', status: 'granted',
      plannedStartAt: '2026-10-09T00:00:00.000Z', scheduledFor: '2026-10-09 00:00 UTC',
      grantId: 'grant-9f8e7d6c', grantedAt: '2026-10-09T00:01:00.000Z',
      runId: 'run-1234', attemptCount: 1, errorCode: null,
    };
    const text = JSON.stringify(sample);
    expect(text).not.toMatch(/password|secret|token|argv|cdp|ws:\/\/|\/home\/|\/data\/|:\d{4,5}/i);
    expect(occStatusMeta(sample.status).label).toBe('schedules.stGranted');
  });
});
