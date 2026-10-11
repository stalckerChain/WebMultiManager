import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';

// WMM-20261011-08: conditional dead system_config keys cleanup.
const { createTables, migrateTables } = require('../../src/db/schema');

const DEAD_KEYS = ['stAuto0_path', 'python_path'];
const LIVE_KEYS = ['parallel_limit', 'global_parallel_limit'];

function deadKeys(db) {
  return db.prepare(
    `SELECT key FROM system_config WHERE key IN (${DEAD_KEYS.map(() => '?').join(',')})`
  ).pluck().all(...DEAD_KEYS);
}

function liveKeys(db) {
  return db.prepare(
    `SELECT key, value FROM system_config WHERE key IN (${LIVE_KEYS.map(() => '?').join(',')})`
  ).all(...LIVE_KEYS);
}

describe('dropDeadConfigKeys migration (WMM-20261011-08)', () => {
  it('drops pre-seeded dead keys and keeps live limits intact (memory DB)', () => {
    const db = new Database(':memory:');
    createTables(db);
    db.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('stAuto0_path', '/tmp/stauto', CURRENT_TIMESTAMP)").run();
    db.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('python_path', '/usr/bin/python3', CURRENT_TIMESTAMP)").run();
    db.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('parallel_limit', '4', CURRENT_TIMESTAMP)").run();
    db.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('global_parallel_limit', '2', CURRENT_TIMESTAMP)").run();

    migrateTables(db);

    expect(deadKeys(db)).toEqual([]);
    expect(liveKeys(db)).toEqual([
      { key: 'global_parallel_limit', value: '2' },
      { key: 'parallel_limit', value: '4' },
    ]);
    const integrity = db.prepare('PRAGMA integrity_check').pluck().get();
    expect(integrity).toBe('ok');
    db.close();
  });

  it('is idempotent: a second migrateTables pass is a no-op', () => {
    const db = new Database(':memory:');
    createTables(db);
    db.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('stAuto0_path', '/tmp/stauto', CURRENT_TIMESTAMP)").run();
    db.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('python_path', '/usr/bin/python3', CURRENT_TIMESTAMP)").run();

    migrateTables(db);
    expect(deadKeys(db)).toEqual([]);
    // Second pass must not throw and must not resurrect or re-drop anything.
    migrateTables(db);
    expect(deadKeys(db)).toEqual([]);
    const integrity = db.prepare('PRAGMA integrity_check').pluck().get();
    expect(integrity).toBe('ok');
    db.close();
  });

  it('clean DB (no dead keys): migrate leaves everything untouched', () => {
    const db = new Database(':memory:');
    createTables(db);
    db.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('parallel_limit', '4', CURRENT_TIMESTAMP)").run();
    db.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('cloakbrowser_version', '146.0', CURRENT_TIMESTAMP)").run();

    migrateTables(db);

    // Only the pre-existing rows remain; nothing dropped.
    const rows = db.prepare('SELECT key FROM system_config ORDER BY key').pluck().all();
    expect(rows).toEqual(['cloakbrowser_version', 'parallel_limit']);
    db.close();
  });

  it('runs on initDatabase (file DB) without backup errors and drops the keys', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-1108-deadkeys-'));
    const originalAppData = process.env.APPDATA;
    const originalDataDir = process.env.MULTIMANAGER_DATA_DIR;
    process.env.APPDATA = tmpDir;
    process.env.MULTIMANAGER_DATA_DIR = tmpDir;
    try {
      const dbMod = require('../../src/db/index.js');
      const db = dbMod.initDatabase();
      // initDatabase already ran migrateTables — keys absent on a fresh DB.
      expect(deadKeys(db)).toEqual([]);
      // Seed the dead keys as an upgraded DB would carry them, re-run.
      db.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('stAuto0_path', '/tmp/stauto', CURRENT_TIMESTAMP)").run();
      db.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('python_path', '/usr/bin/python3', CURRENT_TIMESTAMP)").run();
      db.prepare("INSERT INTO system_config (key, value, updated_at) VALUES ('parallel_limit', '4', CURRENT_TIMESTAMP)").run();
      migrateTables(db);
      expect(deadKeys(db)).toEqual([]);
      expect(liveKeys(db)).toEqual([{ key: 'parallel_limit', value: '4' }]);
      dbMod.closeDatabase();
    } finally {
      if (originalAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = originalAppData;
      if (originalDataDir === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
      else process.env.MULTIMANAGER_DATA_DIR = originalDataDir;
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });
});
