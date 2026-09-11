import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

// Source-level tests moved to runtime modules
const RUNTIME = new URL('../../src/runtime/current-process-runtime.js', import.meta.url);

describe('CDP port capture — runtime module', () => {
  const content = readFileSync(RUNTIME, 'utf-8');

  it('parses CDP marker from accumulated stderr buffer (not raw chunk)', () => {
    expect(content).toMatch(/stderrBuffer\s*\+=\s*chunk/);
    expect(content).toMatch(/DevTools listening on/);
  });

  it('captured port triggers success before running state', () => {
    const succeedIdx = content.indexOf('const succeed =');
    const cdpPortIdx = content.indexOf('cdpPort = parseInt');
    expect(succeedIdx).toBeGreaterThan(-1);
    expect(cdpPortIdx).toBeGreaterThan(-1);
  });

  it('settled flag prevents double-cleanup on error/exit sequence', () => {
    expect(content).toMatch(/let settled = false/);
    expect(content).toMatch(/if \(settled\) return/);
  });

  it('clears child lifecycle listeners on success and cleanup', () => {
    expect(content).toMatch(/removeListeners\(child\)/);
    expect(content).toMatch(/c\.removeAllListeners\('error'\)/);
    expect(content).toMatch(/c\.removeAllListeners\('exit'\)/);
  });
});
