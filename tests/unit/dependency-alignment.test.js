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

describe('dependency-alignment — backend-зависимости root и GUI согласованы', () => {
  const rootDeps = rootPkg.dependencies || {};

  it('GUI содержит все production-пакеты root с тем же semver-диапазоном', () => {
    // Arrange: root — источник истины, GUI — потребитель канонического src/
    // Act + Assert: только root -> GUI направление, GUI-only пакеты не проверяются
    for (const [name, range] of Object.entries(rootDeps)) {
      expect(guiPkg.dependencies?.[name], `GUI missing backend dep: ${name}`).toBe(range);
    }
  });

  it('GUI lock фиксирует те же exact-версии, что и root lock', () => {
    for (const name of Object.keys(rootDeps)) {
      const rootVer = lockVersion(rootLock, name);
      const guiVer = lockVersion(guiLock, name);
      expect(rootVer, `root lock missing version for: ${name}`).toBeTruthy();
      expect(guiVer, `GUI lock missing version for: ${name}`).toBeTruthy();
      expect(guiVer, `version drift for ${name}: root=${rootVer} gui=${guiVer}`).toBe(rootVer);
    }
  });

  it('корневые записи lock содержат те же диапазоны, что и манифесты', () => {
    for (const [name, range] of Object.entries(rootDeps)) {
      expect(rootLock.packages?.['']?.dependencies?.[name], `root lock range mismatch: ${name}`).toBe(range);
      expect(guiLock.packages?.['']?.dependencies?.[name], `GUI lock range mismatch: ${name}`).toBe(range);
    }
  });
});
