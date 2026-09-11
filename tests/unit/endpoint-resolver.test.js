import { describe, it, expect, beforeEach } from 'vitest';
import {
  getHttpBase,
  getWsBase,
  getResolverError,
  resetResolver,
  resolveEndpoints,
} from '../../gui/src/renderer/api/endpoint-resolver.js';

describe('Endpoint Resolver', () => {
  beforeEach(() => resetResolver());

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

    it('VITE_API_BASE overrides both http and ws (http)', () => {
      const result = resolveEndpoints({
        window: { location: { protocol: 'http:', host: 'localhost' } },
        env: { VITE_API_BASE: 'http://localhost:3000' },
      });
      expect(result.http).toBe('http://localhost:3000');
      expect(result.ws).toBe('ws://localhost:3000');
    });

    it('VITE_API_BASE overrides both http and ws (https)', () => {
      const result = resolveEndpoints({
        window: { location: { protocol: 'https:', host: 'example.com' } },
        env: { VITE_API_BASE: 'https://api.example.com' },
      });
      expect(result.http).toBe('https://api.example.com');
      expect(result.ws).toBe('wss://api.example.com');
    });

    it('VITE_API_BASE with embedded credentials returns error', () => {
      const result = resolveEndpoints({
        window: { location: { protocol: 'https:', host: 'example.com' } },
        env: { VITE_API_BASE: 'http://user:pass@localhost:3000' },
      });
      expect(result.error).toBe('VITE_API_BASE must not contain credentials');
      expect(result.http).toBe('');
      expect(result.ws).toBe('');
    });

    it('VITE_API_BASE with invalid URL returns error', () => {
      const result = resolveEndpoints({
        window: { location: { protocol: 'https:', host: 'example.com' } },
        env: { VITE_API_BASE: 'not-a-url' },
      });
      expect(result.error).toBeTruthy();
      expect(result.http).toBe('');
    });
  });

  describe('cached getters (global window)', () => {
    let originalWindow;

    beforeEach(() => {
      originalWindow = globalThis.window;
    });

    afterEach(() => {
      globalThis.window = originalWindow;
      resetResolver();
    });

    it('getHttpBase() uses global window for same-origin', () => {
      globalThis.window = { location: { protocol: 'https:', host: 'example.com' } };
      expect(getHttpBase()).toBe('');
    });

    it('getWsBase() uses global window for same-origin', () => {
      globalThis.window = { location: { protocol: 'https:', host: 'example.com' } };
      expect(getWsBase()).toBe('wss://example.com');
    });

    it('getResolverError() returns null for valid config', () => {
      globalThis.window = { location: { protocol: 'https:', host: 'example.com' } };
      expect(getResolverError()).toBeNull();
    });
  });
});
