import { describe, it, expect } from 'vitest';
import { parseBatchAccounts } from '../../gui/src/renderer/utils/batch-accounts.js';

describe('batch account payload parsing (import dialog)', () => {
  it('accepts a valid JSON array', () => {
    const text = JSON.stringify([
      { name: 'A', platform: 'windows', timezone: 'UTC' },
      { name: 'B', platform: 'linux', timezone: 'UTC', tags: ['x'] },
    ]);
    const result = parseBatchAccounts(text);
    expect(result.error).toBeUndefined();
    expect(result.accounts).toHaveLength(2);
  });

  it('rejects malformed JSON and bad counts', () => {
    expect(parseBatchAccounts('not json').error).toBe('invalid-json');
    expect(parseBatchAccounts('{}').error).toBe('count');
    expect(parseBatchAccounts('[]').error).toBe('count');
    expect(parseBatchAccounts(JSON.stringify(new Array(501).fill({ name: 'A', platform: 'linux' }))).error).toBe('count');
  });

  it('rejects invalid items with an indexed message', () => {
    const badPlatform = JSON.stringify([{ name: 'A', platform: 'dos', timezone: 'UTC' }]);
    expect(parseBatchAccounts(badPlatform).error).toContain('#1');
    const badName = JSON.stringify([{ name: '', platform: 'windows', timezone: 'UTC' }]);
    expect(parseBatchAccounts(badName).error).toContain('#1');
  });
});
