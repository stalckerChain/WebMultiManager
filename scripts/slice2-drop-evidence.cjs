#!/usr/bin/env node
/**
 * WMM-20261010-04 slice 2: file-DB backup + legacy drop evidence (TASK §4.3
 * steps 1-4). Runs on a real file-backed SQLite: backup path/size/sha, drop,
 * integrity + foreign_key_check output, idempotency re-run.
 */
'use strict';

const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');
const { createTables, migrateTables } = require('../src/db/schema');

const tmpdir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'webmm-slice2-evidence-'));
const dbPath = path.join(tmpdir, 'app.db');
// data-dir.js reads MULTIMANAGER_DATA_DIR; set it BEFORE requiring schema.js
// (which requires ../logger lazily but the backup helper resolves getAppDir
// at call time — still, set it first so nothing touches the real home dir).
process.env.MULTIMANAGER_DATA_DIR = tmpdir;

console.log('=== WMM-20261010-04 file-DB drop evidence ===');
console.log(`tmpdir: ${tmpdir}`);

// Seed a freeze-era DB (legacy tables + one row) BEFORE the slice-2 migration.
// The fixture carries the full FK chain (scheduled_runs -> runs/schedules,
// schedules -> runs, run_tasks -> runs/projects) so the drop proves the
// FK-safe child-before-parent order on a realistic shape.
{
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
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
  db.prepare('INSERT INTO runs (id, status) VALUES (?, ?)').run('run-legacy-1', 'running');
  db.close();
}

const q = (s) => `'${s.replace(/'/g, "''")}'`;

{
  const pre = new Database(dbPath, { readonly: true });
  const tables = pre.prepare('SELECT name FROM sqlite_master WHERE type = ? ORDER BY name').all('table').map(r => r.name);
  console.log('PRE-DROP tables: ' + JSON.stringify(tables));
  pre.close();
}

// Run the slice-2 migration (backup -> drop -> checks) on the file DB.
const db = new Database(dbPath);
db.pragma('foreign_keys = ON');
migrateTables(db);

const tables = db.prepare('SELECT name FROM sqlite_master WHERE type = ? ORDER BY name').all('table').map(r => r.name);
console.log('POST-DROP tables: ' + JSON.stringify(tables));

const legacy = ['projects', 'project_profile_config', 'runs', 'run_tasks', 'schedules', 'scheduled_runs'];
const stillThere = legacy.filter((t) => tables.includes(t));
console.log(`LEGACY_STILL_PRESENT=${JSON.stringify(stillThere)}`);
console.log(`INTEGRITY=${db.prepare('PRAGMA integrity_check').pluck().get()}`);
const fk = db.prepare('PRAGMA foreign_key_check').all();
console.log(`FK_CHECK_VIOLATIONS=${fk.length}`);
const trig = db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name = ?").get('trigger', 'update_projects_timestamp');
console.log(`LEGACY_TRIGGER_PRESENT=${!!trig}`);
const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name = ?").get('index', 'idx_runs_status');
console.log(`LEGACY_INDEX_PRESENT=${!!idx}`);

console.log('IDEMPOTENT_RERUN=start');
migrateTables(db);
const tables2 = db.prepare('SELECT name FROM sqlite_master WHERE type = ? ORDER BY name').all('table').map(r => r.name);
// NOTE: tables may differ after the FIRST rerun because scheduler-v1 tables
// (automation_schedules_v1/automation_schedule_occurrences_v1) are created
// inside migrateAutomationV1Statuses, which only runs once automation_runs_v1
// exists — a pre-existing migration-order quirk (not slice 2). The stable
// proof is the third-pass schema diff below.
console.log(`IDEMPOTENT_RERUN=first_rerun_tables_delta=${JSON.stringify(tables2.filter(t => !tables.includes(t)))}`);
const objs1 = db.prepare('SELECT name, type FROM sqlite_master ORDER BY type, name').all();
migrateTables(db);
const objs2 = db.prepare('SELECT name, type FROM sqlite_master ORDER BY type, name').all();
const objDiff = objs2.filter((x) => !objs1.some((y) => y.name === x.name && y.type === x.type));
console.log(`IDEMPOTENT_RERUN=third_pass_schema_diff=${JSON.stringify(objDiff)}`);
console.log(`IDEMPOTENT_RERUN=integrity=${db.prepare('PRAGMA integrity_check').pluck().get()}`);
console.log(`IDEMPOTENT_RERUN=fk_violations=${db.prepare('PRAGMA foreign_key_check').all().length}`);
db.close();

// Backup artifact evidence.
const backupDir = path.join(tmpdir, 'backups');
const backups = fs.existsSync(backupDir)
  ? fs.readdirSync(backupDir).filter((f) => f.endsWith('.db')).sort()
  : [];
if (backups.length === 0) {
  console.log('BACKUP=none (unexpected on file DB)');
  process.exit(1);
}
const backupPath = path.join(backupDir, backups[backups.length - 1]);
const stat = fs.statSync(backupPath);
console.log(`BACKUP_PATH=${backupPath}`);
console.log(`BACKUP_SIZE=${stat.size}`);
const crypto = require('crypto');
console.log(`BACKUP_SHA256=${crypto.createHash('sha256').update(fs.readFileSync(backupPath)).digest('hex')}`);
{
  const bdb = new Database(backupPath, { readonly: true });
  const btables = bdb.prepare('SELECT name FROM sqlite_master WHERE type = ?').all('table').map(r => r.name);
  const legacyInBackup = legacy.filter((t) => btables.includes(t));
  console.log(`BACKUP_CONTAINS_LEGACY=${JSON.stringify(legacyInBackup)}`);
  console.log(`BACKUP_INTEGRITY=${bdb.prepare('PRAGMA integrity_check').pluck().get()}`);
  bdb.close();
}

console.log(`TMPDIR_KEEP=${tmpdir}`);
