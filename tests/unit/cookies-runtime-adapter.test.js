import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const cookiesRuntime = require('../../src/api/cookies-runtime.js');
const { setCookiesRuntimeDepsForTesting } = cookiesRuntime;

const PID = '11111111-1111-4111-8111-111111111111';

function dbCookie(overrides = {}) {
  return {
    id: 1, profile_id: PID, name: 'session', value: 's3cr3t', domain: '.example.com',
    path: '/', expires: -1, http_only: 1, secure: 0, same_site: 'Lax', ...overrides,
  };
}

function buildState({ profile = { id: PID, status: 'stopped' }, queue = [dbCookie()] } = {}) {
  const state = {
    profile,
    queue: [...queue],
    deleted: 0,
    replaced: null,
    cdpCookies: null,
    cdpShouldFail: false,
  };
  const profileQueriesFactory = () => ({
    getById: (id) => (state.profile && state.profile.id === id ? state.profile : null),
  });
  const cookieQueriesFactory = () => ({
    getByProfileId: () => [...state.queue],
    deleteByProfileId: () => { state.deleted += 1; state.queue = []; return { changes: 1 }; },
    replaceQueue: (id, items) => { state.replaced = items; state.queue = items.map((c, i) => ({ ...c, id: i + 1 })); return { count: items.length }; },
  });
  return { state, profileQueriesFactory, cookieQueriesFactory };
}

function buildApp(deps) {
  setCookiesRuntimeDepsForTesting({
    databaseProvider: () => ({}),
    ...deps,
  });
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/cookies-runtime', cookiesRuntime);
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || 500;
    res.status(status).json({ error: { code: err.code || 'INTERNAL_ERROR', message: err.message } });
  });
  return app;
}

afterEach(() => {
  setCookiesRuntimeDepsForTesting(null);
});

describe('runtime-private cookie adapter (WMM-20260928-02)', () => {
  let fixture;
  beforeEach(() => {
    fixture = buildState();
  });

  it('lists the pending queue as safe DTOs', async () => {
    const app = buildApp(fixture);
    const res = await request(app).get(`/api/cookies-runtime/${PID}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{
      name: 'session', value: 's3cr3t', domain: '.example.com', path: '/',
      expires: -1, http_only: true, secure: false, same_site: 'Lax',
    }]);
  });

  it('rejects malformed UUIDs and query strings before any DB contact', async () => {
    let contacted = 0;
    const app = buildApp({
      ...fixture,
      databaseProvider: () => { contacted += 1; return {}; },
    });
    expect((await request(app).get('/api/cookies-runtime/not-a-uuid')).status).toBe(400);
    expect((await request(app).get(`/api/cookies-runtime/${PID}?format=json`)).status).toBe(400);
    expect((await request(app).delete(`/api/cookies-runtime/${PID}?x=1`)).status).toBe(400);
    expect(contacted).toBe(0);
  });

  it('returns 404 PROFILE_NOT_FOUND for unknown profiles without raw details', async () => {
    const app = buildApp({ ...buildState({ profile: null }) });
    const res = await request(app).get(`/api/cookies-runtime/${PID}`);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('PROFILE_NOT_FOUND');
    expect(JSON.stringify(res.body)).not.toContain('s3cr3t');
  });

  it('validates import bodies and replaces the queue transactionally', async () => {
    const app = buildApp(fixture);
    const content = JSON.stringify([{ name: 'n', value: 'v', domain: 'example.com' }]);
    const res = await request(app).post(`/api/cookies-runtime/${PID}/import`).send({ format: 'json', content });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ count: 1 });
    expect(fixture.state.replaced).toHaveLength(1);
    expect(fixture.state.deleted).toBe(0);
    // Queue now holds the replacement.
    const list = await request(app).get(`/api/cookies-runtime/${PID}`);
    expect(list.body[0].name).toBe('n');
  });

  it('rejects invalid imports without touching the stored queue', async () => {
    const app = buildApp(fixture);
    for (const body of [
      { format: 'json' },
      { format: 'json', content: 'not-json', extra: 1 },
      { format: 'yaml', content: 'a: b' },
      { format: 'json', content: JSON.stringify([{ name: '', value: 'v', domain: 'example.com' }]) },
      { format: 'json', content: '' },
      'string-body',
    ]) {
      const res = await request(app).post(`/api/cookies-runtime/${PID}/import`).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_COOKIE_INPUT');
    }
    expect(fixture.state.replaced).toBeNull();
    expect(fixture.state.queue).toHaveLength(1);
  });

  it('exports the pending queue for stopped profiles without CDP contact', async () => {
    let cdpCalls = 0;
    const app = buildApp({
      ...fixture,
      cdpPortReader: () => { cdpCalls += 1; return 9999; },
    });
    const json = await request(app).get(`/api/cookies-runtime/${PID}/export/json`);
    expect(json.status).toBe(200);
    expect(json.body[0].value).toBe('s3cr3t');
    const text = await request(app).get(`/api/cookies-runtime/${PID}/export/netscape`);
    expect(text.status).toBe(200);
    expect(text.headers['content-type']).toContain('text/plain');
    expect(text.text).toContain('.example.com\tTRUE\t/\tFALSE\t-1\tsession\ts3cr3t');
    expect(cdpCalls).toBe(0);
  });

  it('exports live CDP cookies for running profiles and maps CDP failure to 503', async () => {
    const running = buildState({ profile: { id: PID, status: 'running' }, queue: [] });
    const live = [{ name: 'live', value: 'cdp-val', domain: 'live.test', path: '/', expires: 9, http_only: false, secure: true, same_site: 'Strict' }];
    const app = buildApp({
      ...running,
      cdpPortReader: () => 9123,
      cookieInject: { getCookiesFromCdp: async () => live },
    });
    const res = await request(app).get(`/api/cookies-runtime/${PID}/export/json`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ name: 'live', value: 'cdp-val', domain: 'live.test', path: '/', expires: 9, http_only: false, secure: true, same_site: 'Strict' }]);

    const failing = buildState({ profile: { id: PID, status: 'running' }, queue: [] });
    const app2 = buildApp({
      ...failing,
      cdpPortReader: () => 9123,
      cookieInject: { getCookiesFromCdp: async () => { throw new Error('ws://127.0.0.1:9123 boom'); } },
    });
    const bad = await request(app2).get(`/api/cookies-runtime/${PID}/export/json`);
    expect(bad.status).toBe(503);
    expect(bad.body.error.code).toBe('RUNTIME_UNAVAILABLE');
    expect(JSON.stringify(bad.body)).not.toContain('ws://');
    expect(JSON.stringify(bad.body)).not.toContain('boom');
  });

  it('clears the queue idempotently with 204', async () => {
    const app = buildApp(fixture);
    expect((await request(app).delete(`/api/cookies-runtime/${PID}`)).status).toBe(204);
    expect((await request(app).delete(`/api/cookies-runtime/${PID}`)).status).toBe(204);
    expect(fixture.state.deleted).toBe(2);
  });
});
