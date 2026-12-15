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

  it('exposes check/import actions of the v1 slice, no legacy names', async () => {
    const store = useProxiesStore();
    // WMM-20261207-03: единичный check и import — часть среза.
    expect(store.check).toBeTypeOf('function');
    expect(store.importProxies).toBeTypeOf('function');
    // WMM-20261215-01: bulk check выделенных идёт через свой v1-роут
    // (checkSelected), legacy-имена из desktop по-прежнему не возвращаются.
    expect(store.checkSelected).toBeTypeOf('function');
    expect(store.importBulk).toBeUndefined();
    expect(store.previewDistribution).toBeUndefined();
    // WMM-20261013-02: фоновая операция вместо синхронного preview.
    expect(store.startPreview).toBeTypeOf('function');
    expect(store.stopPreview).toBeTypeOf('function');
    expect(store.applyDistribute).toBeTypeOf('function');
  });

  it('check posts with a 60s per-request timeout (server budget 45s)', async () => {
    client.post.mockResolvedValue({ data: { ok: true, ip: '1.2.3.4', timezone: 'UTC', error: null } });
    const store = useProxiesStore();
    const result = await store.check(7);
    expect(client.post).toHaveBeenCalledWith('/api/v1/proxies/7/check', undefined, { timeout: 60000 });
    expect(result.ok).toBe(true);
    expect(result.ip).toBe('1.2.3.4');
  });

  it('importProxies posts the text and returns counters', async () => {
    client.post.mockResolvedValue({ data: { count: 2, duplicate_count: 1 } });
    const store = useProxiesStore();
    const result = await store.importProxies('a:8080\nb:8080');
    expect(client.post).toHaveBeenCalledWith('/api/v1/proxies/import', { text: 'a:8080\nb:8080' });
    expect(result).toEqual({ count: 2, duplicate_count: 1 });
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

// WMM-20261013-02: акции фоновой операции распределения. Проверки идут
// только через /api/v1; credentials не участвуют.
describe('proxies store: distribute actions (v1 only)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('startPreview posts mode and returns the operation payload', async () => {
    client.post.mockResolvedValue({
      data: { operation_id: '11111111-1111-4111-8111-111111111111', mode: 'used', profiles_count: 2, proxy_count: 5, parallel: 5, state: 'running' },
    });
    const store = useProxiesStore();
    const result = await store.startPreview('used');
    expect(client.post).toHaveBeenCalledWith('/api/v1/proxies/distribute/preview', { mode: 'used' });
    expect(result.operation_id).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('getActivePreview polls the active endpoint', async () => {
    client.get.mockResolvedValue({ data: { operation_id: '11111111-1111-4111-8111-111111111111', mode: 'used', state: 'running' } });
    const store = useProxiesStore();
    const result = await store.getActivePreview();
    expect(client.get).toHaveBeenCalledWith('/api/v1/proxies/distribute/preview/active');
    expect(result.state).toBe('running');
  });

  it('getPreview polls a specific operation', async () => {
    client.get.mockResolvedValue({ data: { operation_id: 'abc', state: 'completed' } });
    const store = useProxiesStore();
    await store.getPreview('abc');
    expect(client.get).toHaveBeenCalledWith('/api/v1/proxies/distribute/preview/abc');
  });

  it('stopPreview posts to the stop endpoint', async () => {
    client.post.mockResolvedValue({ data: { operation_id: 'abc', state: 'stopped' } });
    const store = useProxiesStore();
    const result = await store.stopPreview('abc');
    expect(client.post).toHaveBeenCalledWith('/api/v1/proxies/distribute/preview/abc/stop');
    expect(result.state).toBe('stopped');
  });

  it('applyDistribute posts mode + working_proxy_ids', async () => {
    client.post.mockResolvedValue({ data: { assigned_profiles: 3, used_proxies: 5 } });
    const store = useProxiesStore();
    const result = await store.applyDistribute('all', [1, 2, 3]);
    expect(client.post).toHaveBeenCalledWith('/api/v1/proxies/distribute', { mode: 'all', working_proxy_ids: [1, 2, 3] });
    expect(result.assigned_profiles).toBe(3);
  });
});
