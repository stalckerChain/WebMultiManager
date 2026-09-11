/**
 * Behavioral tests for BrowserLifecycleService.
 * Tests the Express-independent lifecycle service.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { BrowserLifecycleService } from '../../src/services/browser-lifecycle';
import { CurrentProcessBrowserRuntime } from '../../src/runtime/current-process-runtime';

describe('BrowserLifecycleService — structure', () => {
  it('requires a runtime instance', () => {
    expect(() => new BrowserLifecycleService({})).toThrow();
  });

  it('accepts runtime via constructor', () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const service = new BrowserLifecycleService({ runtime });
    expect(service.runtime).toBe(runtime);
  });
});

describe('BrowserLifecycleService — start validation', () => {
  it('throws ProfileNotFoundError for non-existent profile', async () => {
    const runtime = new CurrentProcessBrowserRuntime();
    const service = new BrowserLifecycleService({ runtime });

    // Mock database
    vi.doMock('../../src/db', () => ({
      getDatabase: () => ({
        prepare: () => ({
          get: () => null,
          run: () => {},
        }),
      }),
      createProfileQueries: () => ({
        getById: () => null,
        updateStatus: () => {},
      }),
      createProxyQueries: () => ({}),
      createLogQueries: () => ({}),
    }));

    await expect(service.start({
      profileId: 'nonexistent',
      body: {},
      query: {},
    })).rejects.toThrow();
  });
});
