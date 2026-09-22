import { describe, it, expect } from 'vitest';

const {
  serializeProfile,
  serializeProfileList,
  serializeProxy,
  serializeProxyList,
  serializeExtension,
  serializeExtensionList,
} = require('../../src/control-plane/profile-serializers.js');

function legacyRow() {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    number: 3,
    name: 'Profile 3',
    proxy_id: 7,
    fingerprint_seed: 'super-secret-seed',
    platform: 'windows',
    user_agent: 'Mozilla/5.0',
    screen_resolution: '1920x1080',
    hardware_cores: 4,
    hardware_memory: 8,
    extensions: JSON.stringify(['ext-a', 'ext-b']),
    tags: JSON.stringify(['tag1', 'tag2']),
    notes: 'some notes',
    status: 'stopped',
    pid: 12345,
    timezone: 'Europe/Berlin',
    email: 'user@example.com',
    email_password: 'email-secret',
    twitter_username: 'twuser',
    twitter_password: 'tw-secret',
    twitter_auth_token: 'tw-token-secret',
    twitter_email: 'tw@example.com',
    discord_username: 'dcuser',
    discord_password: 'dc-secret',
    discord_token: 'dc-token-secret',
    discord_email: 'dc@example.com',
    wallet_evm_address: '0xabc',
    wallet_sol_address: 'sol123',
    wallet_password: 'wallet-secret',
    profile_path: '/data/profiles/secret-id',
    created_at: '2026-09-22T00:00:00.000Z',
    updated_at: '2026-09-22T00:00:00.000Z',
  };
}

describe('control-plane profile serializers', () => {
  it('redacts every secret/path/runtime field but keeps UI values', () => {
    const dto = serializeProfile(legacyRow());
    const text = JSON.stringify(dto);
    for (const secret of [
      'email-secret', 'tw-secret', 'tw-token-secret', 'dc-secret',
      'dc-token-secret', 'wallet-secret', 'super-secret-seed',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toContain('/data/profiles/secret-id');
    expect(dto.profile_path).toBeUndefined();
    expect(dto.fingerprint_seed).toBeUndefined();
    expect(dto.pid).toBeUndefined();
    expect(dto.email_password).toBeUndefined();
    expect(dto.twitter_password).toBeUndefined();
    expect(dto.twitter_auth_token).toBeUndefined();
    expect(dto.discord_password).toBeUndefined();
    expect(dto.discord_token).toBeUndefined();
    expect(dto.wallet_password).toBeUndefined();
    // UI-needed values are preserved.
    expect(dto.id).toBe('11111111-1111-4111-8111-111111111111');
    expect(dto.number).toBe(3);
    expect(dto.name).toBe('Profile 3');
    expect(dto.platform).toBe('windows');
    expect(dto.timezone).toBe('Europe/Berlin');
    expect(dto.notes).toBe('some notes');
    expect(dto.email).toBe('user@example.com');
    expect(dto.twitter_username).toBe('twuser');
    expect(dto.discord_username).toBe('dcuser');
    expect(dto.wallet_evm_address).toBe('0xabc');
    expect(dto.proxy_id).toBe(7);
    expect(dto.extensions).toEqual(['ext-a', 'ext-b']);
    expect(dto.tags).toEqual(['tag1', 'tag2']);
    expect(dto.status).toBe('stopped');
    expect(dto.user_agent).toBe('Mozilla/5.0');
    expect(dto.screen_resolution).toBe('1920x1080');
    expect(dto.hardware_cores).toBe(4);
    expect(dto.hardware_memory).toBe(8);
  });

  it('returns unambiguous boolean presence flags for secrets', () => {
    const dto = serializeProfile(legacyRow());
    expect(dto.has_email_password).toBe(true);
    expect(dto.has_twitter_password).toBe(true);
    expect(dto.has_twitter_auth_token).toBe(true);
    expect(dto.has_discord_password).toBe(true);
    expect(dto.has_discord_token).toBe(true);
    expect(dto.has_wallet_password).toBe(true);
    const empty = serializeProfile({ ...legacyRow(), email_password: null, wallet_password: '' });
    expect(empty.has_email_password).toBe(false);
    expect(empty.has_wallet_password).toBe(false);
  });

  it('rejects non-object rows (mapped to RUNTIME_UNAVAILABLE upstream)', () => {
    expect(serializeProfile(null)).toBeNull();
    expect(serializeProfile('ok')).toBeNull();
    expect(serializeProfileList({ id: 'x' })).toBeNull();
    expect(serializeProfileList([legacyRow(), null])).toBeNull();
    expect(serializeProfileList([legacyRow()])).toHaveLength(1);
  });

  it('serializes proxy references without credentials', () => {
    const dto = serializeProxy({
      id: 7, type: 'http', host: 'proxy.example', port: 8080,
      username: 'user', password: 'pass', proxy_rotation_url: 'https://user:pass@rot/',
      last_ip: '9.9.9.9', is_active: 1, location: 'Berlin',
    });
    const text = JSON.stringify(dto);
    expect(text).not.toContain('pass');
    expect(text).not.toContain('9.9.9.9');
    expect(dto.username).toBeUndefined();
    expect(dto.password).toBeUndefined();
    expect(dto.proxy_rotation_url).toBeUndefined();
    expect(dto.last_ip).toBeUndefined();
    expect(dto).toMatchObject({ id: 7, type: 'http', host: 'proxy.example', port: 8080, has_auth: true });
    expect(serializeProxyList('nope')).toBeNull();
  });

  it('serializes extensions without filesystem paths', () => {
    const dto = serializeExtension({
      id: 'ext-a', name: 'Ext A', version: '1.2.3', description: 'd',
      enabled: true, path: '/data/extensions/ext-a',
    });
    expect(JSON.stringify(dto)).not.toContain('/data/extensions');
    expect(dto.path).toBeUndefined();
    expect(dto).toMatchObject({ id: 'ext-a', name: 'Ext A', version: '1.2.3', enabled: true });
    expect(serializeExtensionList('nope')).toBeNull();
  });
});
