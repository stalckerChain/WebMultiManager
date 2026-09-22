import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

// Mock DOM for Pinia store tests
const mockClassList = {
  remove: vi.fn(),
  add: vi.fn(),
  contains: vi.fn().mockReturnValue(false),
};

vi.stubGlobal('document', {
  documentElement: {
    classList: mockClassList,
  },
});
vi.stubGlobal('window', {
  matchMedia: vi.fn().mockReturnValue({ matches: false }),
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
});

// Mock client before importing store
vi.mock('../../gui/src/renderer/api/client.js', () => ({
  setCsrfToken: vi.fn(),
  getCsrfToken: vi.fn(),
  default: {
    get: vi.fn(),
    post: vi.fn(),
    interceptors: { request: { handlers: [] }, response: { handlers: [] } },
  },
}));

vi.mock('../../gui/src/renderer/i18n/index.js', () => ({
  default: { changeLanguage: vi.fn() },
}));

import client from '../../gui/src/renderer/api/client.js';
const { useAppStore } = await import('../../gui/src/renderer/stores/app.js');

describe('App Store — control-plane session flow', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('starts logged out and not initialized', () => {
    const store = useAppStore();
    expect(store.user).toBeNull();
    expect(store.csrfToken).toBe('');
    expect(store.initialized).toBe(false);
    expect(store.serverStatus).toBe('disconnected');
  });

  it('login creates the session and stores only the CSRF token', async () => {
    client.post.mockResolvedValue({
      data: { user: { userId: 'u1', login: 'alice', role: 'user' }, csrfToken: 'csrf-1' },
    });
    const store = useAppStore();
    const user = await store.login('alice', 'pw');
    expect(client.post).toHaveBeenCalledWith('/api/v1/auth/login', { login: 'alice', password: 'pw' });
    expect(user).toMatchObject({ login: 'alice' });
    expect(store.user.login).toBe('alice');
    expect(store.csrfToken).toBe('csrf-1');
  });

  it('restore recovers the session via auth/me', async () => {
    client.get.mockResolvedValue({ data: { user: { userId: 'u1', login: 'alice', role: 'user' }, csrfToken: 'csrf-2' } });
    const store = useAppStore();
    await store.restore();
    expect(client.get).toHaveBeenCalledWith('/api/v1/auth/me');
    expect(store.user.login).toBe('alice');
    expect(store.csrfToken).toBe('csrf-2');
    expect(store.serverStatus).toBe('connected');
  });

  it('restore without a rotated token stays logged out', async () => {
    client.get.mockResolvedValue({ data: { user: { userId: 'u1', login: 'alice', role: 'user' } } });
    const store = useAppStore();
    store.csrfToken = 'stale';
    await store.restore();
    expect(store.csrfToken).toBe('');
  });

  it('restore with 401 stays logged out but connected', async () => {
    const err = new Error('Authentication required');
    err.status = 401;
    err.code = 'UNAUTHORIZED';
    client.get.mockRejectedValue(err);
    const store = useAppStore();
    await store.restore();
    expect(store.user).toBeNull();
    expect(store.csrfToken).toBe('');
    expect(store.serverStatus).toBe('connected');
  });

  it('restore with a network failure reports disconnected', async () => {
    client.get.mockRejectedValue(new Error('Network Error'));
    const store = useAppStore();
    await store.restore();
    expect(store.user).toBeNull();
    expect(store.serverStatus).toBe('disconnected');
  });

  it('logout calls the endpoint and drops local session state', async () => {
    client.post.mockResolvedValue({ data: { ok: true } });
    const store = useAppStore();
    store.user = { userId: 'u1', login: 'alice', role: 'user' };
    store.csrfToken = 'csrf-1';
    await store.logout();
    expect(client.post).toHaveBeenCalledWith('/api/v1/auth/logout');
    expect(store.user).toBeNull();
    expect(store.csrfToken).toBe('');
  });

  it('logout drops local state even when the server call fails', async () => {
    client.post.mockRejectedValue(new Error('Network Error'));
    const store = useAppStore();
    store.user = { userId: 'u1', login: 'alice', role: 'user' };
    await store.logout();
    expect(store.user).toBeNull();
  });

  it('init restores the session and marks readiness', async () => {
    client.get.mockResolvedValue({ data: { user: { userId: 'u1', login: 'alice', role: 'user' } } });
    const store = useAppStore();
    await store.init();
    expect(store.initialized).toBe(true);
    expect(store.user.login).toBe('alice');
  });

  it('setTheme устанавливает тему', () => {
    const store = useAppStore();
    store.setTheme('light');
    expect(store.theme).toBe('light');
  });

  it('setLanguage устанавливает язык', () => {
    const store = useAppStore();
    store.setLanguage('ru');
    expect(store.language).toBe('ru');
  });
});
