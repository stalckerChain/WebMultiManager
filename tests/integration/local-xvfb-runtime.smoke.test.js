/**
 * Opt-in real Linux smoke test for LocalXvfbRuntime.
 *
 * Runs ONLY when LOCAL_XVFB_RUNTIME_SMOKE=1. Ordinary `npm test` skips it.
 * Requires Linux + Xvfb + x11vnc + websockify + CloakBrowser. Uses a
 * disposable profile directory under a test-owned temp root, contacts only
 * loopback, and never prints endpoints or credentials.
 */

import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const SMOKE_ENABLED = process.env.LOCAL_XVFB_RUNTIME_SMOKE === '1';

async function resolveCloakBrowser() {
  const home = process.env.HOME || '';
  if (!home) return null;
  const cacheDir = path.join(home, '.cloakbrowser');
  let versions = [];
  try {
    versions = (await fs.promises.readdir(cacheDir))
      .filter((d) => d.startsWith('chromium-'))
      .sort()
      .reverse();
  } catch {
    return null;
  }
  for (const ver of versions) {
    const bin = path.join(cacheDir, ver, 'chrome');
    try {
      await fs.promises.access(bin, fs.constants.X_OK);
      return bin;
    } catch { /* try next */ }
  }
  return null;
}

describe.skipIf(!SMOKE_ENABLED)('local-xvfb-runtime smoke (real Linux binaries)', () => {
  it('starts one real instance, proves loopback CDP/stream, stops cleanly', async () => {
    const { createRequire } = await import('module');
    const requireCjs = createRequire(import.meta.url);
    const { LocalXvfbRuntime } = requireCjs('../../src/runtime/local-xvfb-runtime.js');
    const { resolveLocalXvfbConfig, isExecutable } = requireCjs('../../src/runtime/local-xvfb-config.js');
    const cdpClient = requireCjs('../../src/cdp/client.js');

    expect(process.platform).toBe('linux');
    const config = resolveLocalXvfbConfig(process.env);
    for (const bin of [config.xvfbBin, config.x11vncBin, config.websockifyBin]) {
      expect(isExecutable(bin), `required binary missing: ${bin}`).toBe(true);
    }
    const browserPath = await resolveCloakBrowser();
    expect(browserPath, 'CloakBrowser binary not found under ~/.cloakbrowser').toBeTruthy();

    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wmm-smoke-'));
    const profileId = `smoke-${Date.now()}`;
    const events = [];
    const runtime = new LocalXvfbRuntime({
      config,
      cdpClient,
      platform: 'linux',
      onTerminalEvent: (e) => events.push({ type: e.type, state: e.state }),
    });

    let instanceId = null;
    try {
      const started = await runtime.start({
        profileId,
        browserPath,
        args: [`--user-data-dir=${path.join(tmpRoot, 'profile')}`, '--no-first-run', '--no-default-browser-check'],
        ownerType: 'manual',
      });
      instanceId = started.browserInstanceId;
      expect(started.state).toBe('running');

      // CDP readiness against loopback only (no address leaves this assert).
      const cdpEndpoint = await runtime.getCdpEndpoint(instanceId);
      expect(new URL(cdpEndpoint).hostname).toBe('127.0.0.1');
      const wsUrl = await cdpClient.discoverWsUrl(parseInt(new URL(cdpEndpoint).port, 10));
      const ws = await cdpClient.connect(wsUrl, { timeout: 10000 });
      ws.close();

      // Internal stream target is loopback-only.
      const streamTarget = await runtime.getStreamTarget(instanceId);
      expect(new URL(streamTarget).hostname).toBe('127.0.0.1');

      const stopped = await runtime.stop(instanceId);
      expect(stopped.state).toBe('stopped');
      await runtime.cleanup(instanceId);
      expect(runtime.getRegistry().getManagedCount()).toBe(0);
      expect(runtime.monitored.size).toBe(0);
      expect(runtime.allocator.stats()).toEqual({ displays: 0, ports: 0, reservations: 0 });
    } finally {
      // Remove only the test-owned temp root.
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
      expect(fs.existsSync(tmpRoot)).toBe(false);
      try {
        if (instanceId && runtime.getRegistry().hasInstance(instanceId)) {
          await runtime.cleanup(instanceId);
        }
      } catch { /* best effort */ }
    }
  }, 120000);
});

describe.skipIf(SMOKE_ENABLED)('local-xvfb-runtime smoke gate', () => {
  it('is skipped without LOCAL_XVFB_RUNTIME_SMOKE=1', () => {
    expect(process.env.LOCAL_XVFB_RUNTIME_SMOKE).not.toBe('1');
  });
});
