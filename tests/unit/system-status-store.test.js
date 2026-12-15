import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

// WMM-20261216-01: thin-store для GET /api/v1/system/status (TS §23.3, §25.9).
// Паттерн — tests/unit/app-store.test.js: мокаем api-client до импорта стора.

vi.mock('../../gui/src/renderer/api/client.js', () => ({
  setCsrfToken: vi.fn(),
  getCsrfToken: vi.fn(),
  default: {
    get: vi.fn(),
    post: vi.fn(),
    interceptors: { request: { handlers: [] }, response: { handlers: [] } },
  },
}));

import client from '../../gui/src/renderer/api/client.js';
const { useSystemStatusStore } = await import('../../gui/src/renderer/stores/system-status.js');

const SNAPSHOT = {
  collected_at: '2026-12-16T10:00:00.000Z',
  version: '1.7.0',
  degraded: false,
  runtime_status: 'running',
  runtime_error: null,
  control_plane: { runtimes: { running: 1 }, runtime_crash_count: 0 },
  runtime: { streams: { bridge_active: 1 } },
};

describe('system-status store (WMM-20261216-01)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('стартует пустым: status/loading/error = null/false/null', () => {
    const store = useSystemStatusStore();
    expect(store.status).toBeNull();
    expect(store.loading).toBe(false);
    expect(store.error).toBeNull();
  });

  it('fetchStatus: успех -> снимок в status, loading сбрасывается', async () => {
    client.get.mockResolvedValue({ data: SNAPSHOT });
    const store = useSystemStatusStore();

    const result = await store.fetchStatus();

    expect(client.get).toHaveBeenCalledWith('/api/v1/system/status');
    expect(result).toEqual(SNAPSHOT);
    expect(store.status).toEqual(SNAPSHOT);
    expect(store.loading).toBe(false);
    expect(store.error).toBeNull();
  });

  it('fetchStatus: ошибка -> error установлен, status не тронут, промис отклонён', async () => {
    const err = new Error('403');
    client.get.mockRejectedValue(err);
    const store = useSystemStatusStore();
    store.status = SNAPSHOT; // прошлый снимок переживает сбой (настройки видны)

    await expect(store.fetchStatus()).rejects.toBe(err);

    expect(store.error).toBe(err);
    expect(store.status).toEqual(SNAPSHOT);
    expect(store.loading).toBe(false);
  });

  it('loading=true во время запроса', async () => {
    let seenDuringCall = null;
    client.get.mockImplementation(async () => {
      seenDuringCall = store.loading;
      return { data: SNAPSHOT };
    });
    const store = useSystemStatusStore();
    await store.fetchStatus();
    expect(seenDuringCall).toBe(true);
    expect(store.loading).toBe(false);
  });

  it('$reset очищает снимок и ошибку', async () => {
    client.get.mockResolvedValue({ data: SNAPSHOT });
    const store = useSystemStatusStore();
    await store.fetchStatus();
    store.$reset();
    expect(store.status).toBeNull();
    expect(store.error).toBeNull();
    expect(store.loading).toBe(false);
  });
});
