import { describe, it, expect } from 'vitest';

const { toSafeDto } = require('../../src/api/browser-lifecycle');

const PID = '11111111-1111-4111-8111-111111111111';
const IID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';

describe('runtime browser-lifecycle adapter DTO', () => {
  it('passes through the safe shape and strips internals', () => {
    const dto = toSafeDto({
      profile_id: PID,
      browser_instance_id: IID,
      state: 'running',
      updated_at: '2026-09-23T00:00:00.000Z',
      cdpEndpoint: 'http://127.0.0.1:9999',
      processIdentity: { pid: 123 },
      token: 'sekret',
    });
    expect(dto).toEqual({
      profile_id: PID,
      browser_instance_id: IID,
      state: 'running',
      updated_at: '2026-09-23T00:00:00.000Z',
    });
  });

  it('failed carries only a stable safe failure', () => {
    const dto = toSafeDto({
      profile_id: PID,
      browser_instance_id: IID,
      state: 'failed',
      updated_at: '2026-09-23T00:00:00.000Z',
      failure: { code: 'BROWSER_START_FAILED', message: 'raw cdp timeout at ws://x' },
    });
    expect(dto.failure).toEqual({ code: 'BROWSER_START_FAILED', message: 'Browser failed to start' });
    expect(JSON.stringify(dto)).not.toContain('ws://');
  });

  it('rejects malformed rows', () => {
    expect(toSafeDto(null)).toBeNull();
    expect(toSafeDto({ profile_id: 'nope', state: 'running' })).toBeNull();
    expect(toSafeDto({ profile_id: PID, state: 'hyperdrive', browser_instance_id: null, updated_at: '2026-09-23T00:00:00.000Z' })).toBeNull();
    expect(toSafeDto({ profile_id: PID, state: 'running', browser_instance_id: 'not-uuid', updated_at: '2026-09-23T00:00:00.000Z' })).toBeNull();
  });
});
