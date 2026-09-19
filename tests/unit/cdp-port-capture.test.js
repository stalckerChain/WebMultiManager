/**
 * Behavioral CDP endpoint tests (production runtime modules only).
 * Verifies trusted CDP access stays inside runtime/service boundary and that
 * public DTOs never expose CDP endpoints. No source-text assertions.
 */

import { describe, it, expect, vi } from 'vitest';
import { CurrentProcessBrowserRuntime } from '../../src/runtime/current-process-runtime';
import { BrowserInstanceState } from '../../src/runtime/browser-runtime';
import { BrowserLifecycleService } from '../../src/services/browser-lifecycle';

describe('CDP endpoint — runtime boundary behavior', () => {
  it('running instance exposes CDP only via trusted runtime method', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    runtime.registry.setInternalData(id, { cdpEndpoint: 'http://127.0.0.1:9123' });
    const endpoint = await runtime.getCdpEndpoint(id);
    expect(endpoint).toBe('http://127.0.0.1:9123');
  });

  it('stopped/failed instances refuse CDP access', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    runtime.registry.setInternalData(id, { cdpEndpoint: 'http://127.0.0.1:9123' });
    runtime.registry.markStopped(id);
    await expect(runtime.getCdpEndpoint(id)).rejects.toThrow();
  });

  it('public status DTO never contains CDP endpoint', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    runtime.registry.setInternalData(id, { cdpEndpoint: 'http://127.0.0.1:9123' });
    const store = new Map([['p1', { id: 'p1', status: 'running', pid: 1 }]]);
    const service = new BrowserLifecycleService({
      runtime,
      profileQueries: {
        getById: (pid) => store.get(pid) || null,
        updateStatus: vi.fn(), updatePid: vi.fn(),
      },
      logQueries: { add: vi.fn() },
      broadcaster: vi.fn(),
      serviceLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const dto = await service.getStatus({ profileId: 'p1' });
    expect(JSON.stringify(dto)).not.toContain('9123');
    expect(JSON.stringify(dto)).not.toContain('127.0.0.1');
    expect(dto.browser_instance_id).toBe(id);
  });

  it('unexpected-exit terminal event carries no CDP/endpoint data', () => {
    const events = [];
    const runtime = new CurrentProcessBrowserRuntime({ onTerminalEvent: (e) => events.push(e) });
    const id = runtime.registry.createInstance('p1');
    runtime.registry.markRunning(id);
    runtime.registry.setInternalData(id, { cdpEndpoint: 'http://127.0.0.1:9123' });
    runtime._handleUnexpectedExit(id, 'p1', 1, null, null, null);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).not.toContain('9123');
  });
});
