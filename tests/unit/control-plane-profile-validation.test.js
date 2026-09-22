import { describe, it, expect } from 'vitest';

const v = require('../../src/control-plane/profile-validation.js');

function validCreate() {
  return {
    name: 'Profile 1',
    platform: 'windows',
    timezone: 'UTC',
    proxy_id: 3,
    extensions: ['ext-a'],
    tags: ['t1'],
    notes: 'hello',
    email: 'user@example.com',
    email_password: 'secret',
    twitter_username: 'tw',
    wallet_evm_address: '0xabc',
  };
}

describe('control-plane profile validation', () => {
  it('accepts a valid create payload', () => {
    expect(() => v.parseOrThrow(v.profileCreateSchema, validCreate())).not.toThrow();
  });

  it('rejects profile_path, fingerprint internals and unknown fields', () => {
    for (const extra of [
      { profile_path: '/data/profiles/x' },
      { fingerprint_seed: '11111111-1111-4111-8111-111111111111' },
      { user_agent: 'UA' },
      { screen_resolution: '1x1' },
      { hardware_cores: 2 },
      { fingerprint_platform: 'windows' },
      { pid: 1 },
      { status: 'running' },
      { host: 'evil' },
      { userId: 'x' },
    ]) {
      const res = v.profileCreateSchema.safeParse({ ...validCreate(), ...extra });
      expect(res.success, JSON.stringify(extra)).toBe(false);
    }
    const upd = v.profileUpdateSchema.safeParse({ host: 'evil', port: 1 });
    expect(upd.success).toBe(false);
  });

  it('rejects empty-string secrets, accepts null as explicit clear', () => {
    for (const field of ['email_password', 'twitter_password', 'twitter_auth_token', 'discord_password', 'discord_token', 'wallet_password']) {
      expect(v.profileUpdateSchema.safeParse({ [field]: '' }).success, field).toBe(false);
      expect(v.profileUpdateSchema.safeParse({ [field]: null }).success, field).toBe(true);
      expect(v.profileUpdateSchema.safeParse({ [field]: 'new-value' }).success, field).toBe(true);
    }
  });

  it('validates profileId UUIDs strictly', () => {
    expect(v.isValidProfileId('11111111-1111-4111-8111-111111111111')).toBe(true);
    for (const bad of ['batch', 'runtime', '../../evil', '', 'not-a-uuid', '1111']) {
      expect(v.isValidProfileId(bad), bad).toBe(false);
    }
  });

  it('bounds batch count and validates assign-email', () => {
    const item = { name: 'P', platform: 'linux', timezone: 'UTC' };
    expect(v.profileBatchSchema.safeParse({ accounts: [] }).success).toBe(false);
    expect(v.profileBatchSchema.safeParse({ accounts: new Array(501).fill(item) }).success).toBe(false);
    expect(v.profileBatchSchema.safeParse({ accounts: [item] }).success).toBe(true);
    const withSecret = { ...item, profile_path: '/x' };
    expect(v.profileBatchSchema.safeParse({ accounts: [withSecret] }).success).toBe(false);
    expect(v.assignEmailSchema.safeParse({ email: 'user@example.com' }).success).toBe(true);
    expect(v.assignEmailSchema.safeParse({ email: 'not-an-email' }).success).toBe(false);
    expect(v.assignEmailSchema.safeParse({}).success).toBe(false);
  });
});
