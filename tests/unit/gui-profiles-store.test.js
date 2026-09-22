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

vi.mock('ant-design-vue', () => ({
  message: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

import client from '../../gui/src/renderer/api/client.js';
import { useProfilesStore, sanitizeSecrets } from '../../gui/src/renderer/stores/profiles.js';

describe('profiles store (public /api/v1)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('fetchAll uses only the public list endpoint', async () => {
    client.get.mockResolvedValue({ data: [{ id: 'a', name: 'A' }] });
    const store = useProfilesStore();
    await store.fetchAll();
    expect(client.get).toHaveBeenCalledWith('/api/v1/profiles');
    expect(store.profiles).toHaveLength(1);
    expect(store.runtimeNotReady).toBe(false);
  });

  it('fetchAll maps RUNTIME_NOT_READY without a direct runtime call', async () => {
    const err = new Error('Runtime is not running');
    err.code = 'RUNTIME_NOT_READY';
    err.status = 409;
    client.get.mockRejectedValue(err);
    const store = useProfilesStore();
    await store.fetchAll();
    expect(store.profiles).toHaveLength(0);
    expect(store.runtimeNotReady).toBe(true);
  });

  it('create/update drop blank secrets and never retain runtime credentials', async () => {
    client.post.mockResolvedValue({ data: { id: 'a', has_email_password: false } });
    client.put.mockResolvedValue({ data: { id: 'a', has_email_password: false } });
    const store = useProfilesStore();
    await store.create({ name: 'P', platform: 'windows', timezone: 'UTC', email_password: '' });
    expect(client.post).toHaveBeenCalledWith('/api/v1/profiles', { name: 'P', platform: 'windows', timezone: 'UTC' });
    await store.update('a', { notes: 'n', email_password: '' });
    expect(client.put).toHaveBeenCalledWith('/api/v1/profiles/a', { notes: 'n' });
    await store.update('a', { email_password: null });
    expect(client.put).toHaveBeenCalledWith('/api/v1/profiles/a', { email_password: null });
  });

  it('sanitizeSecrets keeps explicit null as clear and drops blanks', () => {
    expect(sanitizeSecrets({ a: 1, email_password: '', twitter_token: undefined })).toEqual({ a: 1 });
    expect(sanitizeSecrets({ wallet_password: null })).toEqual({ wallet_password: null });
    expect(sanitizeSecrets({ wallet_password: 'x' })).toEqual({ wallet_password: 'x' });
  });

  it('regenerate/assign-email/batch use only public v1 routes', async () => {
    client.post
      .mockResolvedValueOnce({ data: { id: 'a' } })
      .mockResolvedValueOnce({ data: { id: 'a', email: 'a@b.co' } })
      .mockResolvedValueOnce({ data: [{ id: 'a' }, { id: 'b' }] });
    const store = useProfilesStore();
    await store.regenerate('a');
    expect(client.post).toHaveBeenCalledWith('/api/v1/profiles/a/regenerate');
    await store.assignEmail('a', 'a@b.co');
    expect(client.post).toHaveBeenCalledWith('/api/v1/profiles/a/assign-email', { email: 'a@b.co' });
    await store.batch([{ name: 'A', platform: 'linux', timezone: 'UTC' }]);
    expect(client.post).toHaveBeenCalledWith('/api/v1/profiles/batch', {
      accounts: [{ name: 'A', platform: 'linux', timezone: 'UTC' }],
    });
  });

  it('reference reads use public proxy/extension endpoints', async () => {
    client.get
      .mockResolvedValueOnce({ data: [{ id: 1, has_auth: false }] })
      .mockResolvedValueOnce({ data: [{ id: 'ext-a', enabled: true }] });
    const store = useProfilesStore();
    await store.fetchProxies();
    await store.fetchExtensions();
    expect(client.get).toHaveBeenCalledWith('/api/v1/proxies');
    expect(client.get).toHaveBeenCalledWith('/api/v1/extensions');
    expect(store.proxyRefs).toHaveLength(1);
    expect(store.extensionRefs).toHaveLength(1);
  });

  it('remove uses the public delete route', async () => {
    client.delete.mockResolvedValue({});
    const store = useProfilesStore();
    store.profiles = [{ id: 'a' }];
    await store.remove('a');
    expect(client.delete).toHaveBeenCalledWith('/api/v1/profiles/a');
    expect(store.profiles).toHaveLength(0);
  });
});
