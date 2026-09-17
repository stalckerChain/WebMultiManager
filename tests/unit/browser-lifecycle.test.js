/**
 * Behavioral tests for BrowserLifecycleService.
 * Tests the Express-independent lifecycle service structure.
 */

import { describe, it, expect, vi } from 'vitest';

describe('BrowserLifecycleService — structure', () => {
  it('requires a runtime instance', () => {
    const { BrowserLifecycleService } = require('../../src/services/browser-lifecycle');
    expect(() => new BrowserLifecycleService({})).toThrow();
  });

  it('accepts runtime via constructor', () => {
    const { BrowserLifecycleService } = require('../../src/services/browser-lifecycle');
    const { CurrentProcessBrowserRuntime } = require('../../src/runtime/current-process-runtime');
    const runtime = new CurrentProcessBrowserRuntime();
    const service = new BrowserLifecycleService({ runtime });
    expect(service.runtime).toBe(runtime);
  });
});
