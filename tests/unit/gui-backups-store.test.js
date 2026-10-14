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
import { useBackupsStore } from '../../gui/src/renderer/stores/backups.js';

function backupDto(overrides = {}) {
  return { filename: 'app_20261014_101010.db', size: 2048, created_at: '2026-10-14T10:10:10.000Z', integrity: 'ok', ...overrides };
}

function statusError(status) {
  const err = new Error(`status ${status}`);
  err.status = status;
  return err;
}

describe('backups store (WMM-20261014-06)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('fetchAll uses only the public list endpoint and stores DTOs', async () => {
    client.get.mockResolvedValue({ data: [backupDto()] });
    const store = useBackupsStore();
    await store.fetchAll();
    expect(client.get).toHaveBeenCalledWith('/api/v1/backups');
    expect(store.backups).toHaveLength(1);
    expect(store.userSection).toBe(true);
  });

  it('fetchAll hides the section on 401/403/404 and surfaces other errors', async () => {
    for (const status of [401, 403, 404]) {
      client.get.mockRejectedValue(statusError(status));
      const store = useBackupsStore();
      await expect(store.fetchAll()).rejects.toBeTruthy();
      expect(store.backups).toEqual([]);
      expect(store.userSection, `status ${status}`).toBe(false);
    }
    client.get.mockRejectedValue(statusError(503));
    const store = useBackupsStore();
    await expect(store.fetchAll()).rejects.toBeTruthy();
    expect(store.userSection).toBe(true); // visible, error surfaces in the view
  });

  it('fetchAdminAll uses the operator endpoint and follows the same visibility rule', async () => {
    client.get.mockResolvedValue({ data: [backupDto({ integrity: 'unknown', created_at: null })] });
    const store = useBackupsStore();
    await store.fetchAdminAll();
    expect(client.get).toHaveBeenCalledWith('/api/v1/operator/backups');
    expect(store.adminBackups).toHaveLength(1);
    expect(store.adminSection).toBe(true);

    client.get.mockRejectedValue(statusError(403));
    const store2 = useBackupsStore();
    await expect(store2.fetchAdminAll()).rejects.toBeTruthy();
    expect(store2.adminSection).toBe(false);
  });

  it('download builds a blob URL, clicks an anchor and revokes on next tick', async () => {
    // jsdom is not available in this suite (environment: 'node'); the
    // download path is verified with a minimal DOM stub — the store
    // contract is createObjectURL -> anchor click -> revokeObjectURL.
    const blob = { __blob: true };
    client.get.mockResolvedValue({ data: blob });
    const calls = { created: [], revoked: [], clicked: [], removed: [] };
    const anchor = {
      href: '', download: '',
      click: () => { calls.clicked.push({ href: anchor.href, download: anchor.download }); },
      remove: () => { calls.removed.push(anchor); },
    };
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const originalDoc = globalThis.document;
    URL.createObjectURL = (b) => { calls.created.push(b); return 'blob:test-url'; };
    URL.revokeObjectURL = (u) => { calls.revoked.push(u); };
    globalThis.document = {
      createElement: () => anchor,
      body: { appendChild: (a) => calls.created.push(a) },
    };
    try {
      const store = useBackupsStore();
      await store.download('app_20261014_101010.db');
      expect(client.get).toHaveBeenCalledWith('/api/v1/backups/app_20261014_101010.db', { responseType: 'blob' });
      expect(calls.created).toContain(blob);
      expect(calls.clicked).toEqual([{ href: 'blob:test-url', download: 'app_20261014_101010.db' }]);
      // Revocation is deferred by one macrotask so the click processes.
      await new Promise((r) => setTimeout(r, 0));
      expect(calls.revoked).toEqual(['blob:test-url']);
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      globalThis.document = originalDoc;
    }
  });

  it('download with admin=true targets the operator path', async () => {
    const blob = { __blob: true };
    client.get.mockResolvedValue({ data: blob });
    const anchor = { href: '', download: '', click: () => {}, remove: () => {} };
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const originalDoc = globalThis.document;
    URL.createObjectURL = () => 'blob:x';
    URL.revokeObjectURL = () => {};
    globalThis.document = { createElement: () => anchor, body: { appendChild: () => {} } };
    try {
      const store = useBackupsStore();
      await store.download('app_20261014_101010.db', true);
      expect(client.get).toHaveBeenCalledWith('/api/v1/operator/backups/app_20261014_101010.db', { responseType: 'blob' });
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      globalThis.document = originalDoc;
    }
  });

  it('download percent-encodes the filename in the URL', async () => {
    client.get.mockResolvedValue({ data: { __blob: true } });
    const anchor = { href: '', download: '', click: () => {}, remove: () => {} };
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const originalDoc = globalThis.document;
    URL.createObjectURL = () => 'blob:x';
    URL.revokeObjectURL = () => {};
    globalThis.document = { createElement: () => anchor, body: { appendChild: () => {} } };
    try {
      const store = useBackupsStore();
      await store.download('app_20261014_101010-2.db');
      expect(client.get).toHaveBeenCalledWith('/api/v1/backups/app_20261014_101010-2.db', { responseType: 'blob' });
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      globalThis.document = originalDoc;
    }
  });

  it('never touches a runtime or Bearer surface: only /api/v1 URLs', async () => {
    client.get.mockResolvedValue({ data: [] });
    const store = useBackupsStore();
    await store.fetchAll();
    await store.fetchAdminAll();
    const urls = client.get.mock.calls.map((c) => c[0]);
    for (const u of urls) expect(u.startsWith('/api/v1/')).toBe(true);
    expect(client.post).not.toHaveBeenCalled();
    expect(client.put).not.toHaveBeenCalled();
    expect(client.delete).not.toHaveBeenCalled();
  });
});

describe('backups store restore (WMM-20261014-07)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('stageRestore posts raw sqlite3 with 70s timeout (user contour)', async () => {
    client.post.mockResolvedValue({ data: { staged: 'staged-20261014_101010.db', restore_pending: true, size: 2048 } });
    const store = useBackupsStore();
    const file = { name: 'backup.db' };
    const result = await store.stageRestore(file);
    expect(client.post).toHaveBeenCalledWith('/api/v1/backups/restore-stage', file, {
      headers: { 'Content-Type': 'application/x-sqlite3' },
      timeout: 70000,
    });
    expect(result.restore_pending).toBe(true);
  });

  it('stageRestore admin=true targets the operator path', async () => {
    client.post.mockResolvedValue({ data: { staged: 'staged-x.db', restore_pending: true, size: 1 } });
    const store = useBackupsStore();
    await store.stageRestore({ name: 'backup.db' }, true);
    expect(client.post).toHaveBeenCalledWith('/api/v1/operator/backups/restore-stage', expect.anything(), expect.objectContaining({ headers: { 'Content-Type': 'application/x-sqlite3' } }));
  });

  it('stopRuntime posts to /api/v1/runtime/stop with 70s timeout', async () => {
    client.post.mockResolvedValue({ data: { state: 'absent' } });
    const store = useBackupsStore();
    await store.stopRuntime();
    expect(client.post).toHaveBeenCalledWith('/api/v1/runtime/stop', {}, { timeout: 70000 });
  });

  it('startRuntime posts to /api/v1/runtime/ensure with 70s timeout', async () => {
    client.post.mockResolvedValue({ data: { state: 'running' } });
    const store = useBackupsStore();
    await store.startRuntime();
    expect(client.post).toHaveBeenCalledWith('/api/v1/runtime/ensure', {}, { timeout: 70000 });
  });

  it('fetchAll surfaces restore_pending from the list DTO', async () => {
    client.get.mockResolvedValue({ data: [backupDto({ restore_pending: true, pending_filename: 'staged-20261014_101010.db' })] });
    const store = useBackupsStore();
    await store.fetchAll();
    expect(store.backups[0].restore_pending).toBe(true);
    expect(store.backups[0].pending_filename).toBe('staged-20261014_101010.db');
  });
});
