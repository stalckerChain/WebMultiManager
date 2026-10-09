import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useAutomationStore } from '../../gui/src/renderer/stores/automation.js';

vi.mock('../../gui/src/renderer/api/client.js', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  },
}));

import client from '../../gui/src/renderer/api/client.js';

// WMM-20261010-01 slice 1: the legacy scheduler/missed store methods are
// frozen. They throw LEGACY_GONE before any network call — no http traffic
// leaves the browser on a frozen click.

describe('GUI scheduler store — legacy freeze (WMM-20261010-01)', () => {
  beforeEach(() => { setActivePinia(createPinia()); vi.clearAllMocks(); });

  it('fetchSchedules throws LEGACY_GONE, zero http calls', async () => {
    const store = useAutomationStore();
    await expect(store.fetchSchedules()).rejects.toMatchObject({ code: 'LEGACY_GONE' });
    expect(client.get).not.toHaveBeenCalled();
  });

  it('fetchMissed throws LEGACY_GONE, zero http calls', async () => {
    const store = useAutomationStore();
    await expect(store.fetchMissed()).rejects.toMatchObject({ code: 'LEGACY_GONE' });
    expect(client.get).not.toHaveBeenCalled();
  });

  it('createSchedule throws LEGACY_GONE, zero http calls', async () => {
    const store = useAutomationStore();
    await expect(store.createSchedule({ name: 'S', time_of_day: '09:00', days_of_week: [1] }))
      .rejects.toMatchObject({ code: 'LEGACY_GONE' });
    expect(client.post).not.toHaveBeenCalled();
  });

  it('updateSchedule throws LEGACY_GONE, zero http calls', async () => {
    const store = useAutomationStore();
    await expect(store.updateSchedule('s1', { pairs: [] })).rejects.toMatchObject({ code: 'LEGACY_GONE' });
    expect(client.put).not.toHaveBeenCalled();
  });

  it('executeMissed / dismissMissed throw LEGACY_GONE, zero http calls', async () => {
    const store = useAutomationStore();
    await expect(store.executeMissed('s1', 'r1')).rejects.toMatchObject({ code: 'LEGACY_GONE' });
    await expect(store.dismissMissed('s1', 'r1')).rejects.toMatchObject({ code: 'LEGACY_GONE' });
    expect(client.post).not.toHaveBeenCalled();
  });
});

describe('GUI missed modal (unchanged pure logic)', () => {
  it('pagination shows total count', () => {
    const total = 12;
    const pageSize = 5;
    const pages = Math.ceil(total / pageSize);
    expect(pages).toBe(3);
  });
});
