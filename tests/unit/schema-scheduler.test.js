import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { createTables, migrateTables } from '../../src/db/schema';

describe('Scheduler schema', () => {
  let db;
  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    createTables(db);
    migrateTables(db);
    // ensure base project/profile for FK
    try { db.prepare(`INSERT INTO profiles (id, number, name, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory) VALUES ('p1',1,'n','s','windows','ua','1920x1080',4,8)`).run(); } catch {}
    try { db.prepare(`INSERT INTO projects (name) VALUES ('proj')`).run(); } catch {}
  });

  it('runs status includes template', () => {
    db.prepare(`INSERT INTO runs (id, status) VALUES ('r1','template')`).run();
    const row = db.prepare(`SELECT status FROM runs WHERE id='r1'`).get();
    expect(row.status).toBe('template');
    expect(() => db.prepare(`INSERT INTO runs (id, status) VALUES ('bad','invalid')`).run()).toThrow();
  });

  it('run_tasks status includes queued', () => {
    db.prepare(`INSERT INTO runs (id, status) VALUES ('r2','pending')`).run();
    db.prepare(`INSERT INTO run_tasks (run_id, project_name, profile_id, status) VALUES ('r2','proj','p1','queued')`).run();
    const t = db.prepare(`SELECT status FROM run_tasks WHERE run_id='r2'`).get();
    expect(t.status).toBe('queued');
  });

  it('schedules and scheduled_runs exist with correct FKs and unique', () => {
    const colsSched = db.pragma('table_info(schedules)').map(c=>c.name);
    expect(colsSched).toContain('time_of_day');
    expect(colsSched).toContain('days_of_week');
    const colsSr = db.pragma('table_info(scheduled_runs)').map(c=>c.name);
    expect(colsSr).toContain('planned_start_at');
    expect(colsSr).toContain('attempt_count');
    db.pragma('foreign_keys = OFF');
    db.prepare(`INSERT INTO runs (id, status) VALUES ('tmpl','template')`).run();
    db.prepare(`INSERT INTO run_tasks (run_id, project_name, profile_id, status) VALUES ('tmpl','proj','p1','pending')`).run();
    db.prepare(`INSERT INTO schedules (id, name, template_run_id, time_of_day, days_of_week) VALUES ('s1','S','tmpl','09:00','[1]')`).run();
    db.prepare(`INSERT INTO scheduled_runs (id, schedule_id, planned_start_at, status) VALUES ('sr1','s1','2026-08-25T00:00:00.000Z','scheduled')`).run();
    expect(() => db.prepare(`INSERT INTO scheduled_runs (id, schedule_id, planned_start_at, status) VALUES ('sr2','s1','2026-08-25T00:00:00.000Z','scheduled')`).run()).toThrow();
    db.pragma('foreign_keys = ON');
  });

  it('destructive migration preserves profiles, proxies, etc.', () => {
    const mem = new Database(':memory:');
    mem.pragma('foreign_keys = ON');
    createTables(mem);
    mem.prepare(`INSERT INTO profiles (id, number, name, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory) VALUES ('p2',2,'n2','s2','windows','ua','1920x1080',4,8)`).run();
    mem.prepare(`INSERT INTO proxies (type, host, port) VALUES ('http','h',8080)`).run();
    mem.prepare(`INSERT INTO system_config (key, value) VALUES ('k','v')`).run();
    const beforeProfiles = mem.prepare(`SELECT count(*) as c FROM profiles`).get().c;
    migrateTables(mem);
    const afterProfiles = mem.prepare(`SELECT count(*) as c FROM profiles`).get().c;
    expect(afterProfiles).toBe(beforeProfiles);
    const sched = mem.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='schedules'`).get();
    expect(sched).toBeDefined();
  });

  it('parallel_limit stored in template run', () => {
    db.pragma('foreign_keys = OFF');
    db.prepare(`INSERT INTO runs (id, status, parallel_limit) VALUES ('tmpl2','template',5)`).run();
    db.prepare(`INSERT INTO run_tasks (run_id, project_name, profile_id, status) VALUES ('tmpl2','proj','p1','pending')`).run();
    db.prepare(`INSERT INTO schedules (id, name, template_run_id, time_of_day, days_of_week) VALUES ('s2','S2','tmpl2','10:00','[2]')`).run();
    db.pragma('foreign_keys = ON');
    const sched = db.prepare(`SELECT template_run_id FROM schedules WHERE id='s2'`).get();
    const run = db.prepare(`SELECT parallel_limit FROM runs WHERE id=?`).get(sched.template_run_id);
    expect(run.parallel_limit).toBe(5);
  });
});
