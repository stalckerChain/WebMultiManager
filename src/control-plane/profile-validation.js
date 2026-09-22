'use strict';

/**
 * Public profile input validation (WMM-20260922-02 §5.1-5.2).
 *
 * Known fields with explicit types/limits only; unknown public fields
 * (profile_path, fingerprint_seed/user_agent/screen_resolution/hardware_*,
 * fingerprint_platform, pid, status, number, container/network metadata) are
 * rejected via strict schemas. This boundary is intentionally tighter than
 * the legacy runtime router: the control plane never broadens legacy
 * validation just to make forwarding easy.
 *
 * Secret write fields (email_password, twitter_password, twitter_auth_token,
 * discord_password, discord_token, wallet_password):
 * - absent: leave stored value unchanged (router omits the key upstream);
 * - non-empty string (1..500): replace stored value;
 * - explicit null: clear stored value;
 * - empty string is rejected (clients must omit or send null).
 */

const { z } = require('zod');

const PROFILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidProfileId(value) {
  return typeof value === 'string' && PROFILE_ID_RE.test(value);
}

const platformSchema = z.enum(['windows', 'macos', 'linux']);

const secretFieldSchema = z.union([z.string().min(1).max(500), z.null()]);

const emailFieldSchema = z.union([z.string().trim().email().max(320), z.null(), z.literal('')]);

const shortNullableSchema = (max) => z.union([z.string().max(max), z.null()]);

const extensionsSchema = z.array(z.union([z.string().min(1).max(200), z.number().int().positive()])).max(200);
const tagsSchema = z.array(z.string().min(1).max(50)).max(100);
const proxyIdSchema = z.union([z.number().int().positive(), z.null()]);

const profileCreateSchema = z.object({
  name: z.string().min(1).max(100),
  platform: platformSchema,
  timezone: z.string().min(1).max(100),
  proxy_id: proxyIdSchema.optional(),
  extensions: extensionsSchema.optional(),
  tags: tagsSchema.optional(),
  notes: z.string().max(5000).optional(),
  email: emailFieldSchema.optional(),
  email_password: secretFieldSchema.optional(),
  twitter_username: shortNullableSchema(100).optional(),
  twitter_password: secretFieldSchema.optional(),
  twitter_auth_token: secretFieldSchema.optional(),
  twitter_email: emailFieldSchema.optional(),
  discord_username: shortNullableSchema(100).optional(),
  discord_password: secretFieldSchema.optional(),
  discord_token: secretFieldSchema.optional(),
  discord_email: emailFieldSchema.optional(),
  wallet_evm_address: shortNullableSchema(100).optional(),
  wallet_sol_address: shortNullableSchema(100).optional(),
  wallet_password: secretFieldSchema.optional(),
}).strict();

const profileUpdateSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  platform: platformSchema.optional(),
  timezone: z.union([z.string().min(1).max(100), z.null()]).optional(),
  proxy_id: proxyIdSchema.optional(),
  extensions: z.union([extensionsSchema, z.null()]).optional(),
  tags: z.union([tagsSchema, z.null()]).optional(),
  notes: z.union([z.string().max(5000), z.null()]).optional(),
  email: emailFieldSchema.optional(),
  email_password: secretFieldSchema.optional(),
  twitter_username: shortNullableSchema(100).optional(),
  twitter_password: secretFieldSchema.optional(),
  twitter_auth_token: secretFieldSchema.optional(),
  twitter_email: emailFieldSchema.optional(),
  discord_username: shortNullableSchema(100).optional(),
  discord_password: secretFieldSchema.optional(),
  discord_token: secretFieldSchema.optional(),
  discord_email: emailFieldSchema.optional(),
  wallet_evm_address: shortNullableSchema(100).optional(),
  wallet_sol_address: shortNullableSchema(100).optional(),
  wallet_password: secretFieldSchema.optional(),
}).strict();

const profileBatchItemSchema = z.object({
  name: z.string().min(1).max(100),
  platform: platformSchema,
  timezone: z.union([z.string().max(100), z.null()]).optional(),
  proxy_id: proxyIdSchema.optional(),
  extensions: extensionsSchema.optional(),
  tags: tagsSchema.optional(),
  notes: z.string().max(5000).optional(),
  email: emailFieldSchema.optional(),
  email_password: secretFieldSchema.optional(),
  twitter_username: shortNullableSchema(100).optional(),
  twitter_password: secretFieldSchema.optional(),
  twitter_auth_token: secretFieldSchema.optional(),
  twitter_email: emailFieldSchema.optional(),
  discord_username: shortNullableSchema(100).optional(),
  discord_password: secretFieldSchema.optional(),
  discord_token: secretFieldSchema.optional(),
  discord_email: emailFieldSchema.optional(),
  wallet_evm_address: shortNullableSchema(100).optional(),
  wallet_sol_address: shortNullableSchema(100).optional(),
  wallet_password: secretFieldSchema.optional(),
}).strict();

const profileBatchSchema = z.object({
  accounts: z.array(profileBatchItemSchema).min(1).max(500),
}).strict();

const assignEmailSchema = z.object({
  email: z.string().trim().email().max(320),
}).strict();

function invalidInput(message) {
  const err = new Error(message || 'Invalid profile input');
  err.code = 'INVALID_PROFILE_INPUT';
  return err;
}

function parseOrThrow(schema, body) {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw invalidInput('Invalid profile input');
  }
  return result.data;
}

function bodyByteSize(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value === undefined ? null : value), 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

module.exports = {
  PROFILE_ID_RE,
  isValidProfileId,
  profileCreateSchema,
  profileUpdateSchema,
  profileBatchItemSchema,
  profileBatchSchema,
  assignEmailSchema,
  parseOrThrow,
  invalidInput,
  bodyByteSize,
};
