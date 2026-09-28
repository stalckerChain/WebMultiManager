import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

// Owner-type persistence and owner-aware cleanup (WMM-20260930-01 §4.4):
// automation starts record a true automation lease (no second lock, no
// hardcoded manual), manual callers cannot steal or stop it, and the owning
// executor can stop exactly its own instance.
const { BrowserLifecycleService } = require('../../src/services/browser-lifecycle');
const { createTables } = require('../../src/db/schema');
const { createProfileQueries } = require('../../src/db/queries');
const { createBrowserLifecycleQueries } = require('../../src/db/browser-instances');

const PROFILE_ID = '11111111-1111-4111-8111-111111111111';
const INSTANCE_ID = '44444444-4444-4444-8444-444444444444';
const OWNER_ID = 'automation:run-1:task-1';

function makeDb(status = 'stopped') {
  const db = new Database(':memory:');
  createTables(db);
  db.prepare("INSERT INTO profiles (id, number, name, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory, extensions, tags, notes, status) VALUES (?, 1, 'p', 'seed', 'windows', 'ua', '1280x800', 2, 4, '[]', '[]', '', ?)").run(PROFILE_ID, status);
  return db;
}

function nullLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function serviceWith(db, runtime) {
  return new BrowserLifecycleService({
    runtime,
    db,
    profileQueries: createProfileQueries(db),
    logQueries: { add: vi.fn() },
    broadcaster: vi.fn(),
    serviceLogger: nullLogger(),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('browser lifecycle automation ownership (WMM-20260930-01)', () => {
  it('persists a true automation lease and forwards the owner to the runtime', async () => {
    const db = makeDb();
    const starts = [];
    const runtime = {
      start: vi.fn(async (args) => {
        starts.push(args);
        return { browserInstanceId: args.browserInstanceId };
      }),
      getCdpEndpoint: vi.fn(async () => 'http://127.0.0.1:9222'),
      getRegistry: () => ({ findActiveByProfileId: () => null }),
    };
    const service = serviceWith(db, runtime);
    service._getBrowserPath = async () => '/bin/sh';
    const result = await service.start({ profileId: PROFILE_ID, ownerType: 'automation', ownerId: OWNER_ID });

    expect(result.browser_instance_id).toBeTruthy();
    const lc = createBrowserLifecycleQueries(db);
    const lease = lc.getLease(PROFILE_ID);
    expect(lease.owner_type).toBe('automation');
    expect(lease.owner_id).toBe(OWNER_ID);
    expect(lease.browser_instance_id).toBe(result.browser_instance_id);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ profileId: PROFILE_ID, ownerType: 'automation', ownerId: OWNER_ID });
    db.close();
  });

  it('rejects a manual start on an automation lease without touching the runtime', async () => {
    const db = makeDb('running');
    const lc = createBrowserLifecycleQueries(db);
    lc.acquire(PROFILE_ID, { ownerType: 'automation', ownerId: OWNER_ID, browserInstanceId: INSTANCE_ID });
    const runtime = {
      start: vi.fn(async () => { throw new Error('must not spawn'); }),
      getRegistry: () => ({ findActiveByProfileId: () => null }),
    };
    const service = serviceWith(db, runtime);
    await expect(service.start({ profileId: PROFILE_ID })).rejects.toMatchObject({ code: 'PROFILE_BUSY' });
    expect(runtime.start).not.toHaveBeenCalled();
    // The automation lease is untouched by the manual attempt.
    expect(lc.getLease(PROFILE_ID).owner_type).toBe('automation');
    db.close();
  });

  it('lets the owning executor stop its instance and release only its lease', async () => {
    const db = makeDb('running');
    const lc = createBrowserLifecycleQueries(db);
    lc.acquire(PROFILE_ID, { ownerType: 'automation', ownerId: OWNER_ID, browserInstanceId: INSTANCE_ID });
    const runtime = {
      stop: vi.fn(async () => ({ browserInstanceId: INSTANCE_ID })),
      getRegistry: () => ({ findActiveByProfileId: () => ({ browserInstanceId: INSTANCE_ID }) }),
    };
    const service = serviceWith(db, runtime);
    const result = await service.stop({ profileId: PROFILE_ID, expectedOwnerType: 'automation', expectedOwnerId: OWNER_ID });
    expect(result.status).toBe('stopped');
    expect(runtime.stop).toHaveBeenCalledWith(INSTANCE_ID);
    expect(lc.getLease(PROFILE_ID)).toBeNull();
    expect(db.prepare('SELECT status FROM profiles WHERE id = ?').get(PROFILE_ID).status).toBe('stopped');
    db.close();
  });

  it('rejects a stop with a mismatched automation owner and keeps the lease', async () => {
    const db = makeDb('running');
    const lc = createBrowserLifecycleQueries(db);
    lc.acquire(PROFILE_ID, { ownerType: 'automation', ownerId: OWNER_ID, browserInstanceId: INSTANCE_ID });
    const runtime = {
      stop: vi.fn(async () => ({ browserInstanceId: INSTANCE_ID })),
      getRegistry: () => ({ findActiveByProfileId: () => ({ browserInstanceId: INSTANCE_ID }) }),
    };
    const service = serviceWith(db, runtime);
    await expect(
      service.stop({ profileId: PROFILE_ID, expectedOwnerType: 'automation', expectedOwnerId: 'automation:run-1:other-task' }),
    ).rejects.toMatchObject({ code: 'PROFILE_BUSY' });
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(lc.getLease(PROFILE_ID).owner_id).toBe(OWNER_ID);
    db.close();
  });
});
