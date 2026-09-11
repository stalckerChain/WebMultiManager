import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

function readJson(url) {
  return JSON.parse(readFileSync(url, 'utf-8'));
}

const ROOT_PKG_URL = new URL('../../package.json', import.meta.url);
const GUI_PKG_URL = new URL('../../gui/package.json', import.meta.url);
const ROOT_LOCK_URL = new URL('../../package-lock.json', import.meta.url);
const GUI_LOCK_URL = new URL('../../gui/package-lock.json', import.meta.url);

const rootPkg = readJson(ROOT_PKG_URL);
const guiPkg = readJson(GUI_PKG_URL);
const rootLock = readJson(ROOT_LOCK_URL);
const guiLock = readJson(GUI_LOCK_URL);

function lockVersion(lock, name) {
  return lock.packages?.[`node_modules/${name}`]?.version;
}

describe('dependency-alignment — shared deps between root and GUI are aligned', () => {
  const guiDeps = guiPkg.dependencies || {};

  it('GUI lock фиксирует те же exact-версии, что и root lock (для shared-пакетов)', () => {
    for (const name of Object.keys(guiDeps)) {
      const rootVer = lockVersion(rootLock, name);
      const guiVer = lockVersion(guiLock, name);
      expect(guiVer, `GUI lock missing version for: ${name}`).toBeTruthy();
      if (rootVer) {
        expect(guiVer, `version drift for ${name}: root=${rootVer} gui=${guiVer}`).toBe(rootVer);
      }
    }
  });

  it('корневые записи lock содержат те же диапазоны, что и манифесты (для shared-пакетов)', () => {
    for (const [name, range] of Object.entries(guiDeps)) {
      if (rootPkg.dependencies?.[name]) {
        expect(rootLock.packages?.['']?.dependencies?.[name], `root lock range mismatch: ${name}`).toBe(range);
      }
      expect(guiLock.packages?.['']?.dependencies?.[name], `GUI lock range mismatch: ${name}`).toBe(range);
    }
  });
});
