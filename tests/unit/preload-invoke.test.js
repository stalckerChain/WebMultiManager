import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import { createRequire } from 'module';
import vm from 'vm';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PRELOAD_PATH = resolve(__dirname, '../../gui/src/preload/index.js');

/**
 * Executes gui/src/preload/index.js with a controlled Electron mock.
 * Returns the object that was passed to contextBridge.exposeInMainWorld.
 *
 * Tracks all ipcRenderer.invoke calls and channels.
 */
const executePreloadWithMock = () => {
  const source = readFileSync(PRELOAD_PATH, 'utf-8');

  const invokedChannels = [];
  const ipcRenderer = {
    invoke: (channel, ...args) => {
      invokedChannels.push(channel);
      return Promise.resolve(`mock-result-${channel}`);
    },
    on: () => {},
    removeListener: () => {},
  };

  const exposedAPI = null;
  const contextBridge = {
    exposeInMainWorld: (key, api) => {
      // Store the API for later inspection
      Object.assign(exposedShape, api);
    },
  };

  const exposedShape = {};

  const sandbox = {
    require: (id) => {
      if (id === 'electron') return { contextBridge, ipcRenderer };
      // Fallback: createRequire for other modules
      const realRequire = createRequire(import.meta.url);
      return realRequire(id);
    },
    console,
    Promise,
    Set,
    Object,
    Array,
    Error,
    Symbol,
    Math,
    Date,
    JSON,
    RegExp,
    Map,
    WeakMap,
  };

  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);

  return { api: exposedShape, invokedChannels };
};

describe('Preload IPC behavioral regression (AC-05)', () => {
  it('electronAPI does not expose hooksStart or hooksStop', () => {
    const { api } = executePreloadWithMock();
    expect(api.hooksStart).toBeUndefined();
    expect(api.hooksStop).toBeUndefined();
  });

  it('invoke rejects hooks:start without calling ipcRenderer.invoke', async () => {
    const { api, invokedChannels } = executePreloadWithMock();
    const beforeCount = invokedChannels.length;

    await expect(api.invoke('hooks:start')).rejects.toThrow();
    expect(invokedChannels.length).toBe(beforeCount);
    expect(invokedChannels).not.toContain('hooks:start');
  });

  it('invoke rejects hooks:stop without calling ipcRenderer.invoke', async () => {
    const { api, invokedChannels } = executePreloadWithMock();
    const beforeCount = invokedChannels.length;

    await expect(api.invoke('hooks:stop')).rejects.toThrow();
    expect(invokedChannels.length).toBe(beforeCount);
    expect(invokedChannels).not.toContain('hooks:stop');
  });

  it('invoke still calls ipcRenderer for allowed unrelated channel', async () => {
    const { api, invokedChannels } = executePreloadWithMock();
    const beforeCount = invokedChannels.length;

    const result = await api.invoke('get-port');
    expect(invokedChannels.length).toBe(beforeCount + 1);
    expect(invokedChannels).toContain('get-port');
    expect(result).toContain('mock-result');
  });

  it('electronAPI exposes expected allowed channels', () => {
    const { api } = executePreloadWithMock();
    expect(typeof api.getPort).toBe('function');
    expect(typeof api.getPortAndToken).toBe('function');
    expect(typeof api.quitApp).toBe('function');
    expect(typeof api.selectFolder).toBe('function');
    expect(typeof api.selectFile).toBe('function');
    expect(typeof api.invoke).toBe('function');
  });
});
