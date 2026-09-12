import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const BROWSER_JS = new URL('../../src/api/browser.js', import.meta.url);
const LIFECYCLE = new URL('../../src/services/browser-lifecycle.js', import.meta.url);

describe('Browser — profile-info tab (functional moved to router)', () => {
  const browser = readFileSync(BROWSER_JS, 'utf-8');

  it('openProfileInfoTab is exported', () => {
    expect(browser).toMatch(/module\.exports\.openProfileInfoTab/);
  });

  it('uses existing CDP client primitives', () => {
    expect(browser).toContain('cdpClient.discoverWsUrl');
  });

  it('checks cdpPort before touching CDP', () => {
    expect(browser).toContain('if (!cdpPort)');
  });

  it('reuses an existing blank tab when present', () => {
    expect(browser).toMatch(/blankTarget/);
  });
});

describe('Browser — lifecycle integration', () => {
  const lifecycle = readFileSync(LIFECYCLE, 'utf-8');

  it('start lifecycle includes profile-info tab after autologin', () => {
    expect(lifecycle).toContain('openProfileInfoTab');
  });

  it('start lifecycle calls applyProfileCookies before extensions', () => {
    const cookieIdx = lifecycle.indexOf('_applyProfileCookies');
    const extIdx = lifecycle.indexOf('_loadExtensionsViaCDP');
    expect(cookieIdx).toBeGreaterThan(-1);
    expect(extIdx).toBeGreaterThan(cookieIdx);
  });

  it('start lifecycle includes manual autologin dispatch', () => {
    expect(lifecycle).toContain('_runManualAutologin');
  });
});
