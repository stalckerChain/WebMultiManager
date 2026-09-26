import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mock import.meta.env for runtime tests
vi.mock('../../gui/src/renderer/api/endpoint-resolver.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    // Expose internal for testing
  };
});

import {
  getHttpBase,
  getWsBase,
  resetResolver,
  resolveEndpoints,
} from '../../gui/src/renderer/api/endpoint-resolver.js';

describe('Endpoint Resolver', () => {
  let originalWindow;

  beforeEach(() => {
    resetResolver();
    originalWindow = globalThis.window;
  });

  afterEach(() => {
    globalThis.window = originalWindow;
    resetResolver();
  });

  describe('resolveEndpoints (pure function)', () => {
    it('returns empty http/ws when no window', () => {
      expect(resolveEndpoints({})).toEqual({ http: '', ws: '' });
    });

    it('same-origin with https → wss', () => {
      const result = resolveEndpoints({
        window: { location: { protocol: 'https:', host: 'example.com' } },
      });
      expect(result.http).toBe('');
      expect(result.ws).toBe('wss://example.com');
    });

    it('same-origin with http → ws', () => {
      const result = resolveEndpoints({
        window: { location: { protocol: 'http:', host: 'localhost:8080' } },
      });
      expect(result.http).toBe('');
      expect(result.ws).toBe('ws://localhost:8080');
    });

  });

  describe('cached getters (global window, no env)', () => {
    it('getHttpBase() uses global window for same-origin', () => {
      globalThis.window = { location: { protocol: 'https:', host: 'example.com' } };
      expect(getHttpBase()).toBe('');
    });

    it('getWsBase() uses global window for same-origin', () => {
      globalThis.window = { location: { protocol: 'https:', host: 'example.com' } };
      expect(getWsBase()).toBe('wss://example.com');
    });

  });

});
