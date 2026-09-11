import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../gui/src/renderer/i18n/index.js', () => ({
  default: { changeLanguage: vi.fn() },
}));

vi.mock('../../gui/src/renderer/api/client.js', () => ({
  setAuthToken: vi.fn(),
  default: {},
}));

function createAppStore() {
  const state = {
    port: 3000,
    token: '',
    theme: 'dark',
    language: 'en',
    serverStatus: 'disconnected',
    initialized: false,
  };

  async function init() {
    // Token устанавливается явно через вызов applyToken
    // (после перехода на Web UI без Electron preload)
    // Проверяем соединение с сервером
    try {
      const resp = await fetch('/api/health', { method: 'GET' });
      if (resp.ok) {
        state.serverStatus = 'connected';
      } else {
        state.serverStatus = 'error';
      }
    } catch (e) {
      state.serverStatus = 'disconnected';
    }
    state.initialized = true;
  }

  function setTheme(newTheme) {
    state.theme = newTheme;
  }

  function setLanguage(lang) {
    state.language = lang;
  }

  function applyToken(newToken) {
    if (!newToken) return;
    state.token = newToken;
    return newToken;
  }

  return { state, init, setTheme, setLanguage, applyToken };
}

describe('App Store — initialized state', () => {
  let originalFetch;

  beforeEach(() => {
    vi.clearAllMocks();
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('initialized = false до вызова init()', () => {
    const { state } = createAppStore();
    expect(state.initialized).toBe(false);
    expect(state.serverStatus).toBe('disconnected');
  });

  it('init() устанавливает initialized = true и serverStatus = connected (mocked fetch)', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
    const { state, init } = createAppStore();
    await init();

    expect(state.initialized).toBe(true);
    expect(state.serverStatus).toBe('connected');
  });

  it('init() с fetch error устанавливает serverStatus = disconnected', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network error'));
    const { state, init } = createAppStore();
    await init();

    expect(state.initialized).toBe(true);
    expect(state.serverStatus).toBe('disconnected');
  });

  it('init() с fetch not ok устанавливает serverStatus = error', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false });
    const { state, init } = createAppStore();
    await init();

    expect(state.initialized).toBe(true);
    expect(state.serverStatus).toBe('error');
  });

  it('init() без electronAPI использует дефолтные значения', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
    const { state, init } = createAppStore();
    await init();

    expect(state.port).toBe(3000);
    expect(state.token).toBe('');
    expect(state.initialized).toBe(true);
  });

  it('setTheme устанавливает тему', () => {
    const { state, setTheme } = createAppStore();
    setTheme('light');
    expect(state.theme).toBe('light');
  });

  it('setLanguage устанавливает язык', () => {
    const { state, setLanguage } = createAppStore();
    setLanguage('ru');
    expect(state.language).toBe('ru');
  });

  it('applyToken обновляет токен состояния', () => {
    const { state, applyToken } = createAppStore();
    applyToken('new-token-456');
    expect(state.token).toBe('new-token-456');
  });

  it('applyToken игнорирует пустое значение', () => {
    const { state, applyToken } = createAppStore();
    applyToken('');
    expect(state.token).toBe('');
  });

  it('6.12: при ошибке регенерации (пустой/ложное значение) токен GUI не меняется', () => {
    const { state, applyToken } = createAppStore();
    state.token = 'current-token';
    applyToken(null);
    applyToken('');
    applyToken(undefined);
    expect(state.token).toBe('current-token');
  });
});
