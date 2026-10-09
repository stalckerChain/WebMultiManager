import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

vi.mock('../../gui/src/renderer/api/client.js', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
  },
}));

import client from '../../gui/src/renderer/api/client.js';
import { useAutomationStore } from '../../gui/src/renderer/stores/automation.js';

// WMM-20261010-01 slice 1: the legacy automation store is frozen. Every
// method throws LEGACY_GONE before any network call — a frozen click must
// not reach the (now 410) API silently. These tests assert the throw and
// that zero http calls are made.

describe('automation store — legacy freeze (WMM-20261010-01)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  const LEGACY_METHODS = [
    ['fetchMatrix', []],
    ['updateMatrix', [[]]],
    ['createRun', [{ name: 'x' }]],
    ['fetchRuns', [1, 20]],
    ['fetchRun', ['run-001']],
    ['startRun', ['run-001']],
    ['cancelRun', ['run-001']],
    ['retryRun', ['run-001', {}]],
    ['duplicateRun', ['run-001', {}]],
    ['fetchProjects', []],
    ['syncProjects', []],
    ['deleteProject', ['concrete']],
    ['updateProject', ['concrete', {}]],
    ['fetchSchedules', []],
    ['createSchedule', [{}]],
    ['updateSchedule', ['s1', {}]],
    ['deleteSchedule', ['s1']],
    ['fetchMissed', []],
    ['executeMissed', ['s1', 'r1']],
    ['dismissMissed', ['s1', 'r1']],
  ];

  for (const [method, args] of LEGACY_METHODS) {
    it(`${method}() throws LEGACY_GONE and makes zero http calls`, async () => {
      const store = useAutomationStore();
      await expect(store[method](...args)).rejects.toMatchObject({ code: 'LEGACY_GONE' });
      expect(client.get).not.toHaveBeenCalled();
      expect(client.post).not.toHaveBeenCalled();
      expect(client.put).not.toHaveBeenCalled();
    });
  }

  it('the frozen error carries a stable code and a human message', async () => {
    const store = useAutomationStore();
    await expect(store.createRun({})).rejects.toThrow(/LEGACY_GONE/);
    try {
      await store.createRun({});
    } catch (err) {
      expect(err.code).toBe('LEGACY_GONE');
      expect(typeof err.message).toBe('string');
    }
  });
});
