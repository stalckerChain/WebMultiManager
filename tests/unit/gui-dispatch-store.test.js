import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

// Dispatch store contract (WMM-20261009-02): exact paths, safe DTO mapping.
vi.mock('../../gui/src/renderer/api/client.js', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}));

import client from '../../gui/src/renderer/api/client.js';
const { useDispatchStore } = await import('../../gui/src/renderer/stores/dispatch.js');
const { useAdminUsersStore } = await import('../../gui/src/renderer/stores/admin-users.js');

const STATUS = {
  grants: [{ grantId: 'aaaa1111-2222-4333-8444-555555555555', offerId: 'o1', profileId: 'p1', holdUntil: '2026-10-09T00:15:00.000Z', issuedAt: '2026-10-09T00:00:00.000Z' }],
  heartbeat: { state: 'running', updatedAt: '2026-10-09T00:01:00.000Z', alive: true },
  slots: { used: 1, max: 2 },
  paused: false,
  limits: { manualLimit: 1, scheduledLimit: 1 },
};

describe('Dispatch store contract (WMM-20261009-02)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('fetchStatus GETs /api/v1/dispatch/status and stores the DTO', async () => {
    client.get.mockResolvedValue({ data: STATUS });
    const store = useDispatchStore();
    const data = await store.fetchStatus();
    expect(client.get).toHaveBeenCalledWith('/api/v1/dispatch/status');
    expect(data.slots).toEqual({ used: 1, max: 2 });
    expect(store.grantFor(STATUS.grants[0].grantId).holdUntil).toBe('2026-10-09T00:15:00.000Z');
    expect(store.grantFor('missing')).toBeNull();
  });

  it('stored status carries no secrets, paths, ports or container names', async () => {
    client.get.mockResolvedValue({ data: STATUS });
    const store = useDispatchStore();
    await store.fetchStatus();
    const text = JSON.stringify(store.status);
    expect(text).not.toMatch(/password|secret|token|socket|\/var\/|\/run\/|\.sock|webmm-runtime-/i);
  });

  it('admin fetchDispatch keeps runners liveness in store', async () => {
    const payload = { maxConcurrentRuntimes: 2, runners: [{ login: 'alice', state: 'idle', updatedAt: '2026-10-09T00:00:00.000Z', alive: false, activeGrants: 0 }] };
    client.get.mockResolvedValue({ data: payload });
    const store = useAdminUsersStore();
    const data = await store.fetchDispatch();
    expect(client.get).toHaveBeenCalledWith('/api/v1/operator/dispatch');
    expect(data.runners).toHaveLength(1);
    expect(store.dispatch.runners[0].login).toBe('alice');
  });
});
