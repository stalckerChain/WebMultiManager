import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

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
});
