import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// Store contract: exact v1 paths/methods/bodies, DTOs without secrets.
vi.mock('../../gui/src/renderer/api/client.js', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}));

import client from '../../gui/src/renderer/api/client.js';
const { useSchedulesStore } = await import('../../gui/src/renderer/stores/schedules.js');

const SCHED = {
  id: '11111111-1111-4111-8111-111111111111',
  projectName: 'projA',
  profileId: '22222222-2222-4222-8222-222222222222',
  timeOfDay: '09:30',
  daysOfWeek: [1, 3, 5],
  timezone: 'UTC',
  isActive: true,
  nextFireAt: null,
  lastFireAt: null,
  createdAt: '2026-10-07T00:00:00.000Z',
  updatedAt: '2026-10-07T00:00:00.000Z',
};

describe('Schedules store contract (WMM-20261007-02)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('fetchSchedules GETs the v1 list and stores items', async () => {
    client.get.mockResolvedValue({ data: { items: [SCHED] } });
    const store = useSchedulesStore();
    const items = await store.fetchSchedules();
    expect(client.get).toHaveBeenCalledWith('/api/v1/schedules');
    expect(items).toHaveLength(1);
    expect(store.schedules[0].id).toBe(SCHED.id);
  });

  it('createSchedule POSTs the v1 body and refreshes', async () => {
    client.post.mockResolvedValue({ data: SCHED });
    client.get.mockResolvedValue({ data: { items: [SCHED] } });
    const store = useSchedulesStore();
    const created = await store.createSchedule({
      projectName: 'projA',
      profileId: SCHED.profileId,
      timeOfDay: '09:30',
      daysOfWeek: [1, 3, 5],
      timezone: 'UTC',
      isActive: true,
      missedPolicy: 'skip',
    });
    expect(client.post).toHaveBeenCalledWith('/api/v1/schedules', {
      projectName: 'projA',
      profileId: SCHED.profileId,
      timeOfDay: '09:30',
      daysOfWeek: [1, 3, 5],
      timezone: 'UTC',
      isActive: true,
      missedPolicy: 'skip',
    });
    expect(created.id).toBe(SCHED.id);
    expect(client.get).toHaveBeenCalledWith('/api/v1/schedules');
  });

  it('createSchedule cron mode sends cronExpr only, no weekly fields (WMM-20261011-02)', async () => {
    client.post.mockResolvedValue({ data: { ...SCHED, cronExpr: '30 9 * * 1-5' } });
    client.get.mockResolvedValue({ data: { items: [SCHED] } });
    const store = useSchedulesStore();
    await store.createSchedule({
      projectName: 'projA',
      profileId: SCHED.profileId,
      cronExpr: '30 9 * * 1-5',
      timezone: 'Europe/Berlin',
      isActive: true,
    });
    expect(client.post).toHaveBeenCalledWith('/api/v1/schedules', {
      projectName: 'projA',
      profileId: SCHED.profileId,
      cronExpr: '30 9 * * 1-5',
      timezone: 'Europe/Berlin',
      isActive: true,
    });
  });

  it('previewSchedule POSTs cron body to /schedules/preview and returns fires (WMM-20261011-02)', async () => {
    client.post.mockResolvedValue({ data: { fires: ['2026-10-12T07:30:00.000Z'], truncated: true } });
    const store = useSchedulesStore();
    const res = await store.previewSchedule({ cronExpr: '30 9 * * 1-5', timezone: 'Europe/Berlin' });
    expect(client.post).toHaveBeenCalledWith('/api/v1/schedules/preview', {
      cronExpr: '30 9 * * 1-5',
      timezone: 'Europe/Berlin',
    });
    expect(res.fires).toHaveLength(1);
  });

  it('previewSchedule weekly mode sends timeOfDay/daysOfWeek', async () => {
    client.post.mockResolvedValue({ data: { fires: [], truncated: false } });
    const store = useSchedulesStore();
    await store.previewSchedule({ timeOfDay: '08:15', daysOfWeek: [2, 4], timezone: 'UTC' });
    expect(client.post).toHaveBeenCalledWith('/api/v1/schedules/preview', {
      timeOfDay: '08:15',
      daysOfWeek: [2, 4],
      timezone: 'UTC',
    });
  });

  it('patchSchedule PATCHes by id and deleteSchedule DELETEs by id', async () => {
    client.patch.mockResolvedValue({ data: { ...SCHED, isActive: false } });
    client.get.mockResolvedValue({ data: { items: [] } });
    const store = useSchedulesStore();
    await store.patchSchedule(SCHED.id, { isActive: false });
    expect(client.patch).toHaveBeenCalledWith(`/api/v1/schedules/${SCHED.id}`, { isActive: false });
    await store.deleteSchedule(SCHED.id);
    expect(client.delete).toHaveBeenCalledWith(`/api/v1/schedules/${SCHED.id}`);
  });

  it('occurrences: list, run-now posts empty body, cancel posts empty body', async () => {
    const occ = { id: SCHED.id, scheduleId: SCHED.id, status: 'pending' };
    client.get.mockResolvedValue({ data: { items: [occ] } });
    client.post.mockResolvedValue({ data: occ });
    const store = useSchedulesStore();
    await store.fetchOccurrences(SCHED.id);
    expect(client.get).toHaveBeenCalledWith(`/api/v1/schedules/${SCHED.id}/occurrences`);
    expect(store.occurrences).toHaveLength(1);
    await store.runNow(SCHED.id);
    expect(client.post).toHaveBeenCalledWith(`/api/v1/schedules/${SCHED.id}/run-now`, {});
    await store.cancelOccurrence(occ.id);
    expect(client.post).toHaveBeenCalledWith(`/api/v1/occurrences/${occ.id}/cancel`, {});
  });

  it('stored DTOs carry no secrets, paths, ports or argv', async () => {
    client.get.mockResolvedValue({ data: { items: [SCHED] } });
    const store = useSchedulesStore();
    await store.fetchSchedules();
    const text = JSON.stringify(store.schedules);
    expect(text).not.toMatch(/password|secret|token|argv|cdp|ws:\/\//i);
  });

  it('fetchOccCounts aggregates per-schedule dispatch stages (WMM-20261009-01)', async () => {
    const schedB = { ...SCHED, id: '33333333-3333-4333-8333-333333333333' };
    client.get.mockImplementation((url) => {
      if (url === '/api/v1/schedules') return Promise.resolve({ data: { items: [SCHED, schedB] } });
      if (url === `/api/v1/schedules/${SCHED.id}/occurrences`) {
        return Promise.resolve({ data: { items: [
          { id: 'o1', status: 'pending' },
          { id: 'o2', status: 'offered' },
          { id: 'o3', status: 'granted', grantId: 'g1', grantedAt: '2026-10-09T00:01:00.000Z' },
          { id: 'o4', status: 'bogus' },
        ] } });
      }
      return Promise.resolve({ data: { items: [{ id: 'o5', status: 'completed', runId: 'r1' }] } });
    });
    const store = useSchedulesStore();
    await store.fetchSchedules();
    const counts = await store.fetchOccCounts();
    expect(counts[SCHED.id]).toEqual({
      pending: 1, offered: 1, granted: 1, executing: 0, completed: 0, failed: 0, cancelled: 0, skipped: 0,
    });
    expect(counts[schedB.id].completed).toBe(1);
  });

  it('fetchOccCounts tolerates one failing schedule (WMM-20261009-01)', async () => {
    const err = new Error('runtime not ready');
    err.code = 'RUNTIME_NOT_READY';
    client.get.mockImplementation((url) => {
      if (url === '/api/v1/schedules') return Promise.resolve({ data: { items: [SCHED] } });
      return Promise.reject(err);
    });
    const store = useSchedulesStore();
    await store.fetchSchedules();
    const counts = await store.fetchOccCounts();
    expect(counts).toEqual({});
  });

  // WMM-20261014-03: patchSchedule passes missedPolicy through (edit modal).
  it('patchSchedule passes missedPolicy through (WMM-20261014-03)', async () => {
    client.patch.mockResolvedValue({ data: { ...SCHED, missedPolicy: 'run_once' } });
    client.get.mockResolvedValue({ data: { items: [] } });
    const store = useSchedulesStore();
    await store.patchSchedule(SCHED.id, { isActive: true, missedPolicy: 'run_once' });
    expect(client.patch).toHaveBeenCalledWith(`/api/v1/schedules/${SCHED.id}`, { isActive: true, missedPolicy: 'run_once' });
  });

  // WMM-20261014-03: i18n keys for the missed-policy select and the skipped
  // badge exist in all three product languages.
  it('missed-policy + skipped i18n keys exist in ru/en/zh (WMM-20261014-03)', async () => {
    const root = resolve(import.meta.dirname ?? '.', '../..');
    for (const lang of ['ru', 'en', 'zh']) {
      const dict = JSON.parse(readFileSync(resolve(root, `gui/src/renderer/i18n/${lang}.json`), 'utf-8'));
      expect(typeof dict.schedules.missedPolicy).toBe('string');
      expect(typeof dict.schedules.missedSkip).toBe('string');
      expect(typeof dict.schedules.missedRunOnce).toBe('string');
      expect(typeof dict.schedules.stSkipped).toBe('string');
    }
  });
});
