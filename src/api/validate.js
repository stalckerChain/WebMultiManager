const { z } = require('zod');
const path = require('path');

function validate(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({
        error: 'Ошибка валидации',
        details: result.error.issues.map(i => ({
          field: i.path.join('.'),
          message: i.message,
        })),
      });
    }
    req.body = result.data;
    next();
  };
}

// --- Profiles ---

const profileCreateSchema = z.object({
  name: z.string().min(1, 'name обязателен').max(100),
  platform: z.enum(['windows', 'macos', 'linux']),
  timezone: z.string().min(1, 'timezone обязателен'),
  proxy_id: z.number().int().positive().nullable().optional(),
  extensions: z.any().optional(),
  tags: z.any().optional(),
  notes: z.string().max(5000).optional(),
  email: z.string().email().nullable().optional(),
  email_password: z.string().max(500).nullable().optional(),
  twitter_username: z.string().max(100).nullable().optional(),
  twitter_password: z.string().max(500).nullable().optional(),
  twitter_auth_token: z.string().max(500).nullable().optional(),
  twitter_email: z.string().email().nullable().optional(),
  discord_username: z.string().max(100).nullable().optional(),
  discord_password: z.string().max(500).nullable().optional(),
  discord_token: z.string().max(500).nullable().optional(),
  discord_email: z.string().email().nullable().optional(),
  wallet_evm_address: z.string().max(100).nullable().optional(),
  wallet_sol_address: z.string().max(100).nullable().optional(),
  wallet_password: z.string().max(500).nullable().optional(),
  profile_path: z.string().max(1024).nullable().optional().refine(
    v => !v || path.isAbsolute(v),
    'profile_path must be an absolute path'
  ),
});

const profileUpdateSchema = z.object({
  name: z.string().min(1, 'name обязателен').max(100).optional(),
  platform: z.enum(['windows', 'macos', 'linux']).optional(),
  timezone: z.string().max(100).nullable().optional(),
  proxy_id: z.number().int().positive().nullable().optional(),
  extensions: z.any().optional(),
  tags: z.any().optional(),
  notes: z.string().max(5000).nullable().optional(),
  email: z.any().optional(),
  email_password: z.any().optional(),
  twitter_username: z.any().optional(),
  twitter_password: z.any().optional(),
  twitter_auth_token: z.any().optional(),
  twitter_email: z.any().optional(),
  discord_username: z.any().optional(),
  discord_password: z.any().optional(),
  discord_token: z.any().optional(),
  discord_email: z.any().optional(),
  wallet_evm_address: z.any().optional(),
  wallet_sol_address: z.any().optional(),
  wallet_password: z.any().optional(),
  fingerprint_seed: z.string().uuid('fingerprint_seed должен быть UUID').optional(),
  user_agent: z.string().min(1, 'user_agent обязателен в fingerprint-наборе').max(1000).optional(),
  screen_resolution: z.string().regex(/^\d+x\d+$/, 'screen_resolution должен быть в формате WxH').optional(),
  hardware_cores: z.number().int().min(0).max(128).optional(),
  hardware_memory: z.number().int().min(0).max(1024).optional(),
  fingerprint_platform: z.enum(['windows', 'macos', 'linux']).optional(),
  profile_path: z.string().max(1024).nullable().optional().refine(
    v => !v || path.isAbsolute(v),
    'profile_path must be an absolute path'
  ),
}).passthrough().superRefine((data, ctx) => {
  const fpFields = ['fingerprint_seed', 'user_agent', 'screen_resolution', 'hardware_cores', 'hardware_memory', 'fingerprint_platform'];
  const present = fpFields.filter(f => data[f] !== undefined);
  if (present.length > 0 && present.length < fpFields.length) {
    ctx.addIssue({
      code: 'custom',
      path: ['fingerprint_seed'],
      message: 'fingerprint-набор должен передаваться полностью',
    });
  }
});

const profileBatchSchema = z.object({
  accounts: z.array(z.object({
    name: z.string().min(1, 'name обязателен').max(100),
    platform: z.enum(['windows', 'macos', 'linux']),
    proxy_id: z.number().int().positive().nullable().optional(),
    extensions: z.any().optional(),
    tags: z.any().optional(),
    notes: z.string().max(5000).optional(),
    timezone: z.string().nullable().optional(),
    email: z.string().email().nullable().optional(),
    email_password: z.string().max(500).nullable().optional(),
    twitter_username: z.string().max(100).nullable().optional(),
    twitter_password: z.string().max(500).nullable().optional(),
    twitter_auth_token: z.string().max(500).nullable().optional(),
    twitter_email: z.string().email().nullable().optional(),
    discord_username: z.string().max(100).nullable().optional(),
    discord_password: z.string().max(500).nullable().optional(),
    discord_token: z.string().max(500).nullable().optional(),
    discord_email: z.string().email().nullable().optional(),
    wallet_evm_address: z.string().max(100).nullable().optional(),
    wallet_sol_address: z.string().max(100).nullable().optional(),
    wallet_password: z.string().max(500).nullable().optional(),
    profile_path: z.string().max(1024).nullable().optional().refine(
      v => !v || path.isAbsolute(v),
      'profile_path must be an absolute path'
    ),
  })).min(1, 'accounts должен содержать хотя бы 1 элемент').max(500, 'максимум 500 профилей за раз'),
});

const assignEmailSchema = z.object({
  email: z.string().trim().email().max(320),
});

const accountSetupBaseSchema = z.object({
  id: z.string().uuid().optional(),
});

const accountSetupSchema = z.discriminatedUnion('mode', [accountSetupBaseSchema.extend({
  mode: z.literal('create'),
  count: z.number().int().min(1).max(500),
  start_number: z.number().int().min(1).optional(),
  timezone: z.string().min(1).max(100),
  extension_id: z.string().min(1).max(200),
  assign_emails: z.boolean().optional().default(true),
  password: z.string().min(1).max(500),
}), accountSetupBaseSchema.extend({
  mode: z.literal('distribute'),
  profile_ids: z.array(z.string().uuid()).min(1).max(500).optional(),
})]);

// --- Proxies ---

const proxyCreateSchema = z.object({
  type: z.enum(['http', 'https', 'socks5']),
  host: z.string().min(1, 'host обязателен').max(255),
  port: z.number().int().min(1, 'port обязателен').max(65535),
  username: z.string().max(200).nullable().optional(),
  password: z.string().max(200).nullable().optional(),
  proxy_rotation_url: z.string().max(2000).nullable().optional().refine(v => !v || z.string().url().safeParse(v).success, 'невалидный URL'),
  location: z.string().max(50).nullable().optional(),
});

const proxyUpdateSchema = proxyCreateSchema.partial();

const proxyImportSchema = z.object({
  text: z.string().min(1, 'text обязателен').max(100000, 'максимум 100KB текста'),
});

const distributePreviewSchema = z.object({
  mode: z.enum(['used', 'all']),
  // WMM-20261013-02 review A: zod strips unknown keys по умолчанию —
  // без явного поля клиентский operation_id (идемпотентный старт)
  // молча терялся. Optional UUID; legacy-роутер поле игнорирует.
  operation_id: z.string().uuid().optional(),
});

const distributeSchema = z.object({
  mode: z.enum(['used', 'all']),
  working_proxy_ids: z.array(z.number().int().positive()),
});

// --- Browser ---

const browserTypeSchema = z.object({
  text: z.string().min(1, 'text обязателен').max(10000, 'максимум 10000 символов'),
});

// --- Projects ---

const projectUpdateSchema = z.object({
  display_name: z.string().max(200).optional(),
  is_active: z.number().int().min(0).max(1).optional(),
  default_config: z.string().max(50000).optional(),
  module_path: z.string().max(500).optional(),
  class_name: z.string().max(200).optional(),
});

// --- Runs ---

const runCreateSchema = z.object({
  name: z.string().max(200).optional(),
  parallel_limit: z.number().int().min(1).max(50).optional(),
});

// --- Batch auto-create wizard (WMM-20261011-07) ---
// Count 1..500 (owner verdict), one timezone, one Zerion extension id and
// one wallet password shared by the batch. Zerion must be an enabled
// extension (gate lives in the router); email is never accepted here.
const batchAutoCreateSchema = z.object({
  count: z.number().int().min(1).max(500),
  timezone: z.string().min(1).max(100),
  extension_id: z.string().min(1).max(200),
  wallet_password: z.string().min(1).max(500),
}).strict();

// --- Cookies ---

const cookieImportSchema = z.object({
  format: z.enum(['json', 'netscape']),
  content: z.string().min(1, 'content обязателен').max(500000, 'максимум 500KB'),
});

module.exports = {
  validate,
  profileCreateSchema,
  profileUpdateSchema,
  profileBatchSchema,
  batchAutoCreateSchema,
  assignEmailSchema,
  accountSetupSchema,
  proxyCreateSchema,
  proxyUpdateSchema,
  proxyImportSchema,
  distributePreviewSchema,
  distributeSchema,
  browserTypeSchema,
  projectUpdateSchema,
  runCreateSchema,
  cookieImportSchema,
};
