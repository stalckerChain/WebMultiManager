import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const dataDirModule = path.resolve('src/core/data-dir.js');
const RESOLVER_CHILD_TIMEOUT_MS = 3000;
const RESOLVER_TEST_TIMEOUT_MS = 8000;

function expectedHomeFallback(home) {
  if (process.platform === 'win32') return path.join(home, 'AppData', 'Roaming', 'MultiManager');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'MultiManager');
  return path.join(home, '.config', 'MultiManager');
}

function runResolver(envOverrides = {}, cwd = process.cwd()) {
  const env = { ...process.env, VITEST: undefined, MULTIMANAGER_TEST_ISOLATION: undefined, MULTIMANAGER_DATA_DIR: undefined, ...envOverrides };
  for (const key of ['VITEST', 'MULTIMANAGER_TEST_ISOLATION', 'MULTIMANAGER_DATA_DIR', 'APPDATA', 'HOME', 'USERPROFILE']) {
    if (env[key] === undefined) delete env[key];
  }
  const script = `
    try {
      const resolver = require(${JSON.stringify(dataDirModule)});
      process.stdout.write(JSON.stringify({ data: resolver.getDataDir(), fallback: resolver.getFallbackDataDir() }));
    } catch (error) {
      process.stdout.write(JSON.stringify({ error: error.message }));
      process.exitCode = 1;
    }
  `;
  return spawnSync(process.execPath, ['-e', script], { cwd, env, encoding: 'utf8', timeout: RESOLVER_CHILD_TIMEOUT_MS });
}

function readResult(result) { return JSON.parse(result.stdout || '{}'); }

describe('data-dir resolver', () => {
  it('uses an absolute override', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-resolver-'));
    try {
      const result = runResolver({ MULTIMANAGER_DATA_DIR: dir });
      expect(result.status).toBe(0);
      expect(readResult(result).data).toBe(path.resolve(dir));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }, RESOLVER_TEST_TIMEOUT_MS);

  it('rejects a relative override', () => {
    const result = runResolver({ MULTIMANAGER_DATA_DIR: 'relative/path' });
    expect(result.status).not.toBe(0);
    expect(readResult(result).error).toMatch(/absolute/i);
  }, RESOLVER_TEST_TIMEOUT_MS);

  it('uses APPDATA first on Windows', () => {
    const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-appdata-'));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-home-'));
    try {
      const result = runResolver({ APPDATA: appData, HOME: home, USERPROFILE: home });
      expect(result.status).toBe(0);
      const resolved = readResult(result).fallback;
      if (process.platform === 'win32') expect(resolved).toBe(path.join(appData, 'MultiManager'));
      else expect(resolved).toBe(expectedHomeFallback(home));
    } finally { fs.rmSync(appData, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); }
  }, RESOLVER_TEST_TIMEOUT_MS);

  it('skips invalid HOME and uses valid USERPROFILE', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-userprofile-'));
    try {
      const result = runResolver({ APPDATA: undefined, HOME: 'relative-home', USERPROFILE: home });
      expect(result.status).toBe(0);
      const expected = expectedHomeFallback(home);
      expect(readResult(result).fallback).toBe(expected);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  }, RESOLVER_TEST_TIMEOUT_MS);

  it('uses valid HOME when USERPROFILE is invalid', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-home-'));
    try {
      const result = runResolver({ APPDATA: undefined, HOME: home, USERPROFILE: 'relative-userprofile' });
      expect(result.status).toBe(0);
      const expected = expectedHomeFallback(home);
      expect(readResult(result).fallback).toBe(expected);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  }, RESOLVER_TEST_TIMEOUT_MS);

  it('throws when no absolute home candidate exists', () => {
    const result = runResolver({ APPDATA: undefined, HOME: 'relative-home', USERPROFILE: 'relative-userprofile' });
    expect(result.status).not.toBe(0);
    expect(readResult(result).error).toMatch(/absolute/i);
  }, RESOLVER_TEST_TIMEOUT_MS);

  it('does not depend on process.cwd()', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-cwd-home-'));
    const cwdA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-cwd-a-'));
    const cwdB = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-cwd-b-'));
    try {
      const env = { APPDATA: undefined, HOME: home, USERPROFILE: undefined };
      const a = runResolver(env, cwdA);
      const b = runResolver(env, cwdB);
      expect(readResult(a).fallback).toBe(readResult(b).fallback);
      expect(readResult(a).fallback).not.toContain(cwdA);
      expect(readResult(b).fallback).not.toContain(cwdB);
    } finally { for (const dir of [home, cwdA, cwdB]) fs.rmSync(dir, { recursive: true, force: true }); }
  }, RESOLVER_TEST_TIMEOUT_MS);
});
