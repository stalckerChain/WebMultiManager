import { describe, it, expect } from 'vitest';

const {
  MAX_COOKIE_IMPORT_BYTES,
  MAX_COOKIE_COUNT,
  parseCookieImportString,
  serializeCookiesToNetscape,
} = require('../../src/cookie/parse-cookies.js');

function jsonCookie(overrides = {}) {
  return {
    name: 'session', value: 'abc123', domain: '.example.com', path: '/', ...overrides,
  };
}

describe('cookie import parser (in-memory, WMM-20260928-02)', () => {
  it('parses a valid JSON array without touching the filesystem', () => {
    const content = JSON.stringify([jsonCookie(), jsonCookie({ name: 'token', value: 'xyz', httpOnly: true, secure: true })]);
    const result = parseCookieImportString('json', content);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      name: 'session', value: 'abc123', domain: '.example.com', path: '/',
      expires: -1, httpOnly: false, secure: false, sameSite: 'Lax',
    });
    expect(result[1].httpOnly).toBe(true);
    expect(result[1].secure).toBe(true);
  });

  it('accepts { cookies: [...] } and Playwright expirationDate/http_only shapes', () => {
    const content = JSON.stringify({
      cookies: [{ name: 'a', value: 'b', domain: 'example.com', expirationDate: 1893456000, http_only: 1, same_site: 'Strict' }],
    });
    const result = parseCookieImportString('json', content);
    expect(result[0].expires).toBe(1893456000);
    expect(result[0].httpOnly).toBe(true);
    expect(result[0].sameSite).toBe('Strict');
  });

  it('parses valid Netscape content', () => {
    const content = '# Netscape HTTP Cookie File\n.example.com\tTRUE\t/\tTRUE\t0\tsession\tabc123\n';
    const result = parseCookieImportString('netscape', content);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ name: 'session', value: 'abc123', domain: '.example.com', httpOnly: true, secure: true });
  });

  it('rejects unknown formats', () => {
    for (const format of ['txt', 'xml', '', null, undefined, 'JSON']) {
      try {
        parseCookieImportString(format, '[]');
        expect.unreachable();
      } catch (err) {
        expect(err.code).toBe('INVALID_COOKIE_INPUT');
      }
    }
  });

  it('rejects malformed JSON, non-array shapes and short Netscape lines', () => {
    for (const content of ['{oops', '{ "not": "array" }', '"str"', '42', 'null']) {
      expect(() => parseCookieImportString('json', content)).toThrowError(
        expect.objectContaining({ code: 'INVALID_COOKIE_INPUT' }),
      );
    }
    expect(() => parseCookieImportString('netscape', '.example.com\tTRUE\t/\n'))
      .toThrowError(expect.objectContaining({ code: 'INVALID_COOKIE_INPUT' }));
  });

  it('rejects invalid fields without echoing untrusted content', () => {
    const secretValue = 'super-secret-value-123';
    const cases = [
      JSON.stringify([{ ...jsonCookie(), name: '' }]),
      JSON.stringify([{ ...jsonCookie(), domain: 'http://evil.example/x' }]),
      JSON.stringify([{ ...jsonCookie(), value: secretValue, sameSite: 'Evil' }]),
      JSON.stringify([{ ...jsonCookie(), path: 'no-slash' }]),
    ];
    for (const content of cases) {
      try {
        parseCookieImportString('json', content);
        expect.unreachable();
      } catch (err) {
        expect(err.code).toBe('INVALID_COOKIE_INPUT');
        expect(String(err.message)).not.toContain(secretValue);
      }
    }
  });

  it('rejects oversized input and over-count queues', () => {
    const big = `["${'x'.repeat(MAX_COOKIE_IMPORT_BYTES)}"]`;
    expect(() => parseCookieImportString('json', big))
      .toThrowError(expect.objectContaining({ code: 'INVALID_COOKIE_INPUT' }));
    const many = JSON.stringify(Array.from({ length: MAX_COOKIE_COUNT + 1 }, (_, i) => jsonCookie({ name: `c${i}` })));
    expect(() => parseCookieImportString('json', many))
      .toThrowError(expect.objectContaining({ code: 'INVALID_COOKIE_INPUT' }));
  });

  it('serializes list and netscape shapes to Netscape text', () => {
    const text = serializeCookiesToNetscape([
      { name: 'a', value: 'b', domain: '.example.com', path: '/', expires: 0, http_only: true, secure: false },
      { name: 'c', value: 'd', domain: 'x.test', httpOnly: false, secure: true, expires: 5, path: '/api' },
    ]);
    expect(text.split('\n')).toHaveLength(2);
    expect(text).toContain('.example.com\tTRUE\t/\tFALSE\t0\ta\tb');
    expect(text).toContain('x.test\tFALSE\t/api\tTRUE\t5\tc\td');
  });
});
