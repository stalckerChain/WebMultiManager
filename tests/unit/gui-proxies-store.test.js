import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

vi.mock('../../gui/src/renderer/api/client.js', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  },
}));

import client from '../../gui/src/renderer/api/client.js';
import { useProxiesStore } from '../../gui/src/renderer/stores/proxies.js';

describe('proxies store (v1 only)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('fetchAll loads proxies from the versioned endpoint', async () => {
    client.get.mockResolvedValue({
      data: [{ id: 1, host: 'proxy.com', port: 1080, has_auth: false }],
    });
    const store = useProxiesStore();
    await store.fetchAll();
    expect(client.get).toHaveBeenCalledWith('/api/v1/proxies');
    expect(store.proxies.length).toBe(1);
    expect(store.proxies[0].host).toBe('proxy.com');
  });

  it('fetchAll clears on error', async () => {
    client.get.mockRejectedValue(new Error('Network error'));
    const store = useProxiesStore();
    store.proxies = [{ id: 1 }];
    await store.fetchAll();
    expect(store.proxies.length).toBe(0);
    expect(store.loading).toBe(false);
  });

  it('create posts to the versioned endpoint', async () => {
    client.post.mockResolvedValue({
      data: { id: 2, host: 'new.com', port: 8080, has_auth: false },
    });
    const store = useProxiesStore();
    const result = await store.create({ type: 'http', host: 'new.com', port: 8080 });
    expect(client.post).toHaveBeenCalledWith('/api/v1/proxies', { type: 'http', host: 'new.com', port: 8080 });
    expect(store.proxies.length).toBe(1);
    expect(result.id).toBe(2);
  });

  it('update puts to the versioned endpoint', async () => {
    const store = useProxiesStore();
    store.proxies = [{ id: 1, host: 'old.com', port: 1080 }];
    client.put.mockResolvedValue({
      data: { id: 1, host: 'new.com', port: 1080 },
    });
    await store.update(1, { host: 'new.com' });
    expect(client.put).toHaveBeenCalledWith('/api/v1/proxies/1', { host: 'new.com' });
    expect(store.proxies[0].host).toBe('new.com');
  });

  it('remove deletes through the versioned endpoint', async () => {
    const store = useProxiesStore();
    store.proxies = [{ id: 1 }, { id: 2 }];
    client.delete.mockResolvedValue({});
    await store.remove(1);
    expect(client.delete).toHaveBeenCalledWith('/api/v1/proxies/1');
    expect(store.proxies.length).toBe(1);
    expect(store.proxies[0].id).toBe(2);
  });

  it('exposes no legacy import/check/distribution actions', async () => {
    const store = useProxiesStore();
    expect(store.importBulk).toBeUndefined();
    expect(store.check).toBeUndefined();
    expect(store.previewDistribution).toBeUndefined();
    expect(store.distributeProxies).toBeUndefined();
  });

  it('loading flag toggles around fetchAll', async () => {
    client.get.mockResolvedValue({ data: [] });
    const store = useProxiesStore();
    expect(store.loading).toBe(false);
    const promise = store.fetchAll();
    expect(store.loading).toBe(true);
    await promise;
    expect(store.loading).toBe(false);
  });
});
