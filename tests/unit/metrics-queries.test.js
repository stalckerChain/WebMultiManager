import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';

// WMM-20261216-01: runtime-метрики (TS §23.3) — read-only агрегаты над
// browser_instances / profile_leases / automation_* + scheduler-lag входы.
// In-memory БД, без сетевого I/O.
const {
  createTables,
  migrateTables,
  ensureSchedulerV1Tables,
} = require('../../src/db/schema.js');
const { createProfileQueries, createSystemConfigQueries } = require('../../src/db/queries.js');
const { createBrowserLifecycleQueries } = require('../../src/db/browser-instances.js');
const { createMetricsQueries } = require('../../src/db/metrics-queries.js');

let db;
let metrics;
let profiles;
let lifecycle;
let kv;

function makeProfile(name) {
  return profiles.create({
    name,
    platform: 'linux',
    fingerprint_seed: `seed-${name}`,
    user_agent: 'Mozilla/5.0',
    screen_resolution: '1920x1080',
    hardware_cores: 8,
    hardware_memory: 16,
  });
}

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  createTables(db);
  migrateTables(db);
  ensureSchedulerV1Tables(db);
  metrics = createMetricsQueries(db);
  profiles = createProfileQueries(db);
  lifecycle = createBrowserLifecycleQueries(db);
  kv = createSystemConfigQueries(db);
});

afterEach(() => {
  db.close();
});

describe('metrics-queries: счётчики состояний (WMM-20261216-01)', () => {
  it('пустая БД -> все нули, а не undefined', () => {
    expect(metrics.countBrowserInstancesByState()).toEqual({
      starting: 0, running: 0, stopping: 0, stopped: 0, failed: 0, orphaned: 0,
    });
    expect(metrics.countLeasesByOwnerAndState()).toEqual({
      manual: { acquiring: 0, active: 0, releasing: 0, failed: 0 },
      automation: { acquiring: 0, active: 0, releasing: 0, failed: 0 },
    });
    expect(metrics.countTasksByStatus().queued).toBe(0);
    expect(metrics.countRunsByStatus().completed).toBe(0);
  });

  it('инстансы считаются по state, terminal-строки включаются', () => {
    const p1 = makeProfile('p1');
    const p2 = makeProfile('p2');
    const id1 = uuidv4();
    const id2 = uuidv4();
    lifecycle.acquire(p1.id, { browserInstanceId: id1 });
    lifecycle.markRunning(id1);
    lifecycle.acquire(p2.id, { browserInstanceId: id2 });
    // p2 остался starting.
    const counts = metrics.countBrowserInstancesByState();
    expect(counts.running).toBe(1);
    expect(counts.starting).toBe(1);
    expect(counts.stopped + counts.failed).toBe(0);
  });

  it('leases группируются по owner_type × state', () => {
    const p1 = makeProfile('p1');
    const p2 = makeProfile('p2');
    lifecycle.acquire(p1.id, { browserInstanceId: uuidv4(), ownerType: 'manual' });
    lifecycle.acquire(p2.id, { browserInstanceId: uuidv4(), ownerType: 'automation', ownerId: 'task-1' });
    const leases = metrics.countLeasesByOwnerAndState();
    expect(leases.manual.acquiring).toBe(1);
    expect(leases.automation.acquiring).toBe(1);
    expect(leases.manual.active).toBe(0);
  });

  it('tasks/runs считаются по status', () => {
    const runId = uuidv4();
    db.prepare(
      "INSERT INTO automation_runs_v1 (id, project_id, manifest_snapshot, profile_id, status, created_at, updated_at) VALUES (?, ?, '{}', ?, 'completed', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:01.000Z')",
    ).run(runId, uuidv4(), uuidv4());
    db.prepare(
      "INSERT INTO automation_run_tasks_v1 (id, run_id, profile_id, status, updated_at) VALUES (?, ?, ?, 'failed', '2026-12-16T00:00:01.000Z')",
    ).run(uuidv4(), runId, uuidv4());
    expect(metrics.countRunsByStatus().completed).toBe(1);
    expect(metrics.countTasksByStatus().failed).toBe(1);
  });
});

describe('metrics-queries: агрегаты длительности (WMM-20261216-01)', () => {
  it('browser start duration: started_at -> running_at (markRunning)', () => {
    const p = makeProfile('p');
    const id = uuidv4();
    lifecycle.acquire(p.id, { browserInstanceId: id, at: '2026-12-16T10:00:00.000Z' });
    // Старт занял ровно 3с.
    lifecycle.markRunning(id, '2026-12-16T10:00:03.000Z');

    const dur = metrics.browserStartDuration();
    expect(dur.samples).toBe(1);
    expect(dur.avg_ms).toBeGreaterThanOrEqual(2999);
    expect(dur.avg_ms).toBeLessThanOrEqual(3001);
    expect(dur.max_ms).toBeGreaterThanOrEqual(2999);
  });

  it('инстанс без running_at не попадает в выборку (дозапись колонки)', () => {
    const p = makeProfile('p');
    lifecycle.acquire(p.id, { browserInstanceId: uuidv4(), at: '2026-12-16T10:00:00.000Z' });
    const dur = metrics.browserStartDuration();
    expect(dur).toEqual({ samples: 0, avg_ms: null, max_ms: null });
  });

  it('task duration: started_at -> completed_at', () => {
    const runId = uuidv4();
    const profileId = uuidv4();
    db.prepare(
      "INSERT INTO automation_runs_v1 (id, project_id, manifest_snapshot, profile_id, status, created_at, updated_at) VALUES (?, ?, '{}', ?, 'completed', '2026-12-16T00:00:00.000Z', '2026-12-16T00:10:00.000Z')",
    ).run(runId, uuidv4(), profileId);
    db.prepare(
      `INSERT INTO automation_run_tasks_v1 (id, run_id, profile_id, status, started_at, completed_at, updated_at)
       VALUES (?, ?, ?, 'completed', '2026-12-16T10:00:00.000Z', '2026-12-16T10:00:30.000Z', '2026-12-16T10:00:30.000Z')`,
    ).run(uuidv4(), runId, profileId);
    const dur = metrics.taskDuration();
    expect(dur.samples).toBe(1);
    expect(dur.avg_ms).toBeGreaterThanOrEqual(29999);
    expect(dur.avg_ms).toBeLessThanOrEqual(30001);
  });
});

describe('metrics-queries: schedulerStats (WMM-20261216-01, D4)', () => {
  it('tick_age_ms = now - KV scheduler_last_tick_at', () => {
    const now = Date.parse('2026-12-16T12:00:30.000Z');
    kv.set('scheduler_last_tick_at', '2026-12-16T12:00:00.000Z');
    const stats = metrics.schedulerStats(now);
    expect(stats.last_tick_at).toBe('2026-12-16T12:00:00.000Z');
    expect(stats.tick_age_ms).toBe(30000);
  });

  it('без KV-записи tick_age_ms = null', () => {
    const stats = metrics.schedulerStats(Date.now());
    expect(stats.last_tick_at).toBeNull();
    expect(stats.tick_age_ms).toBeNull();
  });

  it('pending_occurrence_lag_ms = now - MIN(planned_start_at) по non-terminal', () => {
    const now = Date.parse('2026-12-16T12:00:00.000Z');
    const scheduleId = uuidv4();
    const userId = uuidv4();
    db.prepare(
      `INSERT INTO automation_schedules_v1 (id, user_id, project_name, time_of_day, days_of_week, template_run_id, next_fire_at, created_at, updated_at)
       VALUES (?, ?, 'proj', '10:00', '[]', ?, NULL, '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')`,
    ).run(scheduleId, userId, uuidv4());
    const insertOcc = db.prepare(
      `INSERT INTO automation_schedule_occurrences_v1 (id, schedule_id, user_id, project_name, template_run_id, status, planned_start_at, scheduled_for, created_at, updated_at)
       VALUES (?, ?, ?, 'proj', ?, ?, ?, ?, '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')`,
    );
    // Самый старый pending — 40с назад; completed/cancelled игнорируются.
    insertOcc.run(uuidv4(), scheduleId, userId, uuidv4(), 'pending', '2026-12-16T11:59:20.000Z', '2026-12-16T11:59:20.000Z');
    insertOcc.run(uuidv4(), scheduleId, userId, uuidv4(), 'completed', '2026-12-16T11:00:00.000Z', '2026-12-16T11:00:00.000Z');
    insertOcc.run(uuidv4(), scheduleId, userId, uuidv4(), 'cancelled', '2026-12-16T11:30:00.000Z', '2026-12-16T11:30:00.000Z');

    const stats = metrics.schedulerStats(now);
    expect(stats.pending_occurrence_lag_ms).toBe(40000);
    expect(stats.active_schedules).toBe(1);
  });

  it('нет pending-occurrence -> lag null; неактивные расписания не считаются', () => {
    const stats = metrics.schedulerStats(Date.now());
    expect(stats.pending_occurrence_lag_ms).toBeNull();
    expect(stats.active_schedules).toBe(0);
  });
});
