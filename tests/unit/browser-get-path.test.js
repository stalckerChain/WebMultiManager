import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const BROWSER_JS = new URL('../../src/api/browser.js', import.meta.url);
const LIFECYCLE = new URL('../../src/services/browser-lifecycle.js', import.meta.url);

describe('Browser — getBrowserPath source-level invariants (moved to lifecycle)', () => {
  const lifecycle = readFileSync(LIFECYCLE, 'utf-8');

  it('uses USERPROFILE before HOME on Windows', () => {
    expect(lifecycle).toMatch(/process\.env\.USERPROFILE\s*\|\|\s*process\.env\.HOME/);
  });

  it('does NOT use HOME before USERPROFILE', () => {
    expect(lifecycle).not.toMatch(/process\.env\.HOME\s*\|\|\s*process\.env\.USERPROFILE/);
  });

  it('guards against empty home path', () => {
    expect(lifecycle).toMatch(/if\s*\(\s*!home\s*\)/);
  });

  it('getBrowserPath uses fs.promises.readdir and fs.promises.access', () => {
    expect(lifecycle).toContain('fs.promises.readdir');
    expect(lifecycle).toContain('fs.promises.access');
  });
});
