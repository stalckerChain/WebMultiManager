import { describe, it, expect } from 'vitest';

const {
  serializeProxyExportText,
  serializeProxyExportJson,
  serializeProxyCheckSelectedResult,
} = require('../../src/control-plane/proxy-serializers.js');

// Owner DTO ровно в том виде, в каком его отдаёт serializeProxyList
// (WMM-20260926-02 rev3 §3.1): credentials владельца входят в DTO,
// rotation/last_ip/location — никогда.
function dto(overrides = {}) {
  return {
    id: 1, type: 'http', host: 'p.example', port: 8080,
    username: null, password: null, has_auth: false, is_active: true,
    created_at: '2026-09-26T00:00:00.000Z', updated_at: '2026-09-26T00:00:00.000Z',
    ...overrides,
  };
}

// WMM-20261214-01: форматтеры export. Чистые функции: malformed → null
// (роут маппит в RUNTIME_UNAVAILABLE), формат ровно по TASK.md §5 FR2/FR3.
describe('proxy export serializers (WMM-20261214-01)', () => {
  it('text renders one URL per record, auth pair inline, trailing newline', () => {
    const text = serializeProxyExportText([
      dto({ id: 1, username: 'u1', password: 'p1', has_auth: true }),
      dto({ id: 2, type: 'socks5', host: 's.example', port: 1080 }),
      dto({ id: 3, type: 'https', host: 'x.example', port: 8443, username: 'u3', password: 'p3', has_auth: true }),
    ]);
    expect(text).toBe(
      'http://u1:p1@p.example:8080\n'
      + 'socks5://s.example:1080\n'
      + 'https://u3:p3@x.example:8443\n',
    );
  });

  it('text keeps listProxies order and returns empty string for an empty list', () => {
    expect(serializeProxyExportText([])).toBe('');
    const ordered = serializeProxyExportText([
      dto({ id: 9, host: 'second.example' }),
      dto({ id: 2, host: 'first.example' }),
    ]);
    expect(ordered).toBe('http://second.example:8080\nhttp://first.example:8080\n');
  });

  it('text rejects malformed lists instead of relaying them', () => {
    expect(serializeProxyExportText('nope')).toBeNull();
    expect(serializeProxyExportText(null)).toBeNull();
    expect(serializeProxyExportText(undefined)).toBeNull();
    expect(serializeProxyExportText({})).toBeNull();
    expect(serializeProxyExportText([dto({ port: '8080' })])).toBeNull();
    expect(serializeProxyExportText([dto({ username: 7 })])).toBeNull();
    expect(serializeProxyExportText([dto({ password: undefined })])).toBeNull();
    expect(serializeProxyExportText([dto({ is_active: 'yes' })])).toBeNull();
    expect(serializeProxyExportText([{}])).toBeNull();
    expect(serializeProxyExportText([dto(), 'row'])).toBeNull();
  });

  it('json is an array of exactly six allowlisted keys in fixed order', () => {
    const list = serializeProxyExportJson([
      dto({ id: 5, username: 'u1', password: 'p1', has_auth: true }),
      dto({ id: 6, is_active: false }),
    ]);
    expect(Array.isArray(list)).toBe(true);
    expect(list).toHaveLength(2);
    for (const item of list) {
      expect(Object.keys(item)).toEqual(['type', 'host', 'port', 'username', 'password', 'is_active']);
    }
    expect(list[0]).toEqual({
      type: 'http', host: 'p.example', port: 8080,
      username: 'u1', password: 'p1', is_active: true,
    });
    expect(list[1].is_active).toBe(false);
    expect(list[1].username).toBeNull();
    expect(list[1].password).toBeNull();
  });

  it('json never carries id/timestamps/has_auth/rotation/last_ip/location', () => {
    const raw = JSON.stringify(serializeProxyExportJson([
      dto({ username: 'u1', password: 'p1', has_auth: true }),
    ]));
    for (const banned of ['"id"', 'created_at', 'updated_at', 'has_auth', 'rotation', 'last_ip', 'location']) {
      expect(raw).not.toContain(banned);
    }
  });

  it('json returns [] for an empty list and null for malformed input', () => {
    expect(serializeProxyExportJson([])).toEqual([]);
    expect(serializeProxyExportJson({ items: [] })).toBeNull();
    expect(serializeProxyExportJson('nope')).toBeNull();
    expect(serializeProxyExportJson([dto({ host: 42 })])).toBeNull();
    expect(serializeProxyExportJson([dto(), 'row'])).toBeNull();
  });
});

// WMM-20261215-01: per-id элемент bulk-проверки. Обёртка над
// serializeProxyCheckResult: ровно пять ключей, тот же allowlist и те же
// лимиты (ip ≤200, timezone ≤64, error ≤500); malformed → null (роут
// маппит в RUNTIME_UNAVAILABLE, fail-closed).
describe('proxy check-selected serializer (WMM-20261215-01)', () => {
  it('wraps a valid check body into exactly five allowlisted keys', () => {
    const item = serializeProxyCheckSelectedResult(7, {
      ok: true, ip: '203.0.113.7', timezone: 'Europe/Berlin', error: null,
      last_ip: '9.9.9.9', extra: 'strip-me',
    });
    expect(item).toEqual({
      id: 7, ok: true, ip: '203.0.113.7', timezone: 'Europe/Berlin', error: null,
    });
    expect(Object.keys(item)).toEqual(['id', 'ok', 'ip', 'timezone', 'error']);
  });

  it('normalizes absent/null optional fields to null', () => {
    expect(serializeProxyCheckSelectedResult(1, { ok: false, error: 'PROXY_CHECK_FAILED' }))
      .toEqual({ id: 1, ok: false, ip: null, timezone: null, error: 'PROXY_CHECK_FAILED' });
    expect(serializeProxyCheckSelectedResult(2, { ok: true }))
      .toEqual({ id: 2, ok: true, ip: null, timezone: null, error: null });
    expect(serializeProxyCheckSelectedResult(3, { ok: false, ip: null, timezone: null, error: null }))
      .toEqual({ id: 3, ok: false, ip: null, timezone: null, error: null });
  });

  it('rejects malformed bodies instead of relaying them', () => {
    expect(serializeProxyCheckSelectedResult(1, null)).toBeNull();
    expect(serializeProxyCheckSelectedResult(1, 'nope')).toBeNull();
    expect(serializeProxyCheckSelectedResult(1, [])).toBeNull();
    expect(serializeProxyCheckSelectedResult(1, {})).toBeNull();
    expect(serializeProxyCheckSelectedResult(1, { ok: 'yes' })).toBeNull();
    expect(serializeProxyCheckSelectedResult(1, { ok: true, ip: 'x'.repeat(201) })).toBeNull();
    expect(serializeProxyCheckSelectedResult(1, { ok: true, timezone: 'x'.repeat(65) })).toBeNull();
    expect(serializeProxyCheckSelectedResult(1, { ok: true, error: 'x'.repeat(501) })).toBeNull();
    expect(serializeProxyCheckSelectedResult(1, { ok: true, ip: '' })).toBeNull();
    expect(serializeProxyCheckSelectedResult(1, { ok: true, timezone: 42 })).toBeNull();
    expect(serializeProxyCheckSelectedResult(1, { ok: true, error: {} })).toBeNull();
  });

  it('rejects non-canonical ids', () => {
    const body = { ok: true, ip: '203.0.113.7', timezone: 'UTC', error: null };
    for (const id of [0, -1, 1.5, '1', null, undefined, NaN]) {
      expect(serializeProxyCheckSelectedResult(id, body)).toBeNull();
    }
  });

  it('keeps boundary lengths accepted', () => {
    expect(serializeProxyCheckSelectedResult(1, { ok: true, ip: 'x'.repeat(200), timezone: 'y'.repeat(64), error: 'z'.repeat(500) }))
      .toEqual({ id: 1, ok: true, ip: 'x'.repeat(200), timezone: 'y'.repeat(64), error: 'z'.repeat(500) });
  });
});
