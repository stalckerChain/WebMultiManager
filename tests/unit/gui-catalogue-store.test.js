import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// WMM-20261212-01: catalogue store contract — runs history page goes over
// the versioned CP API with explicit limit/offset params, keeps the server
// total and never drops the last snapshot on a transient error.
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
const { useCatalogueStore } = await import('../../gui/src/renderer/stores/catalogue.js');

const RUN = {
  runId: '22222222-2222-4222-8222-222222222222',
  projectId: 'proj-a',
  profileId: '11111111-1111-4111-8111-111111111111',
  maxParallel: 2,
  status: 'failed',
  createdAt: '2026-12-12T00:00:00.000Z',
  startedAt: '2026-12-12T00:00:01.000Z',
  completedAt: '2026-12-12T00:00:05.000Z',
  failure: { code: 'TIMED_OUT', message: 'Automation task failed' },
};

describe('Catalogue store: runs history (WMM-20261212-01)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('fetchRunsHistory GETs /api/v1/runs with explicit limit/offset and stores page + total', async () => {
    client.get.mockResolvedValue({ data: { runs: [RUN], total: 42 } });
    const store = useCatalogueStore();
    expect(store.history).toEqual([]);
    expect(store.historyTotal).toBe(0);

    const data = await store.fetchRunsHistory({ limit: 20, offset: 40 });
    expect(client.get).toHaveBeenCalledWith('/api/v1/runs', { params: { limit: 20, offset: 40 } });
    expect(data.total).toBe(42);
    expect(store.history).toHaveLength(1);
    expect(store.history[0].runId).toBe(RUN.runId);
    expect(store.historyTotal).toBe(42);
    expect(store.historyLoading).toBe(false);
  });

  it('fetchRunsHistory defaults to limit 20 / offset 0 (contract defaults)', async () => {
    client.get.mockResolvedValue({ data: { runs: [], total: 0 } });
    const store = useCatalogueStore();
    await store.fetchRunsHistory();
    expect(client.get).toHaveBeenCalledWith('/api/v1/runs', { params: { limit: 20, offset: 0 } });
  });

  it('a later page replaces the rows and keeps the server total', async () => {
    client.get.mockResolvedValueOnce({ data: { runs: [RUN], total: 42 } });
    const store = useCatalogueStore();
    await store.fetchRunsHistory({ limit: 20, offset: 0 });
    client.get.mockResolvedValueOnce({ data: { runs: [], total: 42 } });
    await store.fetchRunsHistory({ limit: 20, offset: 20 });
    expect(store.history).toEqual([]);
    expect(store.historyTotal).toBe(42);
    expect(client.get).toHaveBeenLastCalledWith('/api/v1/runs', { params: { limit: 20, offset: 20 } });
  });

  it('a failed refresh keeps the last snapshot and clears the loading flag', async () => {
    client.get.mockResolvedValueOnce({ data: { runs: [RUN], total: 42 } });
    const store = useCatalogueStore();
    await store.fetchRunsHistory({ limit: 20, offset: 0 });

    client.get.mockRejectedValueOnce(new Error('network down'));
    const res = await store.fetchRunsHistory({ limit: 20, offset: 20 });
    expect(res).toBeNull();
    expect(store.history).toHaveLength(1);
    expect(store.historyTotal).toBe(42);
    expect(store.historyLoading).toBe(false);
  });

  it('a malformed upstream body yields an empty page instead of throwing', async () => {
    client.get.mockResolvedValue({ data: { runs: 'nope' } });
    const store = useCatalogueStore();
    await store.fetchRunsHistory({ limit: 20, offset: 0 });
    expect(store.history).toEqual([]);
    expect(store.historyTotal).toBe(0);
  });

  // WMM-20261212-01: секция History на Projects — все ключи есть во всех
  // трёх языках продукта и непустые (i18n без raw-строк в шаблоне).
  it('history i18n keys exist in ru/en/zh (WMM-20261212-01)', () => {
    const root = resolve(import.meta.dirname ?? '.', '../..');
    const keys = [
      'historyTitle', 'historyRunId', 'historyProject', 'historyStatus',
      'historyCreated', 'historyFailure', 'historyEmpty',
    ];
    for (const lang of ['ru', 'en', 'zh']) {
      const dict = JSON.parse(readFileSync(resolve(root, `gui/src/renderer/i18n/${lang}.json`), 'utf-8'));
      for (const key of keys) {
        expect(typeof dict.projects[key], `${lang}.${key}`).toBe('string');
        expect(dict.projects[key].length, `${lang}.${key}`).toBeGreaterThan(0);
      }
    }
  });
});
