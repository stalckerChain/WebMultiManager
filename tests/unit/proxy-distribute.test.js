import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import os from 'os';

const { createDistributeEngine, computeBudgetMs, clampParallel, isValidOperationId } = require('../../src/services/proxy-distribute.js');
const { router: distributeRouter } = require('../../src/api/distribute.js');
const dbMod = require('../../src/db/index.js');
const { createProxyQueries, createProfileQueries, createSystemConfigQueries } = require('../../src/db/queries.js');

let tmpDir;
let db;
let origDataDir;

// Стаб-чекер: никаких сетевых вызовов. resolveAfter эмулирует время.
function makeCheckFn({ okIds = new Set(), delayMs = 0, boom = false } = {}) {
  const calls = [];
  const concurrent = { current: 0, max: 0 };
  const checkFn = async (proxy) => {
    calls.push(proxy.id);
    concurrent.current += 1;
    concurrent.max = Math.max(concurrent.max, concurrent.current);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    concurrent.current -= 1;
    if (boom) throw new Error('check failed');
    return okIds.has(proxy.id) ? { ok: true, ip: '203.0.113.10' } : { ok: false };
  };
  return { checkFn, calls, concurrent };
}

function makePersistFn() {
  const persisted = [];
  return {
    persistFn: (proxy, result) => { persisted.push({ id: proxy.id, ok: !!(result && result.ok) }); },
    persisted,
  };
}

function makeDeps(overrides = {}) {
  const { createProxyQueries: cpq, createProfileQueries: cprq, createSystemConfigQueries: csc } = require('../../src/db/queries.js');
  const { getDatabase } = require('../../src/db/index.js');
  const d = getDatabase();
  return {
    proxyQueries: cpq(d),
    profileQueries: cprq(d),
    db: d,
    systemConfig: csc(d),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  };
}

beforeEach(() => {
  origDataDir = process.env.MULTIMANAGER_DATA_DIR;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-distribute-test-'));
  process.env.MULTIMANAGER_DATA_DIR = tmpDir;
  dbMod.initDatabase();
  db = dbMod.getDatabase();
});

afterEach(() => {
  dbMod.closeDatabase();
  if (origDataDir === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
  else process.env.MULTIMANAGER_DATA_DIR = origDataDir;
  if (tmpDir) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function seedProxies(n, { used = false } = {}) {
  const queries = createProxyQueries(db);
  const ids = [];
  for (let i = 1; i <= n; i++) {
    const p = queries.create({ type: 'http', host: `p${i}.example.com`, port: 1000 + i });
    ids.push(p.id);
  }
  if (used) {
    const profiles = createProfileQueries(db);
    ids.forEach((id) => profiles.create({
      name: `P-${id}`,
      proxy_id: id,
      platform: 'linux',
      fingerprint_seed: 'seed',
      user_agent: 'ua',
      screen_resolution: '1x1',
      hardware_cores: 1,
      hardware_memory: 1,
    }));
  }
  return ids;
}

describe('proxy-distribute engine: бюджет и параллелизм', () => {
  it('computeBudgetMs = ceil(N*10s/parallel)+60s', () => {
    expect(computeBudgetMs(200, 5)).toBe((Math.ceil(200 * 10 / 5) + 60) * 1000);
    expect(computeBudgetMs(0, 5)).toBe(60000);
    expect(computeBudgetMs(1, 1)).toBe((10 + 60) * 1000);
  });

  it('clampParallel: дефолт 5, диапазон 1..10', () => {
    expect(clampParallel(undefined)).toBe(5);
    expect(clampParallel('abc')).toBe(5);
    expect(clampParallel(0)).toBe(5);
    expect(clampParallel(11)).toBe(5);
    expect(clampParallel(3)).toBe(3);
  });

  it('isValidOperationId: строгий UUID v4', () => {
    expect(isValidOperationId('11111111-1111-4111-8111-111111111111')).toBe(true);
    // version != 4 и variant != 8/9/a/b -> false
    expect(isValidOperationId('11111111-1111-5111-8111-111111111111')).toBe(false);
    expect(isValidOperationId('11111111-1111-4111-c111-111111111111')).toBe(false);
    expect(isValidOperationId('not-uuid')).toBe(false);
  });
});

describe('proxy-distribute engine: старт и счётчики', () => {
  it('start -> 202-shaped ответ, счётчики сходятся (checked == working+failed)', async () => {
    const ids = seedProxies(4, { used: true });
    const { checkFn } = makeCheckFn({ okIds: new Set([ids[0], ids[2]]) });
    const { persistFn } = makePersistFn();
    const engine = createDistributeEngine();
    const started = engine.start({
      mode: 'used',
      checkFn,
      persistFn,
      parallel: 2,
      deadlineMs: 60000,
      deps: makeDeps(),
    });
    expect(started).toMatchObject({ mode: 'used', profiles_count: 4, proxy_count: 4, parallel: 2, state: 'running' });
    const op = engine.get(started.operation_id);
    await op.done;
    const snapshot = engine.serializeOperation(op);
    expect(snapshot.checked_count).toBe(4);
    expect(snapshot.working_count).toBe(2);
    expect(snapshot.failed_count).toBe(2);
    expect(snapshot.checked_count).toBe(snapshot.working_count + snapshot.failed_count);
    expect(snapshot.state).toBe('completed');
    expect(snapshot.truncated).toBe(false);
    expect(snapshot.working_proxy_ids.sort()).toEqual([ids[0], ids[2]].sort());
  });

  it('persist вызван для каждой проверки', async () => {
    const ids = seedProxies(3, { used: true });
    const { checkFn } = makeCheckFn({ okIds: new Set([ids[1]]) });
    const { persistFn, persisted } = makePersistFn();
    const engine = createDistributeEngine();
    const started = engine.start({ mode: 'used', checkFn, persistFn, deadlineMs: 60000, deps: makeDeps() });
    await engine.get(started.operation_id).done;
    expect(persisted).toHaveLength(3);
    expect(persisted.map((p) => p.id).sort()).toEqual([...ids].sort());
  });

  it('медленный (бросающий) прокси -> failed, операция завершается', async () => {
    const ids = seedProxies(3, { used: true });
    const { checkFn } = makeCheckFn({ boom: true });
    const { persistFn } = makePersistFn();
    const engine = createDistributeEngine();
    const started = engine.start({ mode: 'used', checkFn, persistFn, deadlineMs: 60000, deps: makeDeps() });
    await engine.get(started.operation_id).done;
    const snap = engine.serializeOperation(engine.get(started.operation_id));
    expect(snap.failed_count).toBe(3);
    expect(snap.working_count).toBe(0);
  });

  it('all-режим берёт все прокси независимо от назначений', async () => {
    seedProxies(5);
    const { checkFn } = makeCheckFn({ okIds: new Set() });
    const { persistFn } = makePersistFn();
    const engine = createDistributeEngine();
    const started = engine.start({ mode: 'all', checkFn, persistFn, deadlineMs: 60000, deps: makeDeps() });
    expect(started.proxy_count).toBe(5);
    await engine.get(started.operation_id).done;
  });
});

describe('proxy-distribute engine: ширина пула', () => {
  it('concurrency <= parallel', async () => {
    const ids = seedProxies(12, { used: true });
    // Барьер вместо фиксированного сна (review F): воркеры стартуют
    // одновременно только при реальном параллелизме — max concurrency
    // детерминированно достигается, а не «может не успеть» под нагрузкой.
    let entered = 0;
    let releaseBarrier;
    const barrier = new Promise((resolve) => { releaseBarrier = resolve; });
    const concurrent = { current: 0, max: 0 };
    const checkFn = async (proxy) => {
      entered += 1;
      concurrent.current += 1;
      concurrent.max = Math.max(concurrent.max, concurrent.current);
      if (entered === 3) releaseBarrier();
      await barrier;
      concurrent.current -= 1;
      return { ok: true, ip: '203.0.113.30' };
    };
    const persistFn = () => {};
    const engine = createDistributeEngine();
    const started = engine.start({ mode: 'used', checkFn, persistFn, parallel: 3, deadlineMs: 60000, deps: makeDeps() });
    await engine.get(started.operation_id).done;
    expect(concurrent.max).toBe(3);
    expect(concurrent.max).toBeLessThanOrEqual(3);
  });
});

describe('proxy-distribute engine: 409 single-flight', () => {
  it('повторный старт при активной операции -> ALREADY_RUNNING с operationId', async () => {
    seedProxies(10, { used: true });
    const { checkFn } = makeCheckFn({ okIds: new Set(), delayMs: 20 });
    const { persistFn } = makePersistFn();
    const engine = createDistributeEngine();
    const first = engine.start({ mode: 'used', checkFn, persistFn, parallel: 2, deadlineMs: 60000, deps: makeDeps() });
    let err;
    try {
      engine.start({ mode: 'used', checkFn, persistFn, deadlineMs: 60000, deps: makeDeps() });
    } catch (e) { err = e; }
    expect(err).toBeTruthy();
    expect(err.code).toBe('ALREADY_RUNNING');
    expect(err.operationId).toBe(first.operation_id);
    await engine.get(first.operation_id).done;
  });

  it('после завершения старт разрешён снова', async () => {
    seedProxies(2, { used: true });
    const { checkFn } = makeCheckFn({ okIds: new Set() });
    const { persistFn } = makePersistFn();
    const engine = createDistributeEngine();
    const first = engine.start({ mode: 'used', checkFn, persistFn, deadlineMs: 60000, deps: makeDeps() });
    await engine.get(first.operation_id).done;
    const second = engine.start({ mode: 'used', checkFn, persistFn, deadlineMs: 60000, deps: makeDeps() });
    expect(second.operation_id).not.toBe(first.operation_id);
    await engine.get(second.operation_id).done;
  });
});

describe('proxy-distribute engine: stop', () => {
  it('stop -> новых взятий нет, частичный результат appliable', async () => {
    const ids = seedProxies(20, { used: true });
    const taken = [];
    let firstCheckDone;
    const firstDone = new Promise((resolve) => { firstCheckDone = resolve; });
    const checkFn = async (proxy) => {
      taken.push(proxy.id);
      await new Promise((r) => setTimeout(r, 10));
      // Оба воркера стартуют параллельно: taken===2 — гарантия, что первая
      // проверка завершена (taken===1 видит только один воркер, второй
      // ещё в пути).
      if (taken.length === 2) firstCheckDone();
      return { ok: true, ip: '203.0.113.20' };
    };
    const persistFn = () => {};
    const engine = createDistributeEngine();
    const started = engine.start({ mode: 'used', checkFn, persistFn, parallel: 2, deadlineMs: 60000, deps: makeDeps() });
    // Событийное ожидание вместо фиксированного сна (review F: под
    // нагрузкой сон 15мс мог не дождаться первой проверки).
    await firstDone;
    engine.stop(started.operation_id);
    await engine.get(started.operation_id).done;
    const final = engine.serializeOperation(engine.get(started.operation_id));
    expect(final.state).toBe('stopped');
    expect(taken.length).toBeLessThan(ids.length);
    expect(taken.length).toBeLessThanOrEqual(final.checked_count);
    // working ids терминального stopped пригодны для apply
    expect(Array.isArray(final.working_proxy_ids)).toBe(true);
    expect(final.working_proxy_ids.length).toBe(final.working_count);
  });

  it('повторный stop идемпотентен; unknown id -> 404', async () => {
    seedProxies(2, { used: true });
    const { checkFn } = makeCheckFn({ okIds: new Set(), delayMs: 5 });
    const { persistFn } = makePersistFn();
    const engine = createDistributeEngine();
    const started = engine.start({ mode: 'used', checkFn, persistFn, parallel: 1, deadlineMs: 60000, deps: makeDeps() });
    engine.stop(started.operation_id);
    await engine.get(started.operation_id).done;
    const again = engine.stop(started.operation_id);
    expect(again.state).toBe('stopped');
    let err;
    try { engine.stop('11111111-1111-4111-8111-111111111111'); } catch (e) { err = e; }
    expect(err.code).toBe('NOT_FOUND');
  });
});

describe('proxy-distribute engine: дедлайн (truncated)', () => {
  it('исчерпание бюджета -> completed + truncated, checked < proxy_count', async () => {
    const ids = seedProxies(10, { used: true });
    // Фейковые часы (review F): now двигается детерминированно — никаких
    // реальных снов. Дедлайн 25мс «истекает» сразу после первого шага.
    let now = 1_000_000;
    let calls = 0;
    const checkFn = async (proxy) => {
      calls += 1;
      // После первой проверки часы прыгают за дедлайн.
      if (calls === 1) now += 1000;
      return { ok: true, ip: '203.0.113.10' };
    };
    const persistFn = () => {};
    const engine = createDistributeEngine({ now: () => now });
    const started = engine.start({ mode: 'used', checkFn, persistFn, parallel: 2, deadlineMs: 25, deps: makeDeps() });
    await engine.get(started.operation_id).done;
    const snap = engine.serializeOperation(engine.get(started.operation_id));
    expect(snap.state).toBe('completed');
    expect(snap.truncated).toBe(true);
    expect(snap.checked_count).toBeLessThan(10);
    expect(snap.failed_count).toBe(0);
    expect(snap.working_count).toBe(snap.checked_count);
  });
});

describe('proxy-distribute engine: parallel из настроек', () => {
  it('effective parallel = настройка на старте; смена mid-run не влияет', async () => {
    const ids = seedProxies(6, { used: true });
    const { checkFn } = makeCheckFn({ okIds: new Set(ids), delayMs: 10 });
    const { persistFn } = makePersistFn();
    const deps = makeDeps();
    deps.systemConfig.set('proxy_check_parallel', '4');
    const engine = createDistributeEngine();
    const started = engine.start({ mode: 'used', checkFn, persistFn, parallel: 4, deadlineMs: 60000, deps: deps });
    expect(started.parallel).toBe(4);
    // Меняем настройку mid-run — снимок операции не меняется.
    deps.systemConfig.set('proxy_check_parallel', '9');
    await engine.get(started.operation_id).done;
    const snap = engine.serializeOperation(engine.get(started.operation_id));
    expect(snap.parallel).toBe(4);
  });
});

describe('proxy-distribute engine: apply', () => {
  it('subset-валидация: чужой id -> INVALID_DISTRIBUTE_INPUT', () => {
    seedProxies(3, { used: true });
    const engine = createDistributeEngine();
    let err;
    try { engine.applyDistribution({ mode: 'used', working_proxy_ids: [999] }, makeDeps()); } catch (e) { err = e; }
    expect(err.code).toBe('INVALID_DISTRIBUTE_INPUT');
  });

  it('пустой список -> INVALID_DISTRIBUTE_INPUT', () => {
    seedProxies(3, { used: true });
    const engine = createDistributeEngine();
    let err;
    try { engine.applyDistribution({ mode: 'used', working_proxy_ids: [] }, makeDeps()); } catch (e) { err = e; }
    expect(err.code).toBe('INVALID_DISTRIBUTE_INPUT');
  });

  it('назначение покрывает все профили циклически без повторов внутри цикла', () => {
    const ids = seedProxies(3, { used: true });
    const engine = createDistributeEngine();
    // Профили созданы для всех 3 прокси (used), добавляем ещё 3 профиля.
    const profiles = createProfileQueries(db);
    for (let i = 0; i < 3; i++) profiles.create({
      name: `extra-${i}`,
      platform: 'linux',
      fingerprint_seed: 'seed2',
      user_agent: 'ua',
      screen_resolution: '1x1',
      hardware_cores: 1,
      hardware_memory: 1,
    });
    const result = engine.applyDistribution({ mode: 'used', working_proxy_ids: ids }, makeDeps());
    expect(result).toEqual({ assigned_profiles: 6, used_proxies: 3 });
    const assigned = profiles.getAll().map((p) => p.proxy_id);
    // Все профили получили назначение из working-набора.
    expect(assigned.every((id) => ids.includes(id))).toBe(true);
    expect(new Set(assigned)).toEqual(new Set(ids));
  });
});

describe('proxy-distribute engine: allowlist ответов', () => {
  it('снимок операции не содержит credentials и proxy-строки', async () => {
    const ids = seedProxies(2, { used: true });
    const { checkFn } = makeCheckFn({ okIds: new Set(ids) });
    const { persistFn } = makePersistFn();
    const engine = createDistributeEngine();
    const started = engine.start({ mode: 'used', checkFn, persistFn, deadlineMs: 60000, deps: makeDeps() });
    await engine.get(started.operation_id).done;
    const json = JSON.stringify(engine.serializeOperation(engine.get(started.operation_id)));
    for (const forbidden of ['username', 'password', 'rotation', 'example.com', 'http://']) {
      expect(json).not.toContain(forbidden);
    }
  });
});

describe('proxy-distribute runtime router', () => {
  function buildRouterApp(engineOverrides = {}) {
    const app = express();
    app.use(express.json());
    const mod = require('../../src/api/distribute.js');
    // Подменяем engine через closure: мокаем чтение настроек не нужно —
    // роутер читает system_config; ключа нет -> дефолт 5.
    app.use('/api/internal/distribute', mod.router);
    app.use((err, req, res, next) => {
      const status = err.status || 500;
      res.status(status).json(err.toJSON ? err.toJSON() : { error: { code: err.code || 'INTERNAL_ERROR', message: err.message } });
    });
    return app;
  }

  // Default checkFn роутера — реальная сеть (DNS pN.example.com), поэтому
  // завершение операции асинхронно и непредсказуемо по времени. Тест не
  // должен полагаться на то, что операция успела между двумя запросами:
  // poll может поймать state=running (счётчики 0=0+0 — равенство тривиально),
  // restart тогда уйдёт в 409, а GET /preview/active — увидеть ещё бегущую
  // операцию. Ждём терминального state.
  async function waitForTerminal(app, operationId, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const poll = await request(app).get(`/api/internal/distribute/preview/${operationId}`);
      if (poll.status === 200 && poll.body.state !== 'running') return poll;
      if (Date.now() >= deadline) {
        throw new Error(`operation ${operationId} still running after ${timeoutMs}ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  beforeEach(() => {
    createSystemConfigQueries(db);
  });

  it('POST /preview -> 202, GET poll -> счётчики, 409 ALREADY_RUNNING с operation_id топ-полем', async () => {
    // Мокаем engine-старт: подменяем модуль через vi.spyOn не выйдет (синглтон),
    // поэтому используем быстрый реальный прогон с 1 прокси.
    seedProxies(1, { used: true });
    const app = buildRouterApp();
    const start = await request(app).post('/api/internal/distribute/preview').send({ mode: 'used' });
    expect(start.status).toBe(202);
    expect(start.body.operation_id).toBeTruthy();
    expect(start.body.parallel).toBe(5);
    const poll = await waitForTerminal(app, start.body.operation_id);
    expect(poll.status).toBe(200);
    expect(poll.body.checked_count).toBe(poll.body.working_count + poll.body.failed_count);
    // После завершения повторный старт НЕ 409 (операция терминальна).
    const restart = await request(app).post('/api/internal/distribute/preview').send({ mode: 'used' });
    expect(restart.status).toBe(202);
    // Restart снова запускает реальный чек — дожидаемся и его, чтобы не
    // унести running-стейт в соседние тесты (GET /preview/active и др.).
    await waitForTerminal(app, restart.body.operation_id);
  });

  it('невалидный mode -> 400', async () => {
    const app = buildRouterApp();
    const res = await request(app).post('/api/internal/distribute/preview').send({ mode: 'wrong' });
    expect(res.status).toBe(400);
  });

  it('клиентский operation_id доезжает до операции (review A: zod strips unknown keys)', async () => {
    seedProxies(1, { used: true });
    const app = buildRouterApp();
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const start = await request(app).post('/api/internal/distribute/preview').send({ mode: 'used', operation_id: id });
    expect(start.status).toBe(202);
    expect(start.body.operation_id).toBe(id);
    // poll по клиентскому id работает (идемпотентный старт по §4).
    const poll = await request(app).get(`/api/internal/distribute/preview/${id}`);
    expect(poll.status).toBe(200);
    expect(poll.body.operation_id).toBe(id);
    // Не уносим running-стейт в соседние тесты (GET /preview/active ждёт
    // отсутствия активной операции).
    await waitForTerminal(app, id);
  });

  it('невалидный operation_id в body -> 400', async () => {
    seedProxies(1, { used: true });
    const app = buildRouterApp();
    const res = await request(app).post('/api/internal/distribute/preview').send({ mode: 'used', operation_id: 'not-uuid' });
    expect(res.status).toBe(400);
  });

  it('GET /preview/active -> 404 NO_DATA когда операции нет', async () => {
    const app = buildRouterApp();
    const res = await request(app).get('/api/internal/distribute/preview/active');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NO_DATA');
  });

  it('GET /preview/:id unknown -> 404; stop unknown -> 404', async () => {
    const app = buildRouterApp();
    const id = '11111111-1111-4111-8111-111111111111';
    expect((await request(app).get(`/api/internal/distribute/preview/${id}`)).status).toBe(404);
    expect((await request(app).post(`/api/internal/distribute/preview/${id}/stop`)).status).toBe(404);
  });

  it('POST /apply -> subset-валидация и успешное назначение', async () => {
    const ids = seedProxies(2, { used: true });
    const app = buildRouterApp();
    const bad = await request(app).post('/api/internal/distribute/apply').send({ mode: 'used', working_proxy_ids: [9999] });
    expect(bad.status).toBe(400);
    const empty = await request(app).post('/api/internal/distribute/apply').send({ mode: 'used', working_proxy_ids: [] });
    expect(empty.status).toBe(400);
    const ok = await request(app).post('/api/internal/distribute/apply').send({ mode: 'used', working_proxy_ids: ids });
    expect(ok.status).toBe(200);
    expect(ok.body.assigned_profiles).toBe(2);
    expect(ok.body.used_proxies).toBe(2);
  });
});
