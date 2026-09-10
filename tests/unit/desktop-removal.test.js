import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, '../../');
const require = createRequire(import.meta.url);

const tracked = (rel) => existsSync(resolve(ROOT, rel));

describe('Desktop subsystems removal (regression)', () => {
  it('src/multi-control/** is deleted', () => {
    expect(tracked('src/multi-control/index.js')).toBe(false);
    expect(tracked('src/multi-control/cdp-manager.js')).toBe(false);
    expect(tracked('src/multi-control/mouse-smoothing.js')).toBe(false);
  });

  it('src/os-input/** is deleted', () => {
    expect(tracked('src/os-input/index.js')).toBe(false);
    expect(tracked('src/os-input/input-capture.js')).toBe(false);
    expect(tracked('src/os-input/window-tracker.js')).toBe(false);
    expect(tracked('src/os-input/hook-worker.js')).toBe(false);
    expect(tracked('src/os-input/windows-hooks.js')).toBe(false);
    expect(tracked('src/os-input/vk-map.js')).toBe(false);
  });

  it('routers are deleted', () => {
    expect(tracked('src/api/multi-control.js')).toBe(false);
    expect(tracked('src/api/window-arranger.js')).toBe(false);
  });

  it('Electron hooks IPC/main/preload files are deleted', () => {
    expect(tracked('gui/src/main/keyboard-hooks.js')).toBe(false);
    expect(tracked('gui/src/main/keyboard-hooks-payload.js')).toBe(false);
  });

  it('renderer store and view are deleted', () => {
    expect(tracked('gui/src/renderer/stores/sync.js')).toBe(false);
    expect(tracked('gui/src/renderer/views/WindowArranger.vue')).toBe(false);
  });

  it('native-hooks build artifacts are deleted', () => {
    expect(tracked('src/os-input/native-hooks/build/config.gypi')).toBe(false);
    expect(tracked('src/os-input/native-hooks/build/hooks.vcxproj')).toBe(false);
    expect(tracked('src/os-input/native-hooks/build/hooks.vcxproj.filters')).toBe(false);
    expect(tracked('src/os-input/native-hooks/binding.gyp')).toBe(false);
    expect(tracked('src/os-input/native-hooks/hooks.cc')).toBe(false);
    expect(tracked('src/os-input/native-hooks/index.js')).toBe(false);
  });

  it('dependencies are removed from manifests', () => {
    const rootPkg = require(resolve(ROOT, 'package.json'));
    const guiPkg = require(resolve(ROOT, 'gui/package.json'));

    expect(rootPkg.dependencies['ghost-cursor']).toBeUndefined();
    expect(rootPkg.dependencies['koffi']).toBeUndefined();
    expect(guiPkg.dependencies['ghost-cursor']).toBeUndefined();
    expect(guiPkg.dependencies['koffi']).toBeUndefined();
    expect(rootPkg.devDependencies['node-addon-api']).toBeUndefined();
    expect(rootPkg.scripts['build:native']).toBeUndefined();
  });

  it('native-hooks .gitignore rules removed', () => {
    const gitignore = readFileSync(resolve(ROOT, '.gitignore'), 'utf-8');
    expect(gitignore).not.toMatch(/!src\/os-input\/native-hooks\/build\//);
    expect(gitignore).not.toMatch(/\/src\/os-input\/native-hooks\/build\/binding\.sln/);
  });
});
