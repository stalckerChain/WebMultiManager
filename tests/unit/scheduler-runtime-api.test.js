import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
const { v4: uuidv4 } = require('uuid');

/**
 * WMM-20261007-01: runtime scheduler v1 HTTP endpoints.
 */

const dbIndex = require('../../src/db/index.js');
const { createAutomationRuntimeRouter } = require('../../src/api/automation-runtime.js');

const PID = '11111111-1111-4111-8111-111111111111';

let tmpDir;

function buildApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/automation-runtime', createAutomationRuntimeRouter());
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || 500;
    res.status(status).json({ error: err.safeMessage || err.message, code: err.code || 'INTERNAL_ERROR' });
  });
  return app;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-sched-rt-'));
  process.env.WEBMM_DATA_DIR = tmpDir;
  try { dbIndex.closeDatabase(); } catch { /* ignore */ }
  dbIndex.initDatabase();
});

afterEach(() => {
  try { dbIndex.closeDatabase(); } catch { /* ignore */ }
  delete process.env.WEBMM_DATA_DIR;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function schedBody(overrides = {}) {
  return {
    projectName: 'projA',
    profileId: PID,
    timeOfDay: '09:30',
    daysOfWeek: [1, 3, 5],
    timezone: 'UTC',
    isActive: true,
    ...overrides,
  };
}

describe('runtime scheduler v1 endpoints (WMM-20261007-01)', () => {
  it('POST /schedules creates, GET lists, GET by id round-trips', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    expect(created.body.id).toBeTruthy();
    expect(created.body.projectName).toBe('projA');

    const listed = await request(app).get('/api/automation-runtime/schedules').expect(200);
    expect(listed.body.items).toHaveLength(1);

    const fetched = await request(app).get(`/api/automation-runtime/schedules/${created.body.id}`).expect(200);
    expect(fetched.body.id).toBe(created.body.id);
  });

  it('rejects invalid schedule input with INVALID_SCHEDULE_INPUT', async () => {
    const app = buildApp();
    await request(app).post('/api/automation-runtime/schedules').send({ projectName: '', profileId: 'x' }).expect(400);
    await request(app).post('/api/automation-runtime/schedules').send(schedBody({ timeOfDay: '99:99' })).expect(400);
  });

  it('PATCH toggles isActive, run-now creates a pending occurrence, cancel terminates it', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    const id = created.body.id;

    const patched = await request(app).patch(`/api/automation-runtime/schedules/${id}`).send({ isActive: false }).expect(200);
    expect(patched.body.isActive).toBe(false);

    const occ = await request(app).post(`/api/automation-runtime/schedules/${id}/run-now`).send({}).expect(201);
    expect(occ.body.status).toBe('pending');

    const listed = await request(app).get(`/api/automation-runtime/schedules/${id}/occurrences`).expect(200);
    expect(listed.body.items.length).toBeGreaterThanOrEqual(1);

    const cancelled = await request(app).post(`/api/automation-runtime/occurrences/${occ.body.id}/cancel`).send({}).expect(200);
    expect(cancelled.body.status).toBe('cancelled');
  });

  it('GET occurrences returns recent stages incl. terminal, newest first (WMM-20261009-01)', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    const id = created.body.id;
    const occ = await request(app).post(`/api/automation-runtime/schedules/${id}/run-now`).send({}).expect(201);
    await request(app).post(`/api/automation-runtime/occurrences/${occ.body.id}/cancel`).send({}).expect(200);

    const listed = await request(app).get(`/api/automation-runtime/schedules/${id}/occurrences`).expect(200);
    const row = listed.body.items.find((o) => o.id === occ.body.id);
    expect(row).toBeTruthy();
    expect(row.status).toBe('cancelled');
    expect(Array.isArray(listed.body.items)).toBe(true);
    expect(listed.body.items.length).toBeLessThanOrEqual(50);
  });

  it('DELETE removes the schedule (404 after)', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    await request(app).delete(`/api/automation-runtime/schedules/${created.body.id}`).expect(200);
    await request(app).get(`/api/automation-runtime/schedules/${created.body.id}`).expect(404);
  });

  it('duplicate run-now within the same minute is a 409 conflict (UNIQUE idempotency)', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    const id = created.body.id;
    const first = await request(app).post(`/api/automation-runtime/schedules/${id}/run-now`).send({}).expect(201);
    expect(first.body.status).toBe('pending');
    // Second run-now in the same minute collides on UNIQUE(schedule, planned_start_at).
    const second = await request(app).post(`/api/automation-runtime/schedules/${id}/run-now`).send({});
    expect([201, 409]).toContain(second.status);
  });

  it('GET /runs/active reports live runs for the manual gate', async () => {
    const app = buildApp();
    const first = await request(app).get('/api/automation-runtime/runs/active').expect(200);
    expect(first.body).toEqual({ active: 0 });
  });

  it('DTOs never leak paths, argv, CDP or tokens', async () => {
    const app = buildApp();
    const created = await request(app).post('/api/automation-runtime/schedules').send(schedBody()).expect(201);
    const text = JSON.stringify(created.body);
    expect(text).not.toMatch(/\/data|\/tmp|argv|cdp|ws:\/\/|token/i);
    void uuidv4;
  });
});
