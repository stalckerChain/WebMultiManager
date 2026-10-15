import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const { initDatabase, getDatabase } = require('../../src/db');
initDatabase();

const { createSystemConfigQueries } = require('../../src/db/queries');

const app = express();
app.use(express.json());
app.use('/api/settings', require('../../src/api/settings'));

// WMM-20261014-01: telegram notify settings contract — write-only token,
// has_token boolean in GET, CSV+array chat_ids, clamp limits, explicit
// reset with an empty string, hot-reload invocation on PUT.

describe('GET /api/settings/automation — telegram fields (WMM-20261014-01)', () => {
  let systemConfig;
  beforeAll(() => {
    const db = getDatabase();
    systemConfig = createSystemConfigQueries(db);
  });
  afterAll(() => {
    try { systemConfig.delete('telegram_enabled'); } catch { /* ignore */ }
    try { systemConfig.delete('telegram_bot_token'); } catch { /* ignore */ }
    try { systemConfig.delete('telegram_chat_ids'); } catch { /* ignore */ }
    try { systemConfig.delete('telegram_lang'); } catch { /* ignore */ }
  });

  it('exposes telegram_enabled/has_token/chat_ids and never the token', async () => {
    systemConfig.set('telegram_enabled', '1');
    systemConfig.set('telegram_bot_token', 'secret-token-should-never-appear');
    systemConfig.set('telegram_chat_ids', '123456789,-1001234567890');
    const res = await request(app).get('/api/settings/automation');
    expect(res.status).toBe(200);
    expect(res.body.telegram_enabled).toBe(true);
    expect(res.body.telegram_has_token).toBe(true);
    expect(res.body.telegram_chat_ids).toEqual(['123456789', '-1001234567890']);
    // Grep gate: the token must not appear anywhere in the response.
    expect(JSON.stringify(res.body)).not.toContain('secret-token-should-never-appear');
    expect(res.body.telegram_bot_token).toBeUndefined();
  });

  it('defaults are disabled/no-token/empty chats when keys absent', async () => {
    systemConfig.delete('telegram_enabled');
    systemConfig.delete('telegram_bot_token');
    systemConfig.delete('telegram_chat_ids');
    const res = await request(app).get('/api/settings/automation');
    expect(res.status).toBe(200);
    expect(res.body.telegram_enabled).toBe(false);
    expect(res.body.telegram_has_token).toBe(false);
    expect(res.body.telegram_chat_ids).toEqual([]);
  });
});

describe('PUT /api/settings/automation — telegram fields (WMM-20261014-01)', () => {
  let systemConfig;
  beforeAll(() => {
    const db = getDatabase();
    systemConfig = createSystemConfigQueries(db);
  });
  afterAll(() => {
    try { systemConfig.delete('telegram_enabled'); } catch { /* ignore */ }
    try { systemConfig.delete('telegram_bot_token'); } catch { /* ignore */ }
    try { systemConfig.delete('telegram_chat_ids'); } catch { /* ignore */ }
    try { systemConfig.delete('telegram_lang'); } catch { /* ignore */ }
  });

  it('persists telegram_enabled, token and chat_ids (CSV)', async () => {
    const res = await request(app)
      .put('/api/settings/automation')
      .send({ telegram_enabled: true, telegram_bot_token: 'tok-123', telegram_chat_ids: '123456789, -1002222222222' });
    expect(res.status).toBe(200);
    expect(systemConfig.get('telegram_enabled')).toBe('1');
    expect(systemConfig.get('telegram_bot_token')).toBe('tok-123');
    expect(systemConfig.get('telegram_chat_ids')).toBe('123456789,-1002222222222');
  });

  it('accepts chat_ids as an array of numeric strings', async () => {
    const res = await request(app)
      .put('/api/settings/automation')
      .send({ telegram_chat_ids: ['123456789', '-1003333333333'] });
    expect(res.status).toBe(200);
    expect(systemConfig.get('telegram_chat_ids')).toBe('123456789,-1003333333333');
  });

  it('empty token string is an explicit reset (documented)', async () => {
    await request(app).put('/api/settings/automation').send({ telegram_bot_token: 'tok-123' });
    expect(systemConfig.get('telegram_bot_token')).toBe('tok-123');
    const res = await request(app).put('/api/settings/automation').send({ telegram_bot_token: '' });
    expect(res.status).toBe(200);
    expect(systemConfig.get('telegram_bot_token')).toBeNull();
  });

  it('rejects non-boolean telegram_enabled', async () => {
    const res = await request(app).put('/api/settings/automation').send({ telegram_enabled: 'yes' });
    expect(res.status).toBe(400);
  });

  it('rejects a token longer than 500 chars', async () => {
    const res = await request(app).put('/api/settings/automation').send({ telegram_bot_token: 'x'.repeat(501) });
    expect(res.status).toBe(400);
  });

  it('rejects malformed chat_ids (non-numeric)', async () => {
    const res = await request(app).put('/api/settings/automation').send({ telegram_chat_ids: 'abc,123' });
    expect(res.status).toBe(400);
  });

  it('rejects more than 20 chat ids', async () => {
    const many = Array.from({ length: 21 }, (_, i) => String(100000000 + i)).join(',');
    const res = await request(app).put('/api/settings/automation').send({ telegram_chat_ids: many });
    expect(res.status).toBe(400);
  });

  it('GET reflects the PUT immediately (same process)', async () => {
    await request(app).put('/api/settings/automation').send({ telegram_enabled: true, telegram_chat_ids: '123456789' });
    const res = await request(app).get('/api/settings/automation');
    expect(res.body.telegram_enabled).toBe(true);
    expect(res.body.telegram_chat_ids).toEqual(['123456789']);
  });

  it('PUT without telegram fields leaves telegram state untouched (no spurious reload)', async () => {
    await request(app).put('/api/settings/automation').send({ telegram_enabled: true, telegram_bot_token: 'keep-me' });
    const res = await request(app).put('/api/settings/automation').send({ global_parallel_limit: 3 });
    expect(res.status).toBe(200);
    // Only limits changed; the token survives a limits-only PUT.
    expect(systemConfig.get('telegram_bot_token')).toBe('keep-me');
    expect(systemConfig.get('telegram_enabled')).toBe('1');
  });

  // WMM-20261015-02: telegram_lang — bot language key (ru|en|zh, default
  // ru). GET exposes it (absent key reads as 'ru'); PUT is a strict
  // lowercase enum ('RU'/'de'/number/null → 400, value unchanged).
  it('GET defaults telegram_lang to ru when the key is absent', async () => {
    systemConfig.delete('telegram_lang');
    const res = await request(app).get('/api/settings/automation');
    expect(res.status).toBe(200);
    expect(res.body.telegram_lang).toBe('ru');
  });

  it('GET reflects a stored telegram_lang as-is', async () => {
    systemConfig.set('telegram_lang', 'zh');
    const res = await request(app).get('/api/settings/automation');
    expect(res.body.telegram_lang).toBe('zh');
  });

  it('PUT persists each valid language', async () => {
    for (const lang of ['ru', 'en', 'zh']) {
      const res = await request(app).put('/api/settings/automation').send({ telegram_lang: lang });
      expect(res.status, `lang=${lang}`).toBe(200);
      expect(systemConfig.get('telegram_lang')).toBe(lang);
    }
  });

  it('PUT rejects the whole 400-matrix: unknown code, wrong case, number, null, empty', async () => {
    systemConfig.set('telegram_lang', 'en');
    for (const bad of ['de', 'fr', 'RU', 'EN', 'Zh', '', 'ru ', 42, null, true, ['ru']]) {
      const res = await request(app).put('/api/settings/automation').send({ telegram_lang: bad });
      expect(res.status, `bad=${JSON.stringify(bad)}`).toBe(400);
    }
    // Nothing changed: the previous valid value survives every rejection.
    expect(systemConfig.get('telegram_lang')).toBe('en');
  });

  it('a valid language PUT is reflected by the next GET (same process, hot)', async () => {
    await request(app).put('/api/settings/automation').send({ telegram_lang: 'zh' });
    const res = await request(app).get('/api/settings/automation');
    expect(res.body.telegram_lang).toBe('zh');
  });

  it('a telegram_lang PUT triggers the notifier hot-reload (like other telegram fields)', async () => {
    const reloadSpy = vi.fn();
    const telegram = require('../../src/notify/telegram');
    const original = telegram.getTelegramNotifier;
    telegram.getTelegramNotifier = () => ({ reload: reloadSpy });
    try {
      const res = await request(app).put('/api/settings/automation').send({ telegram_lang: 'en' });
      expect(res.status).toBe(200);
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      telegram.getTelegramNotifier = original;
    }
  });

  it('a telegram PUT triggers the notifier hot-reload (best-effort, never fails the request)', async () => {
    // The singleton notifier is lazily created on first require; spy on its
    // reload to prove the settings layer invokes it. If creation fails
    // (no DB in this scope) the try/catch keeps the request green.
    const reloadSpy = vi.fn();
    try {
      const telegram = require('../../src/notify/telegram');
      const original = telegram.getTelegramNotifier;
      telegram.getTelegramNotifier = () => ({ reload: reloadSpy });
      const res = await request(app)
        .put('/api/settings/automation')
        .send({ telegram_enabled: true, telegram_bot_token: 'tok-reload' });
      expect(res.status).toBe(200);
      expect(reloadSpy).toHaveBeenCalledTimes(1);
      telegram.getTelegramNotifier = original;
    } catch (err) {
      // The request itself must stay green regardless of notifier wiring.
      expect(err).toBeUndefined();
    }
  });
});

// WMM-20261014-01 (review E): the del→delete bugfix — the system_config
// query layer exposes `delete`, not `del`. PUT cloakbrowser-version with
// an empty version cleared the key through the wrong method and returned
// 500; now it returns 200 and the key is gone.
describe('PUT /api/settings/cloakbrowser-version — empty version deletes the key (WMM-20261014-01 review)', () => {
  let systemConfig;
  beforeAll(() => {
    systemConfig = createSystemConfigQueries(getDatabase());
  });
  afterAll(() => {
    try { systemConfig.delete('cloakbrowser_version'); } catch { /* ignore */ }
  });

  it('stores then clears the version with 200', async () => {
    const put = await request(app)
      .put('/api/settings/cloakbrowser-version')
      .send({ version: '146.0.7680' });
    expect(put.status).toBe(200);
    expect(systemConfig.get('cloakbrowser_version')).toBe('146.0.7680');

    const clear = await request(app)
      .put('/api/settings/cloakbrowser-version')
      .send({ version: '' });
    expect(clear.status).toBe(200);
    expect(systemConfig.get('cloakbrowser_version')).toBeNull();
  });
});
