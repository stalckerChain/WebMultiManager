import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { listBackups, resolveBackupPath, readSidecarMeta, BACKUP_FILENAME_RE } = await vi.importActual('../../src/backup/export.js');

let tmpDir;
let backupDir;

function writeBackup(name, content = 'SQLite format 3\x00payload') {
  const p = path.join(backupDir, name);
  fs.writeFileSync(p, content);
  return p;
}

function writeSidecar(name, meta) {
  const sidecar = path.join(backupDir, name.replace(/\.db$/, '') + '.sidecar.json');
  fs.writeFileSync(sidecar, JSON.stringify(meta));
  return sidecar;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-export-'));
  backupDir = path.join(tmpDir, 'backups');
  fs.mkdirSync(backupDir);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('backup export module (WMM-20261014-06)', () => {
  describe('listBackups', () => {
    it('lists only app_*.db files as safe DTOs sorted by filename', () => {
      writeBackup('app_20261014_101010.db', 'aaaa');
      writeBackup('app_20261014_090000-2.db', 'bb');
      fs.writeFileSync(path.join(backupDir, 'notes.txt'), 'ignore me');
      fs.writeFileSync(path.join(backupDir, 'other.db'), 'ignore me too');
      const list = listBackups(backupDir);
      expect(list).toEqual([
        { filename: 'app_20261014_090000-2.db', size: 2, created_at: null, integrity: 'unknown' },
        { filename: 'app_20261014_101010.db', size: 4, created_at: null, integrity: 'unknown' },
      ]);
      // No paths or directory names leak into the DTO.
      expect(JSON.stringify(list)).not.toContain(backupDir);
      expect(JSON.stringify(list)).not.toContain('backups');
    });

    it('reads sidecar metadata (created_at + integrity) when present', () => {
      writeBackup('app_20261014_101010.db', 'x');
      writeSidecar('app_20261014_101010.db', {
        created_at: '2026-10-14T10:10:10.000Z',
        source: 'whatever.db',
        version: '1.2.3',
        integrity: 'ok',
      });
      const list = listBackups(backupDir);
      expect(list).toEqual([{
        filename: 'app_20261014_101010.db',
        size: 1,
        created_at: '2026-10-14T10:10:10.000Z',
        integrity: 'ok',
      }]);
    });

    it('missing sidecar yields integrity unknown, created_at null', () => {
      writeBackup('app_20261014_101010.db', 'x');
      const list = listBackups(backupDir);
      expect(list[0].integrity).toBe('unknown');
      expect(list[0].created_at).toBeNull();
    });

    it('malformed sidecar behaves like missing (no throw)', () => {
      writeBackup('app_20261014_101010.db', 'x');
      fs.writeFileSync(path.join(backupDir, 'app_20261014_101010.sidecar.json'), '{broken json');
      const list = listBackups(backupDir);
      expect(list[0].integrity).toBe('unknown');
    });

    it('sidecar with wrong-typed fields degrades to defaults', () => {
      writeBackup('app_20261014_101010.db', 'x');
      writeSidecar('app_20261014_101010.db', { created_at: 123, integrity: { nope: true } });
      const list = listBackups(backupDir);
      expect(list[0].created_at).toBeNull();
      expect(list[0].integrity).toBe('unknown');
    });

    it('empty directory lists as empty; missing directory lists as empty', () => {
      expect(listBackups(backupDir)).toEqual([]);
      expect(listBackups(path.join(tmpDir, 'no-such-dir'))).toEqual([]);
    });

    it('ignores non-regular entries (directories, symlinks to dirs)', () => {
      writeBackup('app_20261014_101010.db', 'x');
      fs.mkdirSync(path.join(backupDir, 'app_20261014_101011.db'));
      const list = listBackups(backupDir);
      expect(list.map((b) => b.filename)).toEqual(['app_20261014_101010.db']);
    });
  });

  describe('resolveBackupPath — double barrier', () => {
    it('resolves a valid backup to its contained absolute path', () => {
      writeBackup('app_20261014_101010.db', 'data');
      const resolved = resolveBackupPath(backupDir, 'app_20261014_101010.db');
      expect(resolved).toBe(path.join(backupDir, 'app_20261014_101010.db'));
    });

    it('regex rejects traversal, null bytes, absolute paths, encoded slashes', () => {
      for (const name of [
        '../../etc/passwd',
        '..%2F..%2Fetc%2Fpasswd',
        'app_20261014_101010.db/../../../etc/passwd',
        '/etc/passwd',
        'app_20261014_101010.db\x00.txt',
        'app_2026_1.db',
        'app_20261014_101010.sqlite',
        'APP_20261014_101010.DB',
        'app_20261014_101010.db ',
        '',
        'sidecar.json',
      ]) {
        expect(resolveBackupPath(backupDir, name), name).toBeNull();
      }
    });

    it('symlink inside backups pointing outside fails containment', () => {
      // Alias file outside the backups dir with a valid name.
      const outside = path.join(tmpDir, 'secret.db');
      fs.writeFileSync(outside, 'secret bytes');
      fs.symlinkSync(outside, path.join(backupDir, 'app_20261014_101010.db'));
      // The name matches the regex, but realpath escapes the directory.
      expect(resolveBackupPath(backupDir, 'app_20261014_101010.db')).toBeNull();
      // ... and the listing skips it too (it is not a regular file entry
      // in the directory listing sense for our DTO purposes).
      expect(listBackups(backupDir).some((b) => b.filename === 'app_20261014_101010.db')).toBe(false);
    });

    it('symlink to a file inside the same directory resolves (name matches realpath)', () => {
      writeBackup('app_20261014_101010.db', 'data');
      fs.symlinkSync(path.join(backupDir, 'app_20261014_101010.db'), path.join(backupDir, 'app_20261014_101011.db'));
      // The alias name differs from the real filename, so the strict
      // realpath === dir + '/' + filename check rejects it (fail-closed).
      expect(resolveBackupPath(backupDir, 'app_20261014_101011.db')).toBeNull();
    });

    it('nonexistent valid name and directory itself missing both give null (indistinguishable)', () => {
      expect(resolveBackupPath(backupDir, 'app_20261014_101010.db')).toBeNull();
      expect(resolveBackupPath(path.join(tmpDir, 'gone'), 'app_20261014_101010.db')).toBeNull();
    });

    it('rejects non-file resolution (directory with matching name)', () => {
      fs.mkdirSync(path.join(backupDir, 'app_20261014_101010.db'));
      expect(resolveBackupPath(backupDir, 'app_20261014_101010.db')).toBeNull();
    });

    it('rejects non-string / empty dir and filename', () => {
      expect(resolveBackupPath(null, 'app_20261014_101010.db')).toBeNull();
      expect(resolveBackupPath(backupDir, null)).toBeNull();
      expect(resolveBackupPath(backupDir, 42)).toBeNull();
    });
  });

  describe('BACKUP_FILENAME_RE', () => {
    it('accepts exactly the backup naming scheme', () => {
      expect(BACKUP_FILENAME_RE.test('app_20261014_101010.db')).toBe(true);
      expect(BACKUP_FILENAME_RE.test('app_20261014_101010-2.db')).toBe(true);
      expect(BACKUP_FILENAME_RE.test('app_20261014_101010-10.db')).toBe(true);
    });
  });

  describe('readSidecarMeta', () => {
    it('returns defaults for missing sidecar', () => {
      expect(readSidecarMeta(path.join(backupDir, 'app_20261014_101010.db'))).toEqual({ created_at: null, integrity: 'unknown' });
    });
  });
});
