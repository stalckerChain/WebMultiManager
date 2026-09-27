'use strict';

/**
 * Public profile/proxy/extension serializers (WMM-20260922-02 §5.2).
 *
 * The runtime may return inherited full profile objects internally, but the
 * control plane never relays them blindly. These serializers preserve every
 * value the existing profile UI needs and omit:
 * - account secret values (email_password, twitter_password,
 *   twitter_auth_token, discord_password, discord_token, wallet_password);
 * - proxy password/URL credentials;
 * - profile_path, filesystem paths, PID/display, CDP/VNC/websockify
 *   endpoints, Docker metadata, runtime token, fingerprint_seed;
 * - internal stack traces / raw errors.
 *
 * For every secret write field the public DTO carries only an unambiguous
 * boolean presence flag (`has_*`); the value itself never appears.
 * No Express/Docker dependency; safe to unit-test in isolation.
 */

const SECRET_FIELDS = Object.freeze([
  'email_password',
  'twitter_password',
  'twitter_auth_token',
  'discord_password',
  'discord_token',
  'wallet_password',
]);

const SECRET_PRESENCE_FLAGS = Object.freeze({
  email_password: 'has_email_password',
  twitter_password: 'has_twitter_password',
  twitter_auth_token: 'has_twitter_auth_token',
  discord_password: 'has_discord_password',
  discord_token: 'has_discord_token',
  wallet_password: 'has_wallet_password',
});

function hasSecretValue(value) {
  return typeof value === 'string' ? value.length > 0 : value !== null && value !== undefined && value !== '';
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string');
  if (typeof value !== 'string' || value.length === 0) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function parseExtensions(value) {
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string' || typeof v === 'number');
  if (typeof value !== 'string' || value.length === 0) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string' || typeof v === 'number') : [];
  } catch {
    return [];
  }
}

function textOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function intOrNull(value) {
  return Number.isInteger(value) ? value : null;
}

/**
 * Serialize one runtime profile row into the stable public DTO.
 * Returns null when the row is not a plain object (caller maps it to
 * RUNTIME_UNAVAILABLE instead of relaying it).
 */
function serializeProfile(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (typeof row.id !== 'string' || typeof row.name !== 'string') return null;
  const out = {
    id: row.id,
    number: intOrNull(row.number),
    name: row.name,
    platform: typeof row.platform === 'string' ? row.platform : null,
    timezone: textOrNull(row.timezone),
    status: typeof row.status === 'string' ? row.status : 'stopped',
    proxy_id: row.proxy_id === null || row.proxy_id === undefined ? null : row.proxy_id,
    extensions: parseExtensions(row.extensions),
    tags: parseJsonArray(row.tags),
    notes: typeof row.notes === 'string' ? row.notes : '',
    email: textOrNull(row.email),
    twitter_username: textOrNull(row.twitter_username),
    twitter_email: textOrNull(row.twitter_email),
    discord_username: textOrNull(row.discord_username),
    discord_email: textOrNull(row.discord_email),
    wallet_evm_address: textOrNull(row.wallet_evm_address),
    wallet_sol_address: textOrNull(row.wallet_sol_address),
    user_agent: textOrNull(row.user_agent),
    screen_resolution: textOrNull(row.screen_resolution),
    hardware_cores: intOrNull(row.hardware_cores),
    hardware_memory: intOrNull(row.hardware_memory),
    created_at: typeof row.created_at === 'string' ? row.created_at : null,
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
  };
  for (const field of SECRET_FIELDS) {
    out[SECRET_PRESENCE_FLAGS[field]] = hasSecretValue(row[field]);
  }
  return out;
}

function serializeProfileList(body) {
  if (!Array.isArray(body)) return null;
  const out = [];
  for (const row of body) {
    const item = serializeProfile(row);
    if (!item) return null;
    out.push(item);
  }
  return out;
}

/**
 * Serialize one runtime proxy row into safe reference metadata.
 * Never returns username/password/rotation credentials or last_ip.
 */
function serializeProxy(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (row.id === undefined || row.id === null) return null;
  return {
    id: row.id,
    type: typeof row.type === 'string' ? row.type : null,
    host: typeof row.host === 'string' ? row.host : null,
    port: intOrNull(row.port),
    has_auth: !!(row.username || row.password),
    location: textOrNull(row.location),
    is_active: row.is_active === 0 || row.is_active === false ? false : true,
  };
}

function serializeProxyList(body) {
  if (!Array.isArray(body)) return null;
  const out = [];
  for (const row of body) {
    const item = serializeProxy(row);
    if (!item) return null;
    out.push(item);
  }
  return out;
}

/**
 * Serialize one runtime extension entry into safe metadata.
 * Never returns the server filesystem path.
 */
function serializeExtension(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (typeof row.id !== 'string') return null;
  // Older runtime images returned no state; treat their reference-only list
  // as valid during rolling deployment, while v1 mutation responses require
  // the runtime catalogue's explicit state.
  if (row.state !== undefined && (typeof row.state !== 'string' || !['valid', 'invalid'].includes(row.state))) return null;
  return {
    id: row.id,
    name: typeof row.name === 'string' ? row.name : String(row.id),
    version: typeof row.version === 'string' ? row.version : null,
    description: typeof row.description === 'string' ? row.description : '',
    enabled: row.enabled === true,
    state: row.state || 'valid',
    createdAt: typeof row.createdAt === 'string' ? row.createdAt : null,
    updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : null,
  };
}

function serializeExtensionList(body) {
  if (!Array.isArray(body)) return null;
  const out = [];
  for (const row of body) {
    const item = serializeExtension(row);
    if (!item) return null;
    out.push(item);
  }
  return out;
}

module.exports = {
  SECRET_FIELDS,
  SECRET_PRESENCE_FLAGS,
  serializeProfile,
  serializeProfileList,
  serializeProxy,
  serializeProxyList,
  serializeExtension,
  serializeExtensionList,
};
