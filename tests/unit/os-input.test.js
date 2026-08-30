import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

vi.mock('../../src/os-input/windows-hooks.js', () => ({
  windowsHooks: { start: vi.fn(), stop: vi.fn() },
  WindowsHooks: vi.fn(),
}), { virtual: true });

vi.mock('../../src/os-input/native-hooks/build/Release/hooks.node', () => ({
  start: vi.fn(() => true),
  stop: vi.fn(() => true),
}), { virtual: true });

import { InputCapture } from '../../src/os-input/input-capture.js';
import { WindowTracker } from '../../src/os-input/window-tracker.js';

describe('InputCapture', () => {
  let cap;

  beforeEach(() => {
    cap = new InputCapture();
    cap.active = true;
  });

  it('does not emit when inactive', () => {
    cap.active = false;
    const h = vi.fn();
    cap.on('mouseMove', h);
    cap.injectFromCdp({ type: 'mouseMove', x: 0, y: 0 });
    expect(h).not.toHaveBeenCalled();
  });

  it('emits mouseDown with client/viewport and diagnostic page coordinates', () => {
    const h = vi.fn();
    cap.on('mouseDown', h);
    cap.injectFromCdp({ type: 'mouseDown', x: 50, y: 60, clientX: 40, clientY: 45, button: 0, clickCount: 1 });
    expect(h).toHaveBeenCalledWith({ x: 50, y: 60, clientX: 40, clientY: 45, button: 0, clickCount: 1 });
  });

  it('mouseDown сохраняет button и clickCount когда они присутствуют', () => {
    const h = vi.fn();
    cap.on('mouseDown', h);
    cap.injectFromCdp({ type: 'mouseDown', x: 10, y: 20, clientX: 8, clientY: 12, button: 2, clickCount: 3 });
    const emitted = h.mock.calls[0][0];
    expect(emitted.button).toBe(2);
    expect(emitted.clickCount).toBe(3);
  });

  it('mouseDown без clickCount не получает фиктивный clickCount', () => {
    const h = vi.fn();
    cap.on('mouseDown', h);
    cap.injectFromCdp({ type: 'mouseDown', x: 10, y: 20, clientX: 8, clientY: 12, button: 0 });
    const emitted = h.mock.calls[0][0];
    expect(emitted.clickCount).toBeUndefined();
  });

  it('emits mouseUp with client/viewport and diagnostic page coordinates', () => {
    const h = vi.fn();
    cap.on('mouseUp', h);
    cap.injectFromCdp({ type: 'mouseUp', x: 50, y: 60, clientX: 40, clientY: 45, button: 0 });
    expect(h).toHaveBeenCalledWith({ x: 50, y: 60, clientX: 40, clientY: 45, button: 0 });
  });

  it('mouseUp сохраняет button и clickCount когда они присутствуют', () => {
    const h = vi.fn();
    cap.on('mouseUp', h);
    cap.injectFromCdp({ type: 'mouseUp', x: 10, y: 20, clientX: 8, clientY: 12, button: 1, clickCount: 1 });
    const emitted = h.mock.calls[0][0];
    expect(emitted.button).toBe(1);
    expect(emitted.clickCount).toBe(1);
  });

  it('missing client coordinates не заменяются нулями (пробрасываются undefined)', () => {
    const h = vi.fn();
    cap.on('mouseDown', h);
    cap.injectFromCdp({ type: 'mouseDown', x: 50, y: 60, button: 0 });
    const emitted = h.mock.calls[0][0];
    expect(emitted.clientX).toBeUndefined();
    expect(emitted.clientY).toBeUndefined();
    expect(emitted.x).toBe(50);
    expect(emitted.y).toBe(60);
  });

  it('emits click on mouseUp button 0', () => {
    const h = vi.fn();
    cap.on('click', h);
    cap.injectFromCdp({ type: 'click', x: 10, y: 20, button: 0, clickCount: 1 });
    expect(h).toHaveBeenCalledWith({ x: 10, y: 20, button: 0, clickCount: 1 });
  });

  it('no click on mouseDown', () => {
    const h = vi.fn();
    cap.on('click', h);
    cap.injectFromCdp({ type: 'mouseDown', x: 10, y: 20, button: 0 });
    expect(h).not.toHaveBeenCalled();
  });

  it('no click on right mouseUp', () => {
    const h = vi.fn();
    cap.on('click', h);
    cap.injectFromCdp({ type: 'click', x: 10, y: 20, button: 2, clickCount: 1 });
    expect(h).not.toHaveBeenCalled();
  });

  it('emits scroll preserving clientX/clientY, x/y, deltaX/deltaY, scrollX/scrollY', () => {
    const h = vi.fn();
    cap.on('scroll', h);
    cap.injectFromCdp({
      type: 'scroll',
      x: 100, y: 200,
      clientX: 55, clientY: 66,
      deltaX: 0, deltaY: -120,
      scrollX: 10, scrollY: 20,
    });
    expect(h).toHaveBeenCalledWith({
      x: 100, y: 200,
      clientX: 55, clientY: 66,
      deltaX: 0, deltaY: -120,
      scrollX: 10, scrollY: 20,
    });
  });

  it('scroll без clientX/clientY не получает фиктивные координаты (undefined → controller пропустит)', () => {
    const h = vi.fn();
    cap.on('scroll', h);
    cap.injectFromCdp({ type: 'scroll', x: 5, y: 6, deltaX: 0, deltaY: -100 });
    expect(h).toHaveBeenCalledTimes(1);
    const emitted = h.mock.calls[0][0];
    expect(emitted.x).toBe(5);
    expect(emitted.y).toBe(6);
    expect(emitted.clientX).toBeUndefined();
    expect(emitted.clientY).toBeUndefined();
    // Без числовых scrollX/scrollY событие не должно превращаться в прокрутку к (0,0).
    expect(emitted.scrollX).toBeUndefined();
    expect(emitted.scrollY).toBeUndefined();
  });

  it('scroll без clientX/clientY, но с числовыми scrollX/scrollY передаётся как document scroll', () => {
    const h = vi.fn();
    cap.on('scroll', h);
    cap.injectFromCdp({ type: 'scroll', x: 5, y: 6, deltaX: 0, deltaY: -100, scrollX: 0, scrollY: 40 });
    expect(h).toHaveBeenCalledTimes(1);
    const emitted = h.mock.calls[0][0];
    expect(emitted.scrollX).toBe(0);
    expect(emitted.scrollY).toBe(40);
    expect(emitted.clientX).toBeUndefined();
    expect(emitted.clientY).toBeUndefined();
  });

  it('wheel НЕ превращается в authoritative scroll (diagnostic only)', () => {
    const h = vi.fn();
    cap.on('scroll', h);
    cap.injectFromCdp({ type: 'wheel', deltaX: 0, deltaY: 100, scrollX: 0, scrollY: 0 });
    expect(h).not.toHaveBeenCalled();
  });

  it('wheel НЕ эмитит событие scroll даже с delta и scroll-полями', () => {
    const h = vi.fn();
    cap.on('scroll', h);
    cap.injectFromCdp({ type: 'wheel', x: 10, y: 20, deltaX: 0, deltaY: -120, scrollX: 5, scrollY: 8 });
    expect(h).not.toHaveBeenCalled();
  });

  it('не эмитит keyDown из CDP (мёртвое поведение удалено)', () => {
    const h = vi.fn();
    cap.on('keyDown', h);
    cap.injectFromCdp({ type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    expect(h).not.toHaveBeenCalled();
  });

  it('не эмитит keyUp из CDP (мёртвое поведение удалено)', () => {
    const h = vi.fn();
    cap.on('keyUp', h);
    cap.injectFromCdp({ type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    expect(h).not.toHaveBeenCalled();
  });

  it('не создаёт charInput из CDP keyDown (текст идёт через native hook)', () => {
    const h = vi.fn();
    cap.on('charInput', h);
    cap.injectFromCdp({ type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false });
    expect(h).not.toHaveBeenCalled();
  });

  it('emits mouseMove with client/viewport and diagnostic page coordinates', () => {
    const h = vi.fn();
    cap.on('mouseMove', h);
    cap.injectFromCdp({ type: 'mouseMove', x: 100, y: 200, clientX: 55, clientY: 66 });
    expect(h).toHaveBeenCalledTimes(1);
    expect(h).toHaveBeenCalledWith({ x: 100, y: 200, clientX: 55, clientY: 66 });
  });

  it('mouseMove без clientX/clientY пробрасывает undefined (controller пропустит)', () => {
    const h = vi.fn();
    cap.on('mouseMove', h);
    cap.injectFromCdp({ type: 'mouseMove', x: 1, y: 1 });
    expect(h).toHaveBeenCalledTimes(1);
    const emitted = h.mock.calls[0][0];
    expect(emitted.x).toBe(1);
    expect(emitted.y).toBe(1);
    expect(emitted.clientX).toBeUndefined();
    expect(emitted.clientY).toBeUndefined();
  });

  it('emits each mouseMove without buffering', () => {
    const h = vi.fn();
    cap.on('mouseMove', h);
    cap.injectFromCdp({ type: 'mouseMove', x: 1, y: 1, clientX: 1, clientY: 1 });
    cap.injectFromCdp({ type: 'mouseMove', x: 2, y: 2, clientX: 2, clientY: 2 });
    cap.injectFromCdp({ type: 'mouseMove', x: 3, y: 3, clientX: 3, clientY: 3 });
    expect(h).toHaveBeenCalledTimes(3);
    expect(h).toHaveBeenLastCalledWith({ x: 3, y: 3, clientX: 3, clientY: 3 });
  });

  it('stop clears state', () => {
    cap.stop();
    expect(cap.active).toBe(false);
  });
});

describe('VK mapping', () => {
  const { vkToKey, vkToCode } = require('../../src/os-input/vk-map.js');

  describe('vkToKey', () => {
    it('maps letter keys a-z', () => {
      expect(vkToKey(0x41)).toBe('a');
      expect(vkToKey(0x5A)).toBe('z');
    });

    it('maps digit keys 0-9', () => {
      expect(vkToKey(0x30)).toBe('0');
      expect(vkToKey(0x39)).toBe('9');
    });

    it('maps special keys', () => {
      expect(vkToKey(0x0D)).toBe('Enter');
      expect(vkToKey(0x1B)).toBe('Escape');
      expect(vkToKey(0x20)).toBe(' ');
      expect(vkToKey(0x08)).toBe('Backspace');
      expect(vkToKey(0x09)).toBe('Tab');
      expect(vkToKey(0x10)).toBe('Shift');
      expect(vkToKey(0x11)).toBe('Control');
      expect(vkToKey(0x12)).toBe('Alt');
    });

    it('maps arrow keys', () => {
      expect(vkToKey(0x25)).toBe('ArrowLeft');
      expect(vkToKey(0x26)).toBe('ArrowUp');
      expect(vkToKey(0x27)).toBe('ArrowRight');
      expect(vkToKey(0x28)).toBe('ArrowDown');
    });

    it('maps F keys', () => {
      expect(vkToKey(0x70)).toBe('F1');
      expect(vkToKey(0x7B)).toBe('F12');
    });

    it('returns VK_xxx for unknown', () => {
      expect(vkToKey(0xFF)).toBe('VK_255');
    });
  });

  describe('vkToCode', () => {
    it('maps letter keys', () => {
      expect(vkToCode(0x41)).toBe('KeyA');
      expect(vkToCode(0x5A)).toBe('KeyZ');
    });

    it('maps digit keys', () => {
      expect(vkToCode(0x30)).toBe('Digit0');
      expect(vkToCode(0x39)).toBe('Digit9');
    });

    it('maps special keys', () => {
      expect(vkToCode(0x0D)).toBe('Enter');
      expect(vkToCode(0x1B)).toBe('Escape');
      expect(vkToCode(0x20)).toBe('Space');
      expect(vkToCode(0x10)).toBe('ShiftLeft');
      expect(vkToCode(0x11)).toBe('ControlLeft');
      expect(vkToCode(0x12)).toBe('AltLeft');
    });

    it('maps arrow keys', () => {
      expect(vkToCode(0x25)).toBe('ArrowLeft');
      expect(vkToCode(0x26)).toBe('ArrowUp');
      expect(vkToCode(0x27)).toBe('ArrowRight');
      expect(vkToCode(0x28)).toBe('ArrowDown');
    });

    it('returns KeyXXX for unknown', () => {
      expect(vkToCode(0xFF)).toBe('Key255');
    });
  });
});

describe('WindowsHooks', () => {
  const { WindowsHooks } = require('../../src/os-input/windows-hooks.js');
  let hooks;

  beforeEach(() => {
    hooks = new WindowsHooks();
  });

  it('starts in stopped state', () => {
    expect(hooks.running).toBe(false);
  });

  it('stop is idempotent', () => {
    hooks.stop();
    expect(hooks.running).toBe(false);
  });
});

describe('WindowTracker', () => {
  let tracker;

  beforeEach(() => {
    tracker = new WindowTracker();
  });

  it('setMasterWindow stores handle and pid', () => {
    tracker.setMasterWindow(12345, 67890);
    expect(tracker.masterHwnd).toBe(12345);
    expect(tracker.masterPid).toBe(67890);
  });

  it('registerWindow stores profile info', () => {
    tracker.registerWindow('p1', 111, 222);
    expect(tracker.windowHandles.get('p1')).toEqual({ hwnd: 111, pid: 222 });
  });

  it('unregisterWindow removes profile', () => {
    tracker.registerWindow('p1', 111, 222);
    tracker.unregisterWindow('p1');
    expect(tracker.windowHandles.has('p1')).toBe(false);
  });

  it('clear resets all state', () => {
    tracker.setMasterWindow(12345, 67890);
    tracker.registerWindow('p1', 111, 222);
    tracker.clear();
    expect(tracker.masterHwnd).toBeNull();
    expect(tracker.windowHandles.size).toBe(0);
  });

  it('getProfileIdByPid finds profile', () => {
    tracker.registerWindow('p1', 111, 222);
    tracker.registerWindow('p2', 333, 444);
    expect(tracker.getProfileIdByPid(222)).toBe('p1');
    expect(tracker.getProfileIdByPid(444)).toBe('p2');
    expect(tracker.getProfileIdByPid(999)).toBeNull();
  });

  it('getProfileIdByHwnd finds profile', () => {
    tracker.registerWindow('p1', 111, 222);
    expect(tracker.getProfileIdByHwnd(111)).toBe('p1');
    expect(tracker.getProfileIdByHwnd(999)).toBeNull();
  });

  it('isMasterFocused returns false without master', () => {
    expect(tracker.isMasterFocused()).toBe(false);
  });
});

describe('NativeKeyboardHooks', () => {
  let hooks;

  beforeEach(async () => {
    const mod = await import('../../src/os-input/native-hooks/index.js');
    hooks = new mod.NativeKeyboardHooks();
  });

  it('starts in stopped state', () => {
    expect(hooks.running).toBe(false);
  });

  it('stop is idempotent', () => {
    hooks.stop();
    expect(hooks.running).toBe(false);
  });

  it('converts Ctrl+L event correctly', () => {
    const h = vi.fn();
    hooks.on('keyDown', h);
    hooks.running = true;

    hooks._onNativeEvent({
      wParam: 0x0100,
      vkCode: 0x4C,
      scanCode: 38,
      flags: 0,
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      sourcePid: 1234,
      isDown: true,
      isUp: false,
    });

    expect(h).toHaveBeenCalledTimes(1);
    const evt = h.mock.calls[0][0];
    expect(evt.key).toBe('l');
    expect(evt.code).toBe('KeyL');
    expect(evt.windowsVirtualKeyCode).toBe(0x4C);
    expect(evt.ctrlKey).toBe(true);
    expect(evt.altKey).toBe(false);
    expect(evt.sourcePid).toBe(1234);
  });

  it('converts Ctrl+T event correctly', () => {
    const h = vi.fn();
    hooks.on('keyDown', h);
    hooks.running = true;

    hooks._onNativeEvent({
      wParam: 0x0100,
      vkCode: 0x54,
      scanCode: 20,
      flags: 0,
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      sourcePid: 1234,
      isDown: true,
      isUp: false,
    });

    const evt = h.mock.calls[0][0];
    expect(evt.key).toBe('t');
    expect(evt.code).toBe('KeyT');
    expect(evt.ctrlKey).toBe(true);
  });

  it('emits charInput for printable chars without modifiers', () => {
    const h = vi.fn();
    hooks.on('charInput', h);
    hooks.running = true;

    hooks._onNativeEvent({
      wParam: 0x0100,
      vkCode: 0x41,
      scanCode: 30,
      flags: 0,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      altGr: false,
      text: 'a',
      sourcePid: 1234,
      isDown: true,
      isUp: false,
    });

    expect(h).toHaveBeenCalledWith({ text: 'a', sourcePid: 1234 });
  });

  it('emits charInput for Shift-символа с сохранением sourcePid', () => {
    const h = vi.fn();
    hooks.on('charInput', h);
    hooks.running = true;

    hooks._onNativeEvent({
      wParam: 0x0100,
      vkCode: 0x31,
      scanCode: 2,
      flags: 0,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      metaKey: false,
      altGr: false,
      text: '!',
      sourcePid: 555,
      isDown: true,
      isUp: false,
    });

    expect(h).toHaveBeenCalledWith({ text: '!', sourcePid: 555 });
  });

  it('does not emit charInput for Ctrl+a (browser shortcut)', () => {
    const h = vi.fn();
    hooks.on('charInput', h);
    hooks.running = true;

    hooks._onNativeEvent({
      wParam: 0x0100,
      vkCode: 0x41,
      scanCode: 30,
      flags: 0,
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      altGr: false,
      text: 'a',
      isDown: true,
      isUp: false,
    });

    expect(h).not.toHaveBeenCalled();
  });

  it('does not emit charInput for Meta+a', () => {
    const h = vi.fn();
    hooks.on('charInput', h);
    hooks.running = true;

    hooks._onNativeEvent({
      wParam: 0x0100,
      vkCode: 0x41,
      scanCode: 30,
      flags: 0,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: true,
      altGr: false,
      text: 'a',
      isDown: true,
      isUp: false,
    });

    expect(h).not.toHaveBeenCalled();
  });

  it('emits charInput for AltGr (right alt) symbol by layout result', () => {
    const h = vi.fn();
    hooks.on('charInput', h);
    hooks.running = true;

    hooks._onNativeEvent({
      wParam: 0x0100,
      vkCode: 0x40,
      scanCode: 29,
      flags: 0,
      ctrlKey: true,
      shiftKey: false,
      altKey: true,
      metaKey: false,
      altGr: true,
      text: '@',
      sourcePid: 777,
      isDown: true,
      isUp: false,
    });

    expect(h).toHaveBeenCalledWith({ text: '@', sourcePid: 777 });
  });

  it('does not emit charInput when text is empty (dead key / непечатная клавиша)', () => {
    const h = vi.fn();
    hooks.on('charInput', h);
    hooks.running = true;

    hooks._onNativeEvent({
      wParam: 0x0100,
      vkCode: 0xDC,
      scanCode: 43,
      flags: 0,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      altGr: false,
      text: '',
      sourcePid: 1234,
      isDown: true,
      isUp: false,
    });

    expect(h).not.toHaveBeenCalled();
  });

  it('does not emit charInput for Backspace (control char from ToUnicodeEx)', () => {
    const h = vi.fn();
    hooks.on('charInput', h);
    hooks.running = true;

    hooks._onNativeEvent({
      wParam: 0x0100,
      vkCode: 0x08,
      scanCode: 14,
      flags: 0,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      altGr: false,
      text: '\b',
      sourcePid: 1234,
      isDown: true,
      isUp: false,
    });

    expect(h).not.toHaveBeenCalled();
  });

  it('emits keyUp on key release', () => {
    const h = vi.fn();
    hooks.on('keyUp', h);
    hooks.running = true;

    hooks._onNativeEvent({
      wParam: 0x0101,
      vkCode: 0x11,
      scanCode: 29,
      flags: 0,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      sourcePid: 1234,
      isDown: false,
      isUp: true,
    });

    const evt = h.mock.calls[0][0];
    expect(evt.key).toBe('Control');
    expect(evt.code).toBe('ControlLeft');
    expect(evt.windowsVirtualKeyCode).toBe(0x11);
    expect(evt.sourcePid).toBe(1234);
  });

  it('does not emit when not running', () => {
    const h = vi.fn();
    hooks.on('keyDown', h);
    hooks.running = false;

    hooks._onNativeEvent({
      wParam: 0x0100,
      vkCode: 0x4C,
      scanCode: 38,
      flags: 0,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      isDown: true,
      isUp: false,
    });

    expect(h).not.toHaveBeenCalled();
  });
});
