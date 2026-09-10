import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PRELOAD_PATH = resolve(__dirname, '../../gui/src/preload/index.js');

// Extract ALLOWED_INVOKE array from preload source
const extractAllowedInvoke = () => {
  const src = readFileSync(PRELOAD_PATH, 'utf-8');
  const match = src.match(/const ALLOWED_INVOKE = new Set\(\[([\s\S]*?)\]\);/);
  if (!match) throw new Error('ALLOWED_INVOKE not found in preload');
  const items = match[1]
    .split(',')
    .map(s => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
  return new Set(items);
};

// Simulate preload invoke handler (logic extracted from gui/src/preload/index.js)
const createInvokeHandler = (allowedSet, invokeTracker) => {
  return (channel, ...args) => {
    if (!allowedSet.has(channel)) {
      return Promise.reject(new Error(`Channel ${channel} is not allowed`));
    }
    invokeTracker.count++;
    invokeTracker.channels.push(channel);
    return Promise.resolve(`mock-result-${channel}`);
  };
};

describe('Preload IPC regression (AC-05)', () => {
  it('hooksStart and hooksStop are NOT exposed in electronAPI shape', () => {
    const src = readFileSync(PRELOAD_PATH, 'utf-8');
    // electronAPI object should not contain hooksStart/hooksStop wrappers
    expect(src).not.toMatch(/hooksStart:\s*\(\)\s*=>\s*ipcRenderer\.invoke\(['"]hooks:start['"]\)/);
    expect(src).not.toMatch(/hooksStop:\s*\(\)\s*=>\s*ipcRenderer\.invoke\(['"]hooks:stop['"]\)/);
  });

  it('hooks channels are NOT in ALLOWED_INVOKE', () => {
    const allowed = extractAllowedInvoke();
    expect(allowed.has('hooks:start')).toBe(false);
    expect(allowed.has('hooks:stop')).toBe(false);
  });

  it('invoke rejects hooks:start without calling ipcRenderer.invoke', async () => {
    const allowed = extractAllowedInvoke();
    const tracker = { count: 0, channels: [] };
    const invoke = createInvokeHandler(allowed, tracker);

    await expect(invoke('hooks:start')).rejects.toThrow('not allowed');
    expect(tracker.count).toBe(0);
    expect(tracker.channels).not.toContain('hooks:start');
  });

  it('invoke rejects hooks:stop without calling ipcRenderer.invoke', async () => {
    const allowed = extractAllowedInvoke();
    const tracker = { count: 0, channels: [] };
    const invoke = createInvokeHandler(allowed, tracker);

    await expect(invoke('hooks:stop')).rejects.toThrow('not allowed');
    expect(tracker.count).toBe(0);
    expect(tracker.channels).not.toContain('hooks:stop');
  });

  it('invoke still calls ipcRenderer for allowed unrelated channel', async () => {
    const allowed = extractAllowedInvoke();
    const tracker = { count: 0, channels: [] };
    const invoke = createInvokeHandler(allowed, tracker);

    const result = await invoke('get-port');
    expect(tracker.count).toBe(1);
    expect(tracker.channels).toContain('get-port');
    expect(result).toContain('mock-result');
  });

  it('existing IPC channels are preserved in ALLOWED_INVOKE', () => {
    const allowed = extractAllowedInvoke();
    // Verify that common channels are still allowed
    expect(allowed.has('get-port')).toBe(true);
    expect(allowed.has('get-port-and-token')).toBe(true);
    expect(allowed.has('quit-app')).toBe(true);
    expect(allowed.has('dialog:select-folder')).toBe(true);
    expect(allowed.has('dialog:select-file')).toBe(true);
    expect(allowed.has('pty:start')).toBe(true);
    expect(allowed.has('pty:stop')).toBe(true);
    expect(allowed.has('browser:check')).toBe(true);
    expect(allowed.has('browser:install')).toBe(true);
    expect(allowed.has('browser:path')).toBe(true);
  });
});
