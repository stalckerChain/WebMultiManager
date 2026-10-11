const express = require('express');
const { getDatabase, createProfileQueries, createSystemConfigQueries } = require('../db');
const { generateFingerprint } = require('../fingerprint');
const { getCloakBrowserVersion } = require('../core/cloakbrowser-version');
const { validate, profileCreateSchema, profileUpdateSchema, profileBatchSchema, batchAutoCreateSchema } = require('./validate');
const { notFound, conflict, serverError, badRequest, asyncHandler } = require('./errors');
const { logger } = require('../logger');
const { ExtensionCatalogue } = require('../services/extension-catalogue');

function getChromeVersion(db) {
  const configQueries = createSystemConfigQueries(db);
  return getCloakBrowserVersion((key) => configQueries.get(key));
}

const router = express.Router();

function rethrowProfileError(err) {
  if (err.code === 'EMAIL_ALREADY_ASSIGNED') {
    const error = conflict('Email уже назначен другому профилю');
    error.code = err.code;
    error.details = err.details;
    throw error;
  }
  if (err.code === 'PROFILE_EMAIL_ALREADY_SET') {
    const error = conflict('Email уже задан для профиля');
    error.code = err.code;
    throw error;
  }
  throw err;
}

router.get('/', (req, res) => {
  const db = getDatabase();
  const profiles = createProfileQueries(db).getAll();
  res.json(profiles);
});

router.get('/:id', (req, res) => {
  const db = getDatabase();
  const profile = createProfileQueries(db).getById(req.params.id);

  if (!profile) {
    throw notFound('Профиль');
  }

  res.json(profile);
});

router.post('/batch', validate(profileBatchSchema), (req, res) => {
  const db = getDatabase();
  const queries = createProfileQueries(db);
  const chromeVersion = getChromeVersion(db);

  const { accounts } = req.body;

  const insertBatch = db.transaction((items) => {
    return items.map((acct) => {
      const fingerprint = generateFingerprint(acct.platform, chromeVersion);
      return queries.create({
        name: acct.name,
        platform: acct.platform,
        proxy_id: acct.proxy_id,
        extensions: acct.extensions,
        tags: acct.tags,
        notes: acct.notes,
        timezone: acct.timezone,
        email: acct.email,
        email_password: acct.email_password,
        twitter_username: acct.twitter_username,
        twitter_password: acct.twitter_password,
        twitter_auth_token: acct.twitter_auth_token,
        twitter_email: acct.twitter_email,
        discord_username: acct.discord_username,
        discord_password: acct.discord_password,
        discord_token: acct.discord_token,
        discord_email: acct.discord_email,
        wallet_evm_address: acct.wallet_evm_address,
        wallet_sol_address: acct.wallet_sol_address,
        wallet_password: acct.wallet_password,
        profile_path: acct.profile_path,
        fingerprint_seed: fingerprint.fingerprint_seed,
        user_agent: fingerprint.user_agent,
        screen_resolution: fingerprint.screen_resolution,
        hardware_cores: fingerprint.hardware_cores,
        hardware_memory: fingerprint.hardware_memory,
      });
    });
  });

  try {
    const created = insertBatch(accounts);
    res.status(201).json(created);
  } catch (err) {
    if (err.code === 'EMAIL_ALREADY_ASSIGNED') rethrowProfileError(err);
    throw serverError('Ошибка массового импорта', err.message);
  }
});

// WMM-20261011-07 §7.1: batch auto-create wizard. Allocates canonical
// auto_%03d names from the current max and creates N profiles in ONE
// transaction (duplicate name = transaction abort, never silent rename).
// The Zerion gate runs BEFORE any write: a disabled/absent extension
// returns 400 with zero profiles created. Email is never accepted here.
router.post('/batch-auto', validate(batchAutoCreateSchema), asyncHandler(async (req, res) => {
  const db = getDatabase();
  const queries = createProfileQueries(db);
  const chromeVersion = getChromeVersion(db);
  const { count, timezone, extension_id, wallet_password } = req.body;

  // Zerion must be a valid AND enabled extension (owner verdict §1.5).
  const catalogue = new ExtensionCatalogue({ db });
  await catalogue.init();
  const ext = catalogue.list().find((e) => e.id === extension_id);
  if (!ext || ext.state !== 'valid' || !ext.enabled) {
    throw badRequest('Zerion-расширение не найдено или отключено');
  }

  let created;
  try {
    // One fingerprint PER profile (same contract as single-create): a
    // shared fingerprint across the batch would make N accounts with
    // identical seed/UA/screen — an anti-detect defect.
    created = queries.createBatchAuto(Array.from({ length: count }, () => {
      const fp = generateFingerprint('windows', chromeVersion);
      return {
        fingerprint_seed: fp.fingerprint_seed,
        platform: fp.platform,
        user_agent: fp.user_agent,
        screen_resolution: fp.screen_resolution,
        hardware_cores: fp.hardware_cores,
        hardware_memory: fp.hardware_memory,
        extensions: [extension_id],
        timezone,
        wallet_password,
      };
    }));
  } catch (err) {
    logger.error({ err: err.message, count }, 'Batch auto-create failed');
    // Concurrent batch claimed the same auto_NNN name: UNIQUE violation
    // inside the allocator namespace → 409 (conflict), not a 500.
    if (/UNIQUE/i.test(String(err.message))) {
      throw conflict('Имя профиля уже занято конкурентной пачкой');
    }
    throw serverError('Ошибка пакетного создания профилей', err.message);
  }

  // Response never carries wallet_password (serializeProfile drops it),
  // only the presence flag.
  res.status(201).json(created.map((p) => ({
    id: p.id,
    number: p.number,
    name: p.name,
    platform: p.platform,
    timezone: p.timezone,
    extensions: JSON.parse(p.extensions || '[]'),
    has_wallet_password: !!p.wallet_password,
  })));
}));

router.post('/', validate(profileCreateSchema), (req, res) => {
  const db = getDatabase();
  const queries = createProfileQueries(db);
  const chromeVersion = getChromeVersion(db);

  const { name, proxy_id, platform, extensions, tags, notes, timezone, email, email_password, twitter_username, twitter_password, twitter_auth_token, twitter_email, discord_username, discord_password, discord_token, discord_email, wallet_evm_address, wallet_sol_address, wallet_password, profile_path } = req.body;

  const fingerprint = generateFingerprint(platform, chromeVersion);
  
  let profile;
  try {
    profile = queries.create({
    name,
    proxy_id,
    fingerprint_seed: fingerprint.fingerprint_seed,
    platform: fingerprint.platform,
    user_agent: fingerprint.user_agent,
    screen_resolution: fingerprint.screen_resolution,
    hardware_cores: fingerprint.hardware_cores,
    hardware_memory: fingerprint.hardware_memory,
    extensions,
    tags,
    notes,
    timezone,
    email,
    email_password,
    twitter_username,
    twitter_password,
    twitter_auth_token,
    twitter_email,
    discord_username,
    discord_password,
    discord_token,
    discord_email,
    wallet_evm_address,
    wallet_sol_address,
    wallet_password,
    profile_path,
    });
  } catch (err) {
    rethrowProfileError(err);
  }

  res.status(201).json(profile);
});

router.put('/:id', validate(profileUpdateSchema), (req, res) => {
  const db = getDatabase();
  const queries = createProfileQueries(db);
  const profile = queries.getById(req.params.id);

  if (!profile) {
    throw notFound('Профиль');
  }

  const body = req.body;
  const toNull = (v) => (v === '' || v === undefined) ? null : v;
  // WMM-20260922-02 §5.2: three-state write semantics for clearable fields.
  // absent (undefined) retains the stored value, explicit null clears it,
  // '' keeps the legacy clear behavior. toNull conflates absent with clear
  // and must not be used for these fields anymore.
  const toUndef = (v) => (v === undefined ? undefined : (v === '' ? null : v));

  const { name, proxy_id, platform, extensions, tags, notes, timezone, email, email_password, twitter_username, twitter_password, twitter_auth_token, twitter_email, discord_username, discord_password, discord_token, discord_email, wallet_evm_address, wallet_sol_address, wallet_password, profile_path, fingerprint_seed, user_agent, screen_resolution, hardware_cores, hardware_memory, fingerprint_platform } = body;

  const chromeVersion = getChromeVersion(db);

  let fingerprint = null;

  if (fingerprint_seed !== undefined) {
    const effectivePlatform = platform !== undefined ? platform : profile.platform;
    if (fingerprint_platform !== effectivePlatform) {
      throw badRequest('fingerprint_platform не совпадает с выбранной платформой');
    }
    fingerprint = {
      fingerprint_seed,
      user_agent,
      screen_resolution,
      hardware_cores,
      hardware_memory,
    };
  } else if (platform && platform !== profile.platform) {
    fingerprint = generateFingerprint(platform, chromeVersion);
  }

  let updated;
  try {
    updated = queries.update(req.params.id, {
    name: toNull(name),
    proxy_id: proxy_id !== undefined ? proxy_id : profile.proxy_id,
    platform: toNull(platform),
    user_agent: fingerprint ? fingerprint.user_agent : null,
    screen_resolution: fingerprint ? fingerprint.screen_resolution : null,
    hardware_cores: fingerprint ? fingerprint.hardware_cores : null,
    hardware_memory: fingerprint ? fingerprint.hardware_memory : null,
    fingerprint_seed: fingerprint ? fingerprint.fingerprint_seed : null,
    extensions: toNull(extensions),
    tags: toNull(tags),
    notes: toNull(notes),
    timezone: toUndef(timezone),
    email: toUndef(email),
    email_password: toUndef(email_password),
    twitter_username: toUndef(twitter_username),
    twitter_password: toUndef(twitter_password),
    twitter_auth_token: toUndef(twitter_auth_token),
    twitter_email: toUndef(twitter_email),
    discord_username: toUndef(discord_username),
    discord_password: toUndef(discord_password),
    discord_token: toUndef(discord_token),
    discord_email: toUndef(discord_email),
    wallet_evm_address: toUndef(wallet_evm_address),
    wallet_sol_address: toUndef(wallet_sol_address),
    wallet_password: toUndef(wallet_password),
    profile_path: profile_path !== undefined ? toNull(profile_path) : profile.profile_path,
    });
  } catch (err) {
    rethrowProfileError(err);
  }

  res.json(updated);
});

router.post('/:id/assign-email', validate(require('./validate').assignEmailSchema), (req, res) => {
  const queries = createProfileQueries(getDatabase());
  try {
    const profile = queries.assignEmail(req.params.id, req.body.email);
    if (!profile) throw notFound('Профиль');
    res.json(profile);
  } catch (err) {
    rethrowProfileError(err);
  }
});

router.delete('/:id', (req, res) => {
  const db = getDatabase();
  const queries = createProfileQueries(db);
  const profile = queries.getById(req.params.id);

  if (!profile) {
    throw notFound('Профиль');
  }

  if (profile.status !== 'stopped') {
    throw conflict('Невозможно удалить запущенный профиль');
  }

  // Active manual lease blocks delete (WMM-20260922-03 §4.2 rule 5), even if
  // the legacy status projection already reads stopped.
  try {
    const { createBrowserLifecycleQueries } = require('../db/browser-instances');
    const lc = createBrowserLifecycleQueries(db);
    if (lc.getLease(req.params.id) || lc.getActiveForProfile(req.params.id)) {
      throw conflict('Невозможно удалить запущенный профиль');
    }
  } catch (err) {
    if (err && (err.status === 409 || err.code === 'PROFILE_BUSY')) throw err;
    // Missing tables or other lookup failure: fall through to legacy check.
  }

  try {
    queries.delete(req.params.id);
    try {
      const { removeQueuedGroupsForProfile } = require('../services/profile-slot-queue');
      removeQueuedGroupsForProfile(req.params.id);
    } catch (_e) { /* ignore */ }
  } catch (err) {
    logger.error({ profileId: req.params.id, err: err.message }, 'Ошибка удаления профиля');
    throw conflict('Не удалось удалить профиль. Убедитесь, что он не используется в задачах');
  }

  res.status(204).send();
});

router.post('/:id/regenerate', (req, res) => {
  const db = getDatabase();
  const queries = createProfileQueries(db);
  const profile = queries.getById(req.params.id);

  if (!profile) {
    throw notFound('Профиль');
  }

  const chromeVersion = getChromeVersion(db);
  const fingerprint = generateFingerprint(profile.platform, chromeVersion);
  
  db.prepare(`
    UPDATE profiles 
    SET fingerprint_seed = ?,
        user_agent = ?,
        screen_resolution = ?,
        hardware_cores = ?,
        hardware_memory = ?
    WHERE id = ?
  `).run(
    fingerprint.fingerprint_seed,
    fingerprint.user_agent,
    fingerprint.screen_resolution,
    fingerprint.hardware_cores,
    fingerprint.hardware_memory,
    req.params.id
  );

  const updated = queries.getById(req.params.id);
  res.json(updated);
});

module.exports = router;
