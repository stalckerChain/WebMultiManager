import { beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createTables } from '../../src/db/schema.js';
import { createProfileQueries } from '../../src/db/queries.js';

function profile(name, email = null) {
  return {
    name,
    email,
    platform: 'windows',
    fingerprint_seed: `${name}-seed`,
    user_agent: 'Mozilla/5.0',
    screen_resolution: '1920x1080',
    hardware_cores: 4,
    hardware_memory: 8,
  };
}

describe('profile email assignment', () => {
  let queries;

  beforeEach(() => {
    const db = new Database(':memory:');
    createTables(db);
    queries = createProfileQueries(db);
  });

  it('normalizes email and rejects a duplicate during create', () => {
    queries.create(profile('auto_001', ' User@Example.com '));
    expect(() => queries.create(profile('auto_002', 'user@example.com')))
      .toThrow(/уже назначен/);
  });

  it('assigns only an empty email and is idempotent', () => {
    const first = queries.create(profile('auto_001'));
    const second = queries.create(profile('auto_002'));
    const assigned = queries.assignEmail(first.id, ' User@Example.com ');
    expect(assigned.email).toBe('user@example.com');
    expect(queries.assignEmail(first.id, 'user@example.com').id).toBe(first.id);
    expect(() => queries.assignEmail(second.id, 'user@example.com'))
      .toThrow(/уже назначен/);
  });

  it('does not replace a profile email with a different one', () => {
    const item = queries.create(profile('auto_001', 'first@example.com'));
    expect(() => queries.assignEmail(item.id, 'second@example.com'))
      .toThrow(/уже задан/);
    expect(queries.getById(item.id).email).toBe('first@example.com');
  });
});
