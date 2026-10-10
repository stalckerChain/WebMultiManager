#!/usr/bin/env node
/**
 * WMM-20261010-04 slice 2: restore-procedure proof (docs/DATABASE.md steps).
 * backup -> drop -> restore from backup -> checks. Proves the documented
 * rollback path works on a real file DB.
 */
'use strict';

const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { createTables, migrateTables } = require('../src/db/schema');

const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'webmm-slice2-restore-'));
const dbPath = path.join(tmpdir, 'app.db');
process.env.MULTIMANAGER_DATA_DIR = tmpdir;

console.log('=== WMM-20261010-04 restore-procedure proof ===');
console.log(`tmpdir: ${tmpdir}`);

// Seed freeze-era DB with legacy rows.
{
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE profiles (id TEXT PRIMARY KEY, number INTEGER, name TEXT);
    CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE projects (name TEXT PRIMARY KEY, display_name TEXT);
    CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT);
    CREATE TABLE run_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, project_name TEXT, profile_id TEXT, status TEXT);
  `);
  db.prepare('INSERT INTO runs (id, status) VALUES (?, ?)').run('run-legacy-1', 'running');
  db.prepare('INSERT INTO run_tasks (run_id, project_name, profile_id, status) VALUES (?, ?, ?, ?)').run('run-legacy-1', 'proj', 'p1', 'queued');
  db.close();
}

// Step 1: drop via slice-2 migration (creates the backup).
const db = new Database(dbPath);
db.pragma('foreign_keys = ON');
migrateTables(db);
const afterDrop = db.prepare('SELECT name FROM sqlite_master WHERE type = ?').all('table').map(r => r.name);
console.log(`AFTER_DROP_LEGACY_GONE=${!afterDrop.includes('runs') && !afterDrop.includes('run_tasks')}`);
db.close();

const backupDir = path.join(tmpdir, 'backups');
const backup = path.join(backupDir, fs.readdirSync(backupDir).filter(f => f.endsWith('.db')).sort().pop());
console.log(`BACKUP=${backup}`);

// Steps 2-3 of docs/DATABASE.md: writer stopped (db closed), replace file,
// remove WAL/SHM sidecars.
const wal = `${dbPath}-wal`;
const shm = `${dbPath}-shm`;
fs.copyFileSync(backup, dbPath);
for (const sidecar of [wal, shm]) {
  if (fs.existsSync(sidecar)) fs.unlinkSync(sidecar);
}
console.log('RESTORED=file-replaced + sidecars-removed');

// Step 4: checks on the restored DB.
const rdb = new Database(dbPath, { readonly: true });
const tables = rdb.prepare('SELECT name FROM sqlite_master WHERE type = ?').all('table').map(r => r.name);
console.log(`RESTORED_LEGACY_BACK=${['runs', 'run_tasks'].every(t => tables.includes(t))}`);
console.log(`RESTORED_INTEGRITY=${rdb.prepare('PRAGMA integrity_check').pluck().get()}`);
console.log(`RESTORED_FK_VIOLATIONS=${rdb.prepare('PRAGMA foreign_key_check').all().length}`);
const row = rdb.prepare('SELECT id, status FROM runs WHERE id = ?').get('run-legacy-1');
console.log(`RESTORED_ROW=${JSON.stringify(row)}`);
rdb.close();

// Step 5: re-running the slice-2 migration drops the legacy tables again
// (migration is idempotent in the "still dropped" direction).
const db2 = new Database(dbPath);
db2.pragma('foreign_keys = ON');
migrateTables(db2);
const afterRedrop = db2.prepare('SELECT name FROM sqlite_master WHERE type = ?').all('table').map(r => r.name);
console.log(`REDROP_LEGACY_GONE=${!afterRedrop.includes('runs') && !afterRedrop.includes('run_tasks')}`);
console.log(`REDROP_INTEGRITY=${db2.prepare('PRAGMA integrity_check').pluck().get()}`);
db2.close();

console.log(`TMPDIR_KEEP=${tmpdir}`);
