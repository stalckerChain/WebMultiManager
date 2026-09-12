import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const LIFECYCLE = new URL('../../src/services/browser-lifecycle.js', import.meta.url);
const RUNTIME = new URL('../../src/runtime/current-process-runtime.js', import.meta.url);
const BROWSER_JS = new URL('../../src/api/browser.js', import.meta.url);

describe('Browser — anti-detect args and retry logic (moved to lifecycle service)', () => {
  const lifecycle = readFileSync(LIFECYCLE, 'utf-8');

  it('--fingerprint-timezone is passed as browser arg', () => {
    expect(lifecycle).toContain('--fingerprint-timezone=');
  });

  it('--fingerprint= is used instead of legacy --fingerprint-seed=', () => {
    expect(lifecycle).toContain("'--fingerprint=' + profile.fingerprint_seed");
  });

  it('--fingerprint-seed is not passed to the browser', () => {
    expect(lifecycle).not.toContain('--fingerprint-seed');
  });

  it('--fingerprint-storage-quota=10240 is passed as browser arg', () => {
    expect(lifecycle).toContain("'--fingerprint-storage-quota=10240'");
  });

  it('--lang=en-US is passed as browser arg', () => {
    expect(lifecycle).toContain("'--lang=en-US'");
  });

  it('--no-first-run is passed as browser arg', () => {
    expect(lifecycle).toContain("'--no-first-run'");
  });

  it('--no-default-browser-check is passed as browser arg', () => {
    expect(lifecycle).toContain("'--no-default-browser-check'");
  });

  it('--disable-session-crashed-bubble is passed as browser arg', () => {
    expect(lifecycle).toContain("'--disable-session-crashed-bubble'");
  });

  it('--disable-background-timer-throttling is passed as browser arg', () => {
    expect(lifecycle).toContain("'--disable-background-timer-throttling'");
  });

  it('--disable-backgrounding-occluded-windows is passed as browser arg', () => {
    expect(lifecycle).toContain("'--disable-backgrounding-occluded-windows'");
  });

  it('--disable-renderer-backgrounding is passed as browser arg', () => {
    expect(lifecycle).toContain("'--disable-renderer-backgrounding'");
  });

  it('--disable-features=CalculateNativeWinOcclusion is passed with exact value', () => {
    expect(lifecycle).toContain("'--disable-features=CalculateNativeWinOcclusion'");
  });

  it('timezone falls back to Asia/Bishkek when profile has no timezone', () => {
    expect(lifecycle).toMatch(/timezone\s*=\s*profile\.timezone\s*\|\|\s*['"]Asia\/Bishkek['"]/);
  });
});

describe('Browser — spawn retry and CDP-ready transition (moved to runtime)', () => {
  const runtime = readFileSync(RUNTIME, 'utf-8');

  it('spawnBrowserWithCdp logic is in runtime module', () => {
    expect(runtime).toMatch(/async _spawnWithCdp/);
  });

  it('handles async spawn error via child.on("error")', () => {
    expect(runtime).toMatch(/child\.on\('error',/);
  });

  it('retries ERR_ADDRESS_IN_USE from the async child error handler', () => {
    expect(runtime).toMatch(/err\.message\.includes\('ERR_ADDRESS_IN_USE'\)/);
  });

  it('parses CDP marker from accumulated stderr buffer', () => {
    expect(runtime).toMatch(/stderrBuffer\s*\+=\s*chunk/);
  });

  it('publishes running only after CDP-ready', () => {
    expect(runtime).toMatch(/const succeed = \(\)/);
  });

  it('removes lifecycle listeners on success and cleanup', () => {
    expect(runtime).toMatch(/c\.removeAllListeners\('error'\)/);
  });

  it('guards against double cleanup on error/exit sequence (settled flag)', () => {
    expect(runtime).toMatch(/let settled = false;/);
  });
});

describe('Browser — CDP cookie injection (moved to lifecycle service)', () => {
  const lifecycle = readFileSync(LIFECYCLE, 'utf-8');

  it('applies cookies via CDP after running state', () => {
    expect(lifecycle).toContain('applyCookiesToCdp');
  });

  it('applies cookies before extension loading', () => {
    const cookieIdx = lifecycle.indexOf('applyProfileCookies');
    const extIdx = lifecycle.indexOf('_loadExtensionsViaCDP');
    expect(cookieIdx).toBeGreaterThan(-1);
    expect(extIdx).toBeGreaterThan(cookieIdx);
  });

  it('logs only safe metadata during CDP injection (no cookie values)', () => {
    expect(lifecycle).toContain('cookieCount');
  });
});
