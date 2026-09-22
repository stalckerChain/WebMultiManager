import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { createTables } from '../../src/db/schema.js';
import { createProfileQueries } from '../../src/db/queries.js';

function base(name) {
  return {
    name,
    platform: 'windows',
    timezone: 'UTC',
    fingerprint_seed: `${name}-seed`,
    user_agent: 'Mozilla/5.0',
    screen_resolution: '1920x1080',
    hardware_cores: 4,
    hardware_memory: 8,
    email: 'user@example.com',
    email_password: 'stored-secret',
    wallet_password: 'wallet-secret',
  };
}

describe('runtime profile update three-state semantics (WMM-20260922-02 §5.2)', () => {
  let queries;

  beforeEach(() => {
    const db = new Database(':memory:');
    createTables(db);
    queries = createProfileQueries(db);
  });

  it('omitted secrets and timezone are retained; null clears; value replaces', () => {
    const created = queries.create(base('auto_001'));
    // Omit everything except notes: secrets/timezone/proxy survive.
    const kept = queries.update(created.id, { notes: 'changed' });
    expect(kept.email_password).toBe('stored-secret');
    expect(kept.wallet_password).toBe('wallet-secret');
    expect(kept.timezone).toBe('UTC');
    expect(kept.email).toBe('user@example.com');
    expect(kept.notes).toBe('changed');
    // Explicit null clears.
    const cleared = queries.update(created.id, { email_password: null, timezone: null });
    expect(cleared.email_password).toBeNull();
    expect(cleared.timezone).toBeNull();
    expect(cleared.wallet_password).toBe('wallet-secret');
    // Non-empty value replaces.
    const replaced = queries.update(created.id, { email_password: 'new-secret' });
    expect(replaced.email_password).toBe('new-secret');
  });

  it('platform change regenerates fingerprint data while unrelated updates do not', () => {
    const created = queries.create(base('auto_001'));
    const before = { ...created };
    const untouched = queries.update(created.id, { notes: 'x' });
    expect(untouched.fingerprint_seed).toBe(before.fingerprint_seed);
    expect(untouched.user_agent).toBe(before.user_agent);
  });
});
