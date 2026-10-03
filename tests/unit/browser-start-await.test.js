/**
 * Behavioral tests for start path: anti-detect args, CDP/cookie ordering hooks.
 * Exercises the real BrowserLifecycleService._buildArgs and start sequencing
 * with injected doubles. No source-text assertions.
 */

import { describe, it, expect, vi } from 'vitest';
import { BrowserLifecycleService } from '../../src/services/browser-lifecycle';
import { CurrentProcessBrowserRuntime } from '../../src/runtime/current-process-runtime';

function createServiceWithQueries() {
  const runtime = new CurrentProcessBrowserRuntime();
  const store = new Map([['p1', {
    id: 'p1', status: 'stopped', pid: null, proxy_id: null, timezone: null,
    profile_path: null, fingerprint_seed: 'seed-1', screen_resolution: '1920x1080',
    hardware_cores: '4', hardware_memory: '8', extensions: '[]',
  }]]);
  const profileQueries = {
    getById: (id) => store.get(id) || null,
    updateStatus: vi.fn((id, s) => { store.get(id).status = s; }),
    updatePid: vi.fn((id, pid) => { store.get(id).pid = pid; }),
  };
  const logQueries = { add: vi.fn() };
  const service = new BrowserLifecycleService({
    runtime,
    profileQueries,
    logQueries,
    broadcaster: vi.fn(),
    serviceLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  return { service, runtime, store, profileQueries, logQueries };
}

function baseProfile(overrides = {}) {
  return {
    id: 'p1', fingerprint_seed: 'seed-1', screen_resolution: '1920x1080',
    hardware_cores: '4', hardware_memory: '8', extensions: '[]',
    profile_path: null, proxy_id: null, timezone: null, ...overrides,
  };
}

describe('Browser start — anti-detect args (real _buildArgs)', () => {
  it('includes required cloaking flags with exact values', async () => {
    const { service } = createServiceWithQueries();
    const fakeProxyQueries = { getById: () => null };
    const args = await service._buildArgs(baseProfile(), fakeProxyQueries, 'Asia/Bishkek', null, { add: vi.fn() });
    for (const flag of [
      '--fingerprint=seed-1',
      '--resolution=1920x1080',
      '--cores=4',
      '--memory=8',
      '--lang=en-US',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-session-crashed-bubble',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
      '--fingerprint-timezone=Asia/Bishkek',
      '--fingerprint-storage-quota=10240',
      '--disable-crash-reporter',
      '--no-crash-upload',
    ]) {
      expect(args).toContain(flag);
    }
    expect(args.some((a) => a.startsWith('--fingerprint-seed='))).toBe(false);
  });

  it('emits no runtime-owned infrastructure flags (LocalXvfbRuntime owns them)', async () => {
    const { service } = createServiceWithQueries();
    const args = await service._buildArgs(baseProfile(), { getById: () => null }, 'Asia/Bishkek', null, { add: vi.fn() });
    for (const prefix of ['--remote-debugging-port', '--remote-debugging-address', '--display=', '--headless']) {
      expect(args.some((a) => a.startsWith(prefix))).toBe(false);
    }
  });

  it('falls back to Asia/Bishkek timezone (service start default)', async () => {
    const { service } = createServiceWithQueries();
    const args = await service._buildArgs(
      baseProfile({ timezone: null }), { getById: () => null }, 'Asia/Bishkek', null, { add: vi.fn() },
    );
    expect(args).toContain('--fingerprint-timezone=Asia/Bishkek');
  });

  it('adds proxy-server flag only when proxy exists', async () => {
    const { service } = createServiceWithQueries();
    const withProxy = await service._buildArgs(
      baseProfile({ proxy_id: 'px' }),
      { getById: () => ({ type: 'http', host: 'h', port: 8080, username: null, password: null }) },
      'Asia/Bishkek', null, { add: vi.fn() },
    );
    expect(withProxy.some((a) => a.startsWith('--proxy-server='))).toBe(true);
    const withoutProxy = await service._buildArgs(
      baseProfile(), { getById: () => null }, 'Asia/Bishkek', null, { add: vi.fn() },
    );
    expect(withoutProxy.some((a) => a.startsWith('--proxy-server='))).toBe(false);
  });

  it('builds the exact proven inline proxy forms (WMM-20260926-02 rev3 §3.2)', async () => {
    const { service } = createServiceWithQueries();
    const withAuth = await service._buildArgs(
      baseProfile({ proxy_id: 'px' }),
      {
        getById: () => ({
          type: 'http', host: 'h.example', port: 8080,
          username: 'proxy-user', password: 'proxy-pass',
        }),
      },
      'Asia/Bishkek', null, { add: vi.fn() },
    );
    expect(withAuth).toContain('--proxy-server=http://proxy-user:proxy-pass@h.example:8080');
    const withoutAuth = await service._buildArgs(
      baseProfile({ proxy_id: 'px' }),
      { getById: () => ({ type: 'socks5', host: 'h.example', port: 1080, username: null, password: null }) },
      'Asia/Bishkek', null, { add: vi.fn() },
    );
    expect(withoutAuth).toContain('--proxy-server=socks5://h.example:1080');
  });
});

describe('Browser start — CDP-ready before running, cookies after', () => {
  it('start() orders runtime.start -> running projection -> CDP -> cookies -> extensions', async () => {
    const { service, runtime, store } = createServiceWithQueries();
    const order = [];
    const fakeInstanceId = 'inst-uuid-1';
    runtime.start = vi.fn(async () => {
      order.push('runtime.start');
      const id = runtime.registry.createInstance('p1');
      runtime.registry.markRunning(id);
      // Rename to deterministic UUID for assertion stability.
      return { browserInstanceId: fakeInstanceId, profileId: 'p1', state: 'running' };
    });
    // Patch getCdpEndpoint to record ordering without real browser.
    runtime.getCdpEndpoint = vi.fn(async () => { order.push('cdp'); return 'http://127.0.0.1:9333'; });
    service._getBrowserPath = async () => '/tmp/fake-chrome';
    service._applyProfileCookies = vi.fn(async () => { order.push('cookies'); });
    service._loadExtensionsViaCDP = vi.fn(async () => { order.push('extensions'); });
    service._runManualAutologin = vi.fn(async () => { order.push('autologin'); });
    service._openProfileInfoTab = vi.fn(async () => {});
    const origUpdateStatus = service._resolveQueries().profileQueries.updateStatus;

    const { createRequire } = await import('module');
    const requireCjs = createRequire(import.meta.url);
    const fsCjs = requireCjs('fs');
    const osCjs = requireCjs('os');
    const pathCjs = requireCjs('path');
    const fakeBin = pathCjs.join(osCjs.tmpdir(), `fake-chrome-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    fsCjs.writeFileSync(fakeBin, 'x');
    service._getBrowserPath = async () => fakeBin;
    try {
      const result = await service.start({ profileId: 'p1' });
      expect(result.browser_instance_id).toBe(fakeInstanceId);
    } finally {
      try { fsCjs.unlinkSync(fakeBin); } catch { /* ignore */ }
    }
    void origUpdateStatus;
    expect(order).toEqual(['runtime.start', 'cdp', 'cookies', 'extensions', 'autologin']);
    expect(store.get('p1').status).toBe('running');
  });

  it('cookie values never reach logs (safe metadata only)', async () => {
    const { service } = createServiceWithQueries();
    const seen = [];
    const logQueries = { add: vi.fn((...a) => seen.push(JSON.stringify(a))) };
    service._injectedLogQueries = logQueries;
    await service._applyProfileCookiesSafeCheck?.();
    // Direct contract: cookie-inject mock returns count, service logs count only.
    const cookieInject = { applyCookiesToCdp: async () => 3 };
    service.cookieInject = cookieInject;
    await service._applyProfileCookies('p1', 9333, { info: vi.fn(), warn: vi.fn() }, logQueries);
    const blob = seen.join(' ');
    expect(blob).not.toMatch(/sessionid|secret-value/i);
  });
});
