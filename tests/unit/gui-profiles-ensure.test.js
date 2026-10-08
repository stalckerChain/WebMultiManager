import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

// Store contract (WMM-20261007-04): self-service POST /api/v1/runtime/ensure
// plus GET /api/v1/runtime polling until the registry reports running.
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
const { useProfilesStore } = await import('../../gui/src/renderer/stores/profiles.js');

describe('Profiles ensureRuntime contract (WMM-20261007-04)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('ensureRuntime POSTs /api/v1/runtime/ensure with empty body and 70s timeout', async () => {
    client.post.mockResolvedValue({ data: { state: 'running' } });
    const store = useProfilesStore();
    store.runtimeNotReady = true;
    const data = await store.ensureRuntime();
    expect(client.post).toHaveBeenCalledWith('/api/v1/runtime/ensure', {}, { timeout: 70000 });
    expect(data).toEqual({ state: 'running' });
    expect(store.runtimeNotReady).toBe(false);
  });

  it('ensure outcome starting keeps the flag until GET reports running', async () => {
    client.post.mockResolvedValue({ data: { state: 'starting' } });
    client.get.mockResolvedValue({ data: { state: 'starting' } });
    const store = useProfilesStore();
    store.runtimeNotReady = true;
    await store.ensureRuntime();
    expect(store.runtimeNotReady).toBe(true);
    await store.getRuntimeState();
    expect(client.get).toHaveBeenCalledWith('/api/v1/runtime');
    expect(store.runtimeNotReady).toBe(true);
  });

  it('waitForRuntimeRunning polls GET until running and clears the flag', async () => {
    client.get
      .mockResolvedValueOnce({ data: { state: 'starting' } })
      .mockResolvedValueOnce({ data: { state: 'running' } });
    const store = useProfilesStore();
    store.runtimeNotReady = true;
    const last = await store.waitForRuntimeRunning({ attempts: 5, intervalMs: 1 });
    expect(last).toEqual({ state: 'running' });
    expect(client.get).toHaveBeenCalledTimes(2);
    expect(store.runtimeNotReady).toBe(false);
  });

  it('FAIL keeps the runtimeNotReady flag (banner stays)', async () => {
    const err = new Error('Runtime provisioning failed');
    err.code = 'RUNTIME_CONFLICT';
    err.status = 409;
    client.post.mockRejectedValue(err);
    const store = useProfilesStore();
    store.runtimeNotReady = true;
    await expect(store.ensureRuntime()).rejects.toThrow('Runtime provisioning failed');
    expect(store.runtimeNotReady).toBe(true);
  });

  it('USER_DISABLED is propagated with code (UI shows admin hint)', async () => {
    const err = new Error('User is disabled');
    err.code = 'USER_DISABLED';
    err.status = 403;
    client.post.mockRejectedValue(err);
    const store = useProfilesStore();
    const caught = await store.ensureRuntime().catch((e) => e);
    expect(caught.code).toBe('USER_DISABLED');
    expect(caught.status).toBe(403);
  });

  it('ensure response carries no secrets, paths, ports or container names', async () => {
    client.post.mockResolvedValue({ data: { state: 'running' } });
    const store = useProfilesStore();
    const data = await store.ensureRuntime();
    const text = JSON.stringify(data);
    expect(text).not.toMatch(/password|secret|token|argv|cdp|container|\/data|\/logs|runtime-|webmm-/i);
  });
});
