import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';

// WMM-20261216-02: thin-store для retention API (TS §23.4, FR7).
// Паттерн — tests/unit/system-status-store.test.js: мокаем api-client до
// импорта стора; 409 CLEANUP_IN_PROGRESS при clean() — не ошибка стора.

vi.mock('../../gui/src/renderer/api/client.js', () => ({
  setCsrfToken: vi.fn(),
  getCsrfToken: vi.fn(),
  default: {
    get: vi.fn(),
    put: vi.fn(),
    post: vi.fn(),
    interceptors: { request: { handlers: [] }, response: { handlers: [] } },
  },
}));

import client from '../../gui/src/renderer/api/client.js';
const { useLogRetentionStore } = await import('../../gui/src/renderer/stores/log-retention.js');

const POLICY = {
  log_retention_days: 30,
  log_retention_max_bytes: 1073741824,
  last_cleanup: null,
};

const RUN_RESULT = {
  removed: 2,
  freed_bytes: 4096,
  skipped_active: 1,
  last_cleanup: { at: '2026-12-16T10:00:00.000Z', removed: 2, freed_bytes: 4096 },
};

describe('log-retention store (WMM-20261216-02)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('стартует пустым: policy/loading/saving/running/error', () => {
    const store = useLogRetentionStore();
    expect(store.policy).toBeNull();
    expect(store.loading).toBe(false);
    expect(store.saving).toBe(false);
    expect(store.running).toBe(false);
    expect(store.error).toBeNull();
  });

  it('fetch: успех -> policy, GET на литеральный путь', async () => {
    client.get.mockResolvedValue({ data: POLICY });
    const store = useLogRetentionStore();

    const result = await store.fetch();

    expect(client.get).toHaveBeenCalledWith('/api/v1/settings/retention');
    expect(result).toEqual(POLICY);
    expect(store.policy).toEqual(POLICY);
    expect(store.loading).toBe(false);
    expect(store.error).toBeNull();
  });

  it('fetch: ошибка -> error установлен, прежний policy не тронут, промис отклонён', async () => {
    const err = new Error('409');
    err.response = { status: 409 };
    client.get.mockRejectedValue(err);
    const store = useLogRetentionStore();
    store.policy = POLICY;

    await expect(store.fetch()).rejects.toBe(err);

    expect(store.error).toBe(err);
    expect(store.policy).toEqual(POLICY);
    expect(store.loading).toBe(false);
  });

  it('save: успех -> PUT с log_*-полями, policy обновлён', async () => {
    const next = { ...POLICY, log_retention_days: 7 };
    client.put.mockResolvedValue({ data: next });
    const store = useLogRetentionStore();

    const result = await store.save({ log_retention_days: 7, log_retention_max_bytes: 10485760 });

    expect(client.put).toHaveBeenCalledWith('/api/v1/settings/retention', {
      log_retention_days: 7,
      log_retention_max_bytes: 10485760,
    });
    expect(result).toEqual(next);
    expect(store.policy).toEqual(next);
    expect(store.saving).toBe(false);
    expect(store.error).toBeNull();
  });

  it('save: ошибка -> error установлен, policy не тронут', async () => {
    const err = new Error('400');
    client.put.mockRejectedValue(err);
    const store = useLogRetentionStore();
    store.policy = POLICY;

    await expect(store.save({ log_retention_days: 0 })).rejects.toBe(err);

    expect(store.error).toBe(err);
    expect(store.policy).toEqual(POLICY);
    expect(store.saving).toBe(false);
  });

  it('clean: успех -> POST run, last_cleanup в policy обновляется из ответа', async () => {
    client.post.mockResolvedValue({ data: RUN_RESULT });
    const store = useLogRetentionStore();
    store.policy = POLICY;

    const result = await store.clean();

    expect(client.post).toHaveBeenCalledWith('/api/v1/settings/retention/run', {});
    expect(result).toEqual(RUN_RESULT);
    expect(store.policy.last_cleanup).toEqual(RUN_RESULT.last_cleanup);
    expect(store.policy.log_retention_days).toBe(30); // прочие поля не тронуты
    expect(store.running).toBe(false);
    expect(store.error).toBeNull();
  });

  it('clean: 409 CLEANUP_IN_PROGRESS -> НЕ ошибка стора (error не установлен)', async () => {
    const err = new Error('409');
    err.response = { status: 409 };
    client.post.mockRejectedValue(err);
    const store = useLogRetentionStore();
    store.policy = POLICY;

    await expect(store.clean()).rejects.toBe(err);

    expect(store.error).toBeNull();
    expect(store.policy).toEqual(POLICY);
    expect(store.running).toBe(false);
  });

  it('clean: прочая ошибка -> error установлен', async () => {
    const err = new Error('502');
    err.response = { status: 502 };
    client.post.mockRejectedValue(err);
    const store = useLogRetentionStore();

    await expect(store.clean()).rejects.toBe(err);

    expect(store.error).toBe(err);
    expect(store.running).toBe(false);
  });

  it('$reset очищает всё', async () => {
    client.get.mockResolvedValue({ data: POLICY });
    const store = useLogRetentionStore();
    await store.fetch();
    store.$reset();
    expect(store.policy).toBeNull();
    expect(store.error).toBeNull();
    expect(store.loading).toBe(false);
    expect(store.running).toBe(false);
    expect(store.saving).toBe(false);
  });
});
