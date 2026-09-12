import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';

// Source-level: lifecycle service and runtime modules
const LIFECYCLE = new URL('../../src/services/browser-lifecycle.js', import.meta.url);
const RUNTIME = new URL('../../src/runtime/current-process-runtime.js', import.meta.url);
const REGISTRY = new URL('../../src/runtime/registry.js', import.meta.url);

describe('Browser — autologin source-level (moved to lifecycle service)', () => {
  const lifecycle = readFileSync(LIFECYCLE, 'utf-8');

  it('lifecycle service receives body and query from router', () => {
    expect(lifecycle).toContain('context.body');
    expect(lifecycle).toContain('context.query');
  });

  it('lifecycle service calls _runManualAutologin only for manual start (no run_id)', () => {
    expect(lifecycle).toContain('if (!runId && !walletSetup)');
  });

  it('lifecycle service imports profile wallet fields for autologin', () => {
    expect(lifecycle).toContain('walletSetup');
  });
});

describe('Browser — getBrowserPath source-level (moved to lifecycle)', () => {
  const LIFECYCLE = new URL('../../src/services/browser-lifecycle.js', import.meta.url);
  const content = readFileSync(LIFECYCLE, 'utf-8');

  it('uses USERPROFILE before HOME on Windows', () => {
    expect(content).toMatch(/process\.env\.USERPROFILE\s*\|\|\s*process\.env\.HOME/);
  });

  it('guards against empty home path', () => {
    expect(content).toMatch(/if\s*\(\s*!home\s*\)/);
  });

  it('getBrowserPath uses fs.promises.readdir and fs.promises.access', () => {
    expect(content).toContain('fs.promises.readdir');
    expect(content).toContain('fs.promises.access');
  });
});
