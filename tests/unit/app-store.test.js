import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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
  setAuthToken: vi.fn(),
  getAuthToken: vi.fn(),
  setCsrfToken: vi.fn(),
  getCsrfToken: vi.fn(),
  default: { interceptors: { request: { handlers: [] }, response: { handlers: [] } } },
}));

vi.mock('../../gui/src/renderer/i18n/index.js', () => ({
  default: { changeLanguage: vi.fn() },
}));

vi.mock('../../gui/src/renderer/api/endpoint-resolver.js', () => ({
  getHttpBase: vi.fn().mockReturnValue(''),
  getWsBase: vi.fn().mockReturnValue(''),
  resetResolver: vi.fn(),
}));

const { useAppStore } = await import('../../gui/src/renderer/stores/app.js');

describe('App Store (real Pinia store)', () => {
  let originalFetch;

  beforeEach(() => {
    setActivePinia(createPinia());
    originalFetch = globalThis.fetch;
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('initialized = false до вызова init()', () => {
    const store = useAppStore();
    expect(store.initialized).toBe(false);
    expect(store.serverStatus).toBe('disconnected');
  });

  it('init() with fetch ok → serverStatus = connected', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
    const store = useAppStore();
    await store.init();

    expect(store.initialized).toBe(true);
    expect(store.serverStatus).toBe('connected');
    expect(globalThis.fetch).toHaveBeenCalledWith('/api/health', { method: 'GET' });
  });

  it('init() with fetch error → serverStatus = error', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false });
    const store = useAppStore();
    await store.init();

    expect(store.initialized).toBe(true);
    expect(store.serverStatus).toBe('error');
  });

  it('init() with network failure → serverStatus = disconnected', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network error'));
    const store = useAppStore();
    await store.init();

    expect(store.initialized).toBe(true);
    expect(store.serverStatus).toBe('disconnected');
  });

  it('init() uses getHttpBase from resolver', async () => {
    const { getHttpBase } = await import('../../gui/src/renderer/api/endpoint-resolver.js');
    getHttpBase.mockReturnValue('http://localhost:3000');
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });

    const store = useAppStore();
    await store.init();

    expect(getHttpBase).toHaveBeenCalled();
    expect(globalThis.fetch).toHaveBeenCalledWith('http://localhost:3000/api/health', { method: 'GET' });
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

  it('applyToken обновляет токен состояния', () => {
    const store = useAppStore();
    store.applyToken('new-token-456');
    expect(store.token).toBe('new-token-456');
  });

  it('applyToken игнорирует пустое значение', () => {
    const store = useAppStore();
    store.applyToken('');
    expect(store.token).toBe('');
  });

  it('игнорирует null/undefined при регенерации', () => {
    const store = useAppStore();
    store.token = 'current-token';
    store.applyToken(null);
    store.applyToken('');
    store.applyToken(undefined);
    expect(store.token).toBe('current-token');
  });
});
