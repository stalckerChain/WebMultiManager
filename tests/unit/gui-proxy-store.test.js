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

// WMM-20261214-01: экспорт прокси. jsdom в этом suite недоступен
// (environment: 'node') — скачивание проверяется минимальной DOM-заглушкой,
// как в gui-backups-store.test.js: контракт store — GET blob →
// createObjectURL → anchor click → revokeObjectURL.
function stubDom() {
  const calls = { created: [], revoked: [], clicked: [], appended: [] };
  const anchor = {
    href: '', download: '',
    click: () => { calls.clicked.push({ href: anchor.href, download: anchor.download }); },
    remove: () => {},
  };
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const originalDoc = globalThis.document;
  URL.createObjectURL = (b) => { calls.created.push(b); return 'blob:proxy-export'; };
  URL.revokeObjectURL = (u) => { calls.revoked.push(u); };
  globalThis.document = {
    createElement: () => anchor,
    body: { appendChild: (a) => calls.appended.push(a) },
  };
  return {
    calls,
    restore() {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      globalThis.document = originalDoc;
    },
  };
}

describe('proxies store export (WMM-20261214-01)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('exportProxies(text) fetches a blob and downloads it under the server filename', async () => {
    const blob = { __blob: 'text' };
    client.get.mockResolvedValue({
      data: blob,
      headers: { 'content-disposition': 'attachment; filename="webmm-proxies-2026-12-14.txt"' },
    });
    const dom = stubDom();
    try {
      const store = useProxiesStore();
      const result = await store.exportProxies('text');
      expect(result).toBe(blob);
      expect(client.get).toHaveBeenCalledWith('/api/v1/proxies/export/text', { responseType: 'blob' });
      expect(dom.calls.created).toContain(blob);
      expect(dom.calls.clicked).toEqual([
        { href: 'blob:proxy-export', download: 'webmm-proxies-2026-12-14.txt' },
      ]);
      // Revocation is deferred by one macrotask so the click processes.
      await new Promise((r) => setTimeout(r, 0));
      expect(dom.calls.revoked).toEqual(['blob:proxy-export']);
    } finally {
      dom.restore();
    }
  });

  it('exportProxies(json) targets the json route and keeps the .json filename', async () => {
    client.get.mockResolvedValue({
      data: { __blob: 'json' },
      headers: { 'content-disposition': 'attachment; filename="webmm-proxies-2026-12-14.json"' },
    });
    const dom = stubDom();
    try {
      const store = useProxiesStore();
      await store.exportProxies('json');
      expect(client.get).toHaveBeenCalledWith('/api/v1/proxies/export/json', { responseType: 'blob' });
      expect(dom.calls.clicked[0].download).toBe('webmm-proxies-2026-12-14.json');
    } finally {
      dom.restore();
    }
  });

  it('falls back to a UTC-date client filename when Content-Disposition is absent', async () => {
    client.get.mockResolvedValue({ data: { __blob: true }, headers: {} });
    const dom = stubDom();
    try {
      const store = useProxiesStore();
      await store.exportProxies('text');
      expect(dom.calls.clicked[0].download).toMatch(/^webmm-proxies-\d{4}-\d{2}-\d{2}\.txt$/);
    } finally {
      dom.restore();
    }
  });

  it('rejects unsupported formats before any HTTP call', async () => {
    const store = useProxiesStore();
    for (const bad of ['html', '../json', '', null, undefined, 42]) {
      await expect(store.exportProxies(bad)).rejects.toThrow();
    }
    expect(client.get).not.toHaveBeenCalled();
  });

  it('surfaces download failures to the caller without touching other verbs', async () => {
    const err = new Error('boom');
    err.status = 503;
    client.get.mockRejectedValue(err);
    const store = useProxiesStore();
    await expect(store.exportProxies('text')).rejects.toBe(err);
    expect(client.post).not.toHaveBeenCalled();
    expect(client.put).not.toHaveBeenCalled();
    expect(client.delete).not.toHaveBeenCalled();
  });
});
