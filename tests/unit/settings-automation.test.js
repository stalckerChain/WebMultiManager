import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';

const { initDatabase, getDatabase } = require('../../src/db');
initDatabase();

const { createSystemConfigQueries } = require('../../src/db/queries');

const app = express();
app.use(express.json());
app.use('/api/settings', require('../../src/api/settings'));

// WMM-20261010-04 slice 2: the stAuto0 settings shoulder is deleted. The
// live /api/settings/automation surface is limits-only (parallelLimit /
// globalParallelLimit) with queue-notify on PUT. Limit cases below; the
// stAuto0-path cases were removed with the legacy surface.
describe('GET /api/settings/automation — limits only (WMM-20261010-04)', () => {
  it('returns parallelLimit/globalParallelLimit without stAuto0 fields', async () => {
    const res = await request(app).get('/api/settings/automation');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      parallelLimit: expect.any(Number),
      globalParallelLimit: expect.any(Number),
    });
    expect(res.body.stAuto0Path).toBeUndefined();
    expect(res.body.pythonPath).toBeUndefined();
    expect(res.body.availableProjects).toBeUndefined();
  });
});

describe('PUT /api/settings/automation — limits (WMM-20261010-04)', () => {
  let systemConfig;

  beforeAll(() => {
    const db = getDatabase();
    systemConfig = createSystemConfigQueries(db);
  });

  afterAll(() => {
    try { systemConfig.set('global_parallel_limit', '2'); } catch { /* ignore */ }
    try { systemConfig.set('parallel_limit', '2'); } catch { /* ignore */ }
  });

  it('accepts a valid global_parallel_limit and persists it', async () => {
    const res = await request(app)
      .put('/api/settings/automation')
      .send({ global_parallel_limit: 5 });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    expect(systemConfig.get('global_parallel_limit')).toBe('5');
  });

  it('accepts the parallelLimit alias (same naming convention as before)', async () => {
    const res = await request(app)
      .put('/api/settings/automation')
      .send({ parallelLimit: 7 });
    expect(res.status).toBe(200);
    expect(systemConfig.get('global_parallel_limit')).toBe('7');
  });

  it('rejects out-of-range limits with 400', async () => {
    for (const bad of [0, 21, 'abc']) {
      const res = await request(app)
        .put('/api/settings/automation')
        .send({ global_parallel_limit: bad });
      expect(res.status, `bad=${bad}`).toBe(400);
    }
  });

  it('GET reflects the persisted limit after PUT', async () => {
    await request(app).put('/api/settings/automation').send({ global_parallel_limit: 3 });
    const res = await request(app).get('/api/settings/automation');
    expect(res.body.parallelLimit).toBe(3);
    expect(res.body.globalParallelLimit).toBe(3);
  });
});
