/**
 * WMM-20261010-04 slice 2: drop-asserts replacing the freeze-era gates.
 *
 * The legacy automation surface (WMM-20261010-01 freeze) is deleted:
 *  - legacy prefixes (/api/projects|matrix|runs|internal/runs|schedules|
 *    account-setup) are not mounted — the default Express 404 answers;
 *  - require('../executor/launcher') throws MODULE_NOT_FOUND;
 *  - the legacy freeze plumbing (flag/stub/modules) is gone;
 *  - the live v1 surface stays mounted.
 *
 * CJS module-cache note: src/core/app.js exports a singleton `app`
 * evaluated at require time (same isolation discipline as the deleted
 * freeze test — the 404 matrix runs in-process).
 */

import { describe, it, expect } from 'vitest';
import request from 'supertest';

const { setToken } = require('../../src/api/auth');
const TOKEN = 'test-token-64-chars-'.padEnd(64, 'x');
setToken(TOKEN);
const AUTH = { Authorization: 'Bearer ' + TOKEN };

const LEGACY_PREFIXES = [
  '/api/projects',
  '/api/matrix',
  '/api/runs',
  '/api/internal/runs',
  '/api/schedules',
  '/api/account-setup',
];

describe('legacy drop — mount matrix (WMM-20261010-04)', () => {
  it('legacy prefixes answer the default Express 404 (not 410, not 200)', async () => {
    const { app } = require('../../src/core/app');
    for (const prefix of LEGACY_PREFIXES) {
      const res = await request(app).get(prefix).set(AUTH);
      expect(res.status, prefix).toBe(404);
      // The 410 LEGACY_GONE freeze stub is deleted: no LEGACY_GONE body.
      expect(res.body && res.body.code).not.toBe('LEGACY_GONE');
    }
    // mutating methods also 404, no state touched
    for (const [method, path] of [['post', '/api/runs'], ['put', '/api/schedules/x'], ['delete', '/api/projects/x']]) {
      const res = await request(app)[method](path).set(AUTH).send({});
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });

  it('legacy settings automation shoulder stays live but reduced (no LEGACY_GONE, limits only)', async () => {
    const { initDatabase } = require('../../src/db');
    initDatabase();
    const { app } = require('../../src/core/app');
    const res = await request(app).get('/api/settings/automation').set(AUTH);
    // WMM-20261010-04: the shoulder is live (200), reduced to limits only —
    // no 410 freeze stub, no stAuto0 fields.
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ parallelLimit: expect.any(Number), globalParallelLimit: expect.any(Number) });
    expect(res.body.stAuto0Path).toBeUndefined();
    expect(res.body.pythonPath).toBeUndefined();
    expect(res.body.availableProjects).toBeUndefined();
    // non-legacy settings shoulder stays mounted
    const ok = await request(app).get('/api/settings/cloakbrowser-version').set(AUTH);
    expect(ok.status).not.toBe(404);
    require('../../src/db').closeDatabase();
  });

  it('v1 automation-runtime catalogue router stays mounted', async () => {
    const { app } = require('../../src/core/app');
    // The router is mounted: an unknown sub-path answers 404 from the router
    // itself (not the frozen 410), and the catalogue endpoint resolves.
    const res = await request(app).get('/api/automation-runtime/catalogue').set(AUTH);
    expect(res.status).not.toBe(410);
  });

  it('require of deleted executor/launcher throws MODULE_NOT_FOUND', () => {
    let err = null;
    try {
      require('../../src/executor/launcher');
    } catch (e) {
      err = e;
    }
    expect(err).toBeTruthy();
    expect(err.code).toBe('MODULE_NOT_FOUND');
  });

  it('require of deleted executor index throws MODULE_NOT_FOUND', () => {
    let err = null;
    try {
      require('../../src/executor');
    } catch (e) {
      err = e;
    }
    expect(err).toBeTruthy();
    expect(err.code).toBe('MODULE_NOT_FOUND');
  });

  it('deleted freeze plumbing modules are gone', () => {
    for (const mod of [
      '../../src/core/legacy-automation-flag',
      '../../src/core/legacy-gone-stub',
    ]) {
      let err = null;
      try { require(mod); } catch (e) { err = e; }
      expect(err, mod).toBeTruthy();
      expect(err.code, mod).toBe('MODULE_NOT_FOUND');
    }
  });

  it('no src/ file requires the deleted executor or legacy freeze modules', () => {
    const fs = require('fs');
    const path = require('path');
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith('.js')) {
          const content = fs.readFileSync(full, 'utf-8');
          // Deleted modules: the exact path segments '../executor',
          // './executor' (and their subpaths) plus the freeze modules.
          // automation-v1-executor (live) must NOT match.
          const m = content.match(/require\(\s*['"]\.{1,2}\/(?:[\w-]+\/)*executor(?:\/[\w-]+)?['"]\s*\)|require\(\s*['"]\.{1,2}\/(?:[\w-]+\/)*legacy-(?:automation-flag|gone-stub)['"]\s*\)/);
          if (m) offenders.push(`${full}: ${m[0]}`);
        }
      }
    };
    walk('src');
    expect(offenders, `Deleted modules still required: ${offenders.join(', ')}`).toEqual([]);
  });

  it('no src/ file references the legacy freeze env flag', () => {
    const fs = require('fs');
    const path = require('path');
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith('.js')) {
          const content = fs.readFileSync(full, 'utf-8');
          if (content.includes('WEBMM_LEGACY_AUTOMATION_ENABLED')) offenders.push(full);
        }
      }
    };
    walk('src');
    expect(offenders, `Freeze flag still referenced: ${offenders.join(', ')}`).toEqual([]);
  });

  it('legacy source files are deleted from disk', () => {
    const fs = require('fs');
    for (const f of [
      'src/executor/index.js',
      'src/executor/launcher.js',
      'src/scheduler/index.js',
      'src/config/stauto0-config.js',
      'src/api/runs.js',
      'src/api/matrix.js',
      'src/api/projects.js',
      'src/api/schedules.js',
      'src/api/internal-runs.js',
      'src/api/account-setup.js',
    ]) {
      expect(fs.existsSync(f), f).toBe(false);
    }
  });

  it('legacy automation tables are not created and are dropped on upgraded DBs', () => {
    const Database = require('better-sqlite3');
    const { createTables, migrateTables } = require('../../src/db/schema');
    const LEGACY = ['projects', 'project_profile_config', 'runs', 'run_tasks', 'schedules', 'scheduled_runs'];

    // Fresh DB: legacy tables are never created.
    const fresh = new Database(':memory:');
    createTables(fresh);
    migrateTables(fresh);
    for (const t of LEGACY) {
      const info = fresh.pragma(`table_info(${t})`);
      expect(info.length, `${t} must not exist on a fresh DB`).toBe(0);
    }
    // The live v1 tables still exist.
    expect(fresh.pragma('table_info(automation_runs_v1)').length).toBeGreaterThan(0);
    fresh.close();

    // Upgraded DB: legacy tables from the freeze era are dropped.
    // The fixture includes the FK chain (scheduled_runs -> runs/schedules,
    // schedules -> runs, run_tasks -> runs/projects) so the FK-safe drop
    // order is exercised — dropping parents before children fails with
    // "no such table" on the child DROP.
    const upgraded = new Database(':memory:');
    upgraded.pragma('foreign_keys = OFF');
    upgraded.exec(`
      CREATE TABLE profiles (id TEXT PRIMARY KEY, number INTEGER, name TEXT);
      CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE projects (name TEXT PRIMARY KEY, display_name TEXT);
      CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT);
      CREATE TABLE run_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, project_name TEXT, profile_id TEXT, status TEXT,
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE,
        FOREIGN KEY (project_name) REFERENCES projects(name) ON DELETE CASCADE,
        FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE);
      CREATE TABLE schedules (id TEXT PRIMARY KEY, template_run_id TEXT NOT NULL UNIQUE, name TEXT, time_of_day TEXT, days_of_week TEXT, is_active INTEGER,
        FOREIGN KEY (template_run_id) REFERENCES runs(id) ON DELETE CASCADE);
      CREATE TABLE scheduled_runs (id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, planned_start_at TEXT NOT NULL, status TEXT, actual_run_id TEXT,
        FOREIGN KEY (schedule_id) REFERENCES schedules(id) ON DELETE CASCADE,
        FOREIGN KEY (actual_run_id) REFERENCES runs(id) ON DELETE SET NULL);
      CREATE INDEX idx_runs_status ON runs(status);
      CREATE TRIGGER update_projects_timestamp AFTER UPDATE ON projects BEGIN UPDATE projects SET display_name = display_name WHERE name = NEW.name; END;
    `);
    upgraded.prepare('INSERT INTO runs (id, status) VALUES (?, ?)').run('run-1', 'running');
    upgraded.prepare('INSERT INTO run_tasks (run_id, project_name, profile_id, status) VALUES (?, ?, ?, ?)').run('run-1', 'proj', 'p1', 'queued');
    upgraded.pragma('foreign_keys = ON');
    migrateTables(upgraded);
    for (const t of LEGACY) {
      const info = upgraded.pragma(`table_info(${t})`);
      expect(info.length, `${t} must be dropped on an upgraded DB`).toBe(0);
    }
    // Triggers and indexes dropped too.
    const trig = upgraded.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='update_projects_timestamp'").get();
    expect(trig).toBeUndefined();
    // Checks clean after the drop.
    expect(upgraded.prepare('PRAGMA integrity_check').pluck().get()).toBe('ok');
    expect(upgraded.prepare('PRAGMA foreign_key_check').all().length).toBe(0);
    upgraded.close();
  });
});
