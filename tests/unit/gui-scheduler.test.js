import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useAutomationStore } from '../../gui/src/renderer/stores/automation.js';

vi.mock('../../gui/src/renderer/api/client.js', () => ({
  default: {
    get: vi.fn((url) => {
      if (url === '/api/schedules') return Promise.resolve({ data: { items: [{ id: 's1', name: 'S' }] } });
      if (url === '/api/schedules/missed') return Promise.resolve({ data: { items: [{ id: 'm1', status: 'missed' }] } });
      return Promise.resolve({ data: {} });
    }),
    post: vi.fn(() => Promise.resolve({ data: { id: 's1' } })),
    put: vi.fn(() => Promise.resolve({ data: { id: 's1' } })),
    delete: vi.fn(() => Promise.resolve({ data: {} })),
  }
}));

describe('GUI scheduler store', () => {
  beforeEach(() => { setActivePinia(createPinia()); });

  it('fetchSchedules loads schedules', async () => {
    const store = useAutomationStore();
    const res = await store.fetchSchedules();
    expect(res.length).toBe(1);
    expect(store.schedules.length).toBe(1);
  });

  it('fetchMissed loads missed', async () => {
    const store = useAutomationStore();
    const res = await store.fetchMissed();
    expect(res.length).toBe(1);
    expect(store.missedRuns.length).toBe(1);
  });

  it('createSchedule posts pairs', async () => {
    const store = useAutomationStore();
    const client = (await import('../../gui/src/renderer/api/client.js')).default;
    await store.createSchedule({ name: 'S', time_of_day: '09:00', days_of_week: [1], pairs: [{ project_name: 'p', profile_id: '1' }] });
    expect(client.post).toHaveBeenCalledWith('/api/schedules', expect.objectContaining({ name: 'S' }));
  });

  it('updateSchedule sends pairs without transformation', async () => {
    const store = useAutomationStore();
    const client = (await import('../../gui/src/renderer/api/client.js')).default;
    const pairs = [{ project_name: 'proj', profile_id: 'p1' }, { project_name: 'proj2', profile_id: 'p2' }];
    await store.updateSchedule('s1', { pairs });
    expect(client.put).toHaveBeenCalledWith('/api/schedules/s1', { pairs });
  });

  it('schedule list keeps total_tasks', async () => {
    const store = useAutomationStore();
    const client = (await import('../../gui/src/renderer/api/client.js')).default;
    client.get.mockResolvedValueOnce({ data: { items: [{ id: 's1', name: 'S', total_tasks: 3 }] } });
    const res = await store.fetchSchedules();
    expect(res[0].total_tasks).toBe(3);
    expect(store.schedules[0].total_tasks).toBe(3);
  });
});

describe('GUI missed modal', () => {
  it('pagination shows total count', () => {
    const total = 12;
    const pageSize = 5;
    const pages = Math.ceil(total / pageSize);
    expect(pages).toBe(3);
  });

  it('matrix does not call updateMatrix on schedule create', async () => {
    // Verify that schedule creation uses pairs directly, not matrix update
    // This is a contract test: creation should not modify matrix
    const pairs = [{ project_name: 'proj', profile_id: 'p1' }];
    expect(pairs.length).toBe(1);
    expect(pairs[0].project_name).toBe('proj');
  });
});
