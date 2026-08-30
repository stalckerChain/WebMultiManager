import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('ghost-cursor', () => ({
  path: vi.fn((from, to) => {
    const pts = [];
    for (let i = 0; i <= 10; i++) {
      const t = i / 10;
      pts.push({
        x: from.x + (to.x - from.x) * t,
        y: from.y + (to.y - from.y) * t,
        timestamp: i * 8,
      });
    }
    return pts;
  }),
}));

await import('ghost-cursor');

import { MultiController } from '../../src/multi-control/index.js';

function createMockCdp() {
  return {
    dispatchMouseEvent: vi.fn(),
    dispatchMouseEventToSession: vi.fn(),
    dispatchKeyEvent: vi.fn(),
    dispatchKeyEventToSession: vi.fn(),
    insertText: vi.fn(),
    insertTextToSession: vi.fn(),
    reloadSession: vi.fn().mockResolvedValue({ applied: true, status: 'ok' }),
    getPageScroll: vi.fn().mockResolvedValue({ scrollX: 0, scrollY: 0 }),
    scrollToSession: vi.fn().mockResolvedValue({ applied: true }),
    getPageScrollForSession: vi.fn().mockResolvedValue({ scrollX: 0, scrollY: 0 }),
    activateAndFocusTarget: vi.fn().mockResolvedValue(undefined),
    getPageTargets: vi.fn().mockResolvedValue([]),
    browserConnections: new Map(),
  };
}

describe('MultiController', () => {
  let controller;
  let mockCdp;

  beforeEach(() => {
    mockCdp = createMockCdp();
    controller = new MultiController(mockCdp);
  });

  function seedSlaveSession(slaveId, sessionId, targetId) {
    const tid = targetId || `${slaveId}-target`;
    const sid = sessionId || `${slaveId}-session`;
    const bc = mockCdp.browserConnections.get(slaveId) || { ws: {}, targetSessions: new Map(), cdpPort: 1 };
    bc.targetSessions.set(tid, { ws: {}, sessionId: sid, targetId: tid, profileId: slaveId });
    mockCdp.browserConnections.set(slaveId, bc);
    return sid;
  }

  // Seed mapped session активного master tab: ввод идёт только в mapped session,
  // default/first session не используется (даже при активном mapping отсутствии).
  function seedMappedSlave(slaveId, sessionId, targetId, activeTab = 'active-tab') {
    const sid = seedSlaveSession(slaveId, sessionId, targetId);
    const tid = targetId || `${slaveId}-target`;
    controller.mapTab(activeTab, slaveId, tid);
    controller.activeMasterTab = activeTab;
    return sid;
  }

  describe('управление master/slave', () => {
    it('устанавливает master', () => {
      controller.setMaster('profile-1');
      const status = controller.getStatus();

      expect(status.active).toBe(true);
      expect(status.masterId).toBe('profile-1');
    });

    it('добавляет slave', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      await controller.addSlave('slave-2');

      const status = controller.getStatus();
      expect(status.slaveCount).toBe(2);
      expect(status.slaves).toContain('slave-1');
      expect(status.slaves).toContain('slave-2');
    });

    it('удаляет slave', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      await controller.addSlave('slave-2');
      controller.removeSlave('slave-1');

      const status = controller.getStatus();
      expect(status.slaveCount).toBe(1);
      expect(status.slaves).not.toContain('slave-1');
    });

    it('останавливает multi-control', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      controller.stop();

      const status = controller.getStatus();
      expect(status.active).toBe(false);
      expect(status.masterId).toBeNull();
      expect(status.slaveCount).toBe(0);
    });
  });

  describe('трансляция событий', () => {
    it('не отправляет если не активен', async () => {
      await controller.onMouseMoved({ x: 100, y: 200 });
      expect(mockCdp.dispatchMouseEvent).not.toHaveBeenCalled();
    });

    it('не отправляет если нет cdp', async () => {
      controller.cdp = null;
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      await controller.onClick({ x: 100, y: 200, button: 'left', clickCount: 1 });
      expect(mockCdp.dispatchMouseEvent).not.toHaveBeenCalled();
    });

    it('транслирует клик на slaves через CDP', async () => {
      controller.setMaster('master-1');
      controller.setWindowPosition('master-1', 0, 0, 1920, 1080);
      controller.setWindowPosition('slave-1', 1920, 0, 1920, 1080);
      controller.setWindowPosition('slave-2', 0, 1080, 1920, 1080);
      await controller.addSlave('slave-1');
      await controller.addSlave('slave-2');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');
      seedMappedSlave('slave-2', 's-2', 'slave-2-target');

      await controller.onMousePressed({ x: 100, y: 200, clientX: 100, clientY: 200, button: 0, clickCount: 1 });
      await controller.onMouseReleased({ x: 100, y: 200, clientX: 100, clientY: 200, button: 0 });

      const press = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mousePressed');
      const release = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mouseReleased');
      expect(press).toHaveLength(2);
      expect(release).toHaveLength(2);
      expect(mockCdp.dispatchMouseEvent).not.toHaveBeenCalled();
    });

    it('транслирует клавиатуру', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      await controller.onKeyDown({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await controller.onKeyUp({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });

      expect(mockCdp.dispatchKeyEventToSession).toHaveBeenCalledTimes(2);
      expect(mockCdp.dispatchKeyEvent).not.toHaveBeenCalled();
    });

    it('транслирует текст через insertText', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      await controller.onCharInput({ text: 'a' });

      expect(mockCdp.insertTextToSession).toHaveBeenCalledWith('slave-1', 's-1', 'a');
      expect(mockCdp.insertText).not.toHaveBeenCalled();
    });

    it('не форвардит Ctrl+W/T/N в slave (browser-level сочетания)', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');

      await controller.onKeyDown({ key: 'w', code: 'KeyW', windowsVirtualKeyCode: 87, ctrlKey: true });
      await controller.onKeyDown({ key: 't', code: 'KeyT', windowsVirtualKeyCode: 84, ctrlKey: true });
      await controller.onKeyDown({ key: 'n', code: 'KeyN', windowsVirtualKeyCode: 78, ctrlKey: true });

      expect(mockCdp.dispatchKeyEvent).not.toHaveBeenCalled();
    });

    it('форвардит Ctrl+1 в slave ровно один раз', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      await controller.onKeyDown({ key: '1', code: 'Digit1', windowsVirtualKeyCode: 49, ctrlKey: true });

      expect(mockCdp.dispatchKeyEventToSession).toHaveBeenCalledTimes(1);
      expect(mockCdp.dispatchKeyEventToSession).toHaveBeenCalledWith('slave-1', 's-1', 'keyDown', expect.objectContaining({ key: '1', modifiers: 2 }));
    });

    it('транслирует scroll как authoritative document scroll (scrollToSession, без mouseWheel)', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      await controller.scrollTo({ clientX: 0, clientY: 0, scrollX: 0, scrollY: 200 });
      await new Promise(r => setTimeout(r, 40));

      expect(mockCdp.scrollToSession).toHaveBeenCalledWith('slave-1', 's-1', 0, 200);
      const wheelCalls = mockCdp.dispatchMouseEvent.mock.calls.filter(c => c[1] === 'mouseWheel');
      expect(wheelCalls).toHaveLength(0);
    });
  });

  describe('viewport coordinates (clientX/clientY)', () => {
  async function setupMappedSlaves(slaveIds, { activeTab = 'active-tab' } = {}) {
    controller.setMaster('master-1');
    for (let i = 0; i < slaveIds.length; i++) {
      const sid = slaveIds[i];
      await controller.addSlave(sid);
      const tid = `${sid}-target`;
      const sess = `sess-${i + 1}`;
      seedSlaveSession(sid, sess, tid);
      controller.mapTab(activeTab, sid, tid);
    }
    controller.activeMasterTab = activeTab;
  }

  it('master + четыре mapped slave получают press/release в одинаковых rounded client coordinates', async () => {
    const ids = ['slave-1', 'slave-2', 'slave-3', 'slave-4'];
    for (const id of ids) controller.setWindowPosition(id, 0, 0, 1920, 1080);
    await setupMappedSlaves(ids);

    // page (999,999) игнорируется; используются viewport client coordinates
    await controller.onMousePressed({ x: 999, y: 999, clientX: 100.6, clientY: 200.4, button: 0, clickCount: 1 });
    await controller.onMouseReleased({ x: 999, y: 999, clientX: 100.6, clientY: 200.4, button: 0 });

    for (const id of ids) {
      const pressed = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[0] === id && c[2] === 'mousePressed');
      expect(pressed).toHaveLength(1);
      expect(pressed[0][3]).toEqual(expect.objectContaining({ x: 101, y: 200 }));
      const released = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[0] === id && c[2] === 'mouseReleased');
      expect(released).toHaveLength(1);
      expect(released[0][3]).toEqual(expect.objectContaining({ x: 101, y: 200 }));
    }
  });

  it('разные stale scroll у slave не влияют на mouse результат', async () => {
    controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
    controller.setWindowPosition('slave-2', 0, 0, 1920, 1080);
    await setupMappedSlaves(['slave-1', 'slave-2']);
    // Намеренно разные/устаревшие scroll разных вкладок — не должны применяться.
    controller.slaves.get('slave-1').scroll = { scrollX: 0, scrollY: 100 };
    controller.slaves.get('slave-2').scroll = { scrollX: 0, scrollY: 340 };

    await controller.onMousePressed({ x: 300, y: 400, clientX: 50, clientY: 60, button: 0, clickCount: 1 });

    for (const id of ['slave-1', 'slave-2']) {
      const pressed = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[0] === id && c[2] === 'mousePressed');
      expect(pressed[0][3]).toEqual(expect.objectContaining({ x: 50, y: 60 }));
    }
  });

  it('разные windowPositions не меняют coordinates', async () => {
    controller.setWindowPosition('slave-1', 2000, 0, 1920, 1080);
    controller.setWindowPosition('slave-2', 0, 1080, 1920, 1080);
    await setupMappedSlaves(['slave-1', 'slave-2']);

    await controller.onMousePressed({ x: 777, y: 777, clientX: 150, clientY: 200, button: 0, clickCount: 1 });

    for (const id of ['slave-1', 'slave-2']) {
      const pressed = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[0] === id && c[2] === 'mousePressed');
      expect(pressed[0][3]).toEqual(expect.objectContaining({ x: 150, y: 200 }));
    }
  });

  it('после scroll pageY != clientY: используется client coordinate', async () => {
    controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
    await setupMappedSlaves(['slave-1']);

    // page (300,400), client (50,60) — dispatch обязан использовать (50,60)
    await controller.onMousePressed({ x: 300, y: 400, clientX: 50, clientY: 60, button: 0, clickCount: 1, scrollX: 0, scrollY: 340 });

    const pressed = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mousePressed');
    expect(pressed[0][3]).toEqual(expect.objectContaining({ x: 50, y: 60 }));
  });

  it('invalid client coordinates не вызывают dispatch в (0,0)', async () => {
    controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
    await setupMappedSlaves(['slave-1']);

    // Отсутствующие clientX/clientY — событие пропускается целиком.
    await controller.onMousePressed({ x: 100, y: 200, button: 0, clickCount: 1 });

    expect(mockCdp.dispatchMouseEventToSession).not.toHaveBeenCalled();
    expect(controller._debugStats.mouseEventsSkippedInvalidViewport).toBe(1);

    // Нечисловые client-координаты также пропускаются.
    await controller.onMousePressed({ clientX: 'a', clientY: null, x: 10, y: 10, button: 0, clickCount: 1 });
    expect(mockCdp.dispatchMouseEventToSession).not.toHaveBeenCalled();
    expect(controller._debugStats.mouseEventsSkippedInvalidViewport).toBe(2);
  });

  it('unmapped slave пропускается, остальные продолжают', async () => {
    controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
    controller.setWindowPosition('slave-2', 0, 0, 1920, 1080);
    await setupMappedSlaves(['slave-1', 'slave-2']);
    // slave-2 не имеет сессии в targetSessions (mapping есть, но session отсутствует)
    const bc2 = mockCdp.browserConnections.get('slave-2');
    bc2.targetSessions.delete('slave-2-target');
    mockCdp.browserConnections.set('slave-2', bc2);

    await controller.onMousePressed({ clientX: 100, clientY: 200, x: 100, y: 200, button: 0, clickCount: 1 });

    const slave1Pressed = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[0] === 'slave-1' && c[2] === 'mousePressed');
    const slave2Pressed = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[0] === 'slave-2');
    expect(slave1Pressed).toHaveLength(1);
    expect(slave2Pressed).toHaveLength(0);
    expect(controller._debugStats.mouseDispatchSkippedNoMapping).toBeGreaterThanOrEqual(1);
  });

  it('dispatch идёт в session active mapping, не first/default session', async () => {
    controller.setMaster('master-1');
    await controller.addSlave('slave-1');
    seedSlaveSession('slave-1', 'first-sess', 'first-target');
    seedSlaveSession('slave-1', 'mapped-sess', 'mapped-target');
    controller.mapTab('active-tab', 'slave-1', 'mapped-target');
    controller.activeMasterTab = 'active-tab';

    await controller.onMousePressed({ clientX: 100, clientY: 200, x: 100, y: 200, button: 0, clickCount: 1 });

    const pressed = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mousePressed');
    expect(pressed).toHaveLength(1);
    expect(pressed[0][1]).toBe('mapped-sess');
    expect(mockCdp.dispatchMouseEvent).not.toHaveBeenCalled();
  });

  it('press после pending move выполняет setTarget(clientX, clientY), flush(), затем press', async () => {
    controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
    await setupMappedSlaves(['slave-1']);
    controller.onMouseMoved({ clientX: 10, clientY: 10, x: 10, y: 10 });
    expect(controller._pendingMove).not.toBeNull();

    const smoother = controller.smoothers.get('slave-1');
    const setTargetSpy = vi.spyOn(smoother, 'setTarget');
    const flushSpy = vi.spyOn(smoother, 'flush');
    mockCdp.dispatchMouseEventToSession.mockClear();

    await controller.onMousePressed({ clientX: 200, clientY: 300, x: 200, y: 300, button: 0, clickCount: 1 });

    expect(setTargetSpy).toHaveBeenCalledWith(200, 300);
    expect(flushSpy).toHaveBeenCalled();

    const moved = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mouseMoved');
    const pressed = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mousePressed');
    expect(moved.length).toBeGreaterThan(0);
    expect(moved[moved.length - 1][3]).toEqual(expect.objectContaining({ x: 200, y: 300 }));
    expect(pressed[pressed.length - 1][3]).toEqual(expect.objectContaining({ x: 200, y: 300 }));
  });

  it('дополнительный synthetic click не появляется', async () => {
    controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
    await setupMappedSlaves(['slave-1']);

    await controller.onClick({ clientX: 100, clientY: 200, button: 0, clickCount: 1 });

    const clickCalls = [
      ...mockCdp.dispatchMouseEvent.mock.calls.filter(c => c[1] === 'click'),
      ...mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'click'),
    ];
    expect(clickCalls).toHaveLength(0);
  });

  it('_viewportCoords возвращает null для нечисловых client координат', () => {
    expect(controller._viewportCoords({ clientX: 5, clientY: 6 })).toEqual({ x: 5, y: 6 });
    expect(controller._viewportCoords({ clientX: 5.4, clientY: 6.6 })).toEqual({ x: 5, y: 7 });
    expect(controller._viewportCoords({ clientX: -3, clientY: 6 })).toEqual({ x: 0, y: 6 });
    expect(controller._viewportCoords({ clientX: 'a', clientY: 6 })).toBeNull();
    expect(controller._viewportCoords({ x: 5, y: 6 })).toBeNull();
    expect(controller._viewportCoords({})).toBeNull();
  });
});

  // Регрессия: рассинхрон курсора после прокрутки колесом.
  // Раньше scroll считался накоплением дельт, а mouse hit-testing вычитал
  // slaveScroll из page-координат. Фикс: mouse использует viewport clientX/clientY,
  // scroll остаётся отдельным authoritative каналом (window.scrollTo).
  describe('регрессия: mouse-координаты не зависят от scroll state', () => {
    it('_viewportCoords использует client координаты без master/slave scroll (баг 1)', () => {
      // master прокручен на 300, slave — на 100; mouse результат одинаков (client).
      expect(controller._viewportCoords({ clientX: 100, clientY: 500, x: 800, y: 800 })).toEqual({ x: 100, y: 500 });
    });

    it('onMouseMoved использует clientX/clientY, а не pageX/pageY', async () => {
      controller.setMaster('master-1');
      controller.setWindowPosition('master-1', 0, 0, 1920, 1080);
      controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
      await controller.addSlave('slave-1');

      // page (400,500), client (100,150); scroll мастера 300 в расчёт не идёт.
      await controller.onMouseMoved({ x: 400, y: 500, clientX: 100, clientY: 150, scrollX: 0, scrollY: 300 });
      await new Promise(r => setTimeout(r, 25));

      const smoother = controller.smoothers.get('slave-1');
      expect(smoother._target).toEqual({ x: 100, y: 150 });
    });

    it('_broadcastMouse (клик) использует clientX/clientY, а не pageX/pageY', async () => {
      controller.setMaster('master-1');
      controller.setWindowPosition('master-1', 0, 0, 1920, 1080);
      controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      await controller.onMousePressed({ x: 400, y: 500, clientX: 100, clientY: 150, button: 0, clickCount: 1, scrollX: 0, scrollY: 300 });

      expect(mockCdp.dispatchMouseEventToSession).toHaveBeenCalledWith(
        'slave-1',
        's-1',
        'mousePressed',
        expect.objectContaining({ x: 100, y: 150 })
      );
    });

    it('scrollTo пишет реальный scroll мастера из события, а не накапливает дельты (баг 3)', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');

      await controller.scrollTo({ clientX: 0, clientY: 0, deltaY: 40, scrollX: 0, scrollY: 250 });

      expect(controller.masterScroll).toEqual({ scrollX: 0, scrollY: 250 });
    });

    it('scrollTo без scrollX/scrollY в событии не ломает masterScroll', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      controller.masterScroll = { scrollX: 0, scrollY: 100 };

      await controller.scrollTo({ clientX: 0, clientY: 0, deltaY: 40 });

      expect(controller.masterScroll).toEqual({ scrollX: 0, scrollY: 100 });
    });

    it('slaveScroll синхронизируется реальным window.scrollY после серии scroll-событий (баг 2)', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');
      // Реальный scroll страницы slave может отличаться от запрошенного (clamp).
      mockCdp.getPageScrollForSession.mockResolvedValue({ scrollX: 0, scrollY: 512 });

      await controller.scrollTo({ scrollX: 0, scrollY: 200 });
      await new Promise(r => setTimeout(r, 40));

      const slaveData = controller.slaves.get('slave-1');
      expect(slaveData.scroll).toEqual({ scrollX: 0, scrollY: 512 });
    });

    it('masterScroll имеет формат {scrollX, scrollY} в конструкторе и после stop', () => {
      expect(controller.masterScroll).toEqual({ scrollX: 0, scrollY: 0 });
      controller.setMaster('master-1');
      controller.masterScroll = { scrollX: 10, scrollY: 20 };
      controller.stop();
      expect(controller.masterScroll).toEqual({ scrollX: 0, scrollY: 0 });
    });
  });

  describe('smoother мыши', () => {
    it('onMouseMoved вызывает smoother.setTarget для каждого слейва', async () => {
      controller.setMaster('master-1');
      controller.setWindowPosition('master-1', 0, 0, 1920, 1080);
      controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
      await controller.addSlave('slave-1');

      await controller.onMouseMoved({ x: 100, y: 200, clientX: 100, clientY: 200 });
      await new Promise(r => setTimeout(r, 25));

      const smoother = controller.smoothers.get('slave-1');
      expect(smoother).toBeDefined();
      expect(smoother._target).toEqual({ x: 100, y: 200 });
    });

      it('flush перед кликом dispatches final point', async () => {
        controller.setMaster('master-1');
        controller.setWindowPosition('master-1', 0, 0, 1920, 1080);
        controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
        await controller.addSlave('slave-1');
        seedMappedSlave('slave-1', 's-1', 'slave-1-target');

        controller.onMouseMoved({ x: 100, y: 200, clientX: 100, clientY: 200 });
        await new Promise(r => setTimeout(r, 2));

        mockCdp.dispatchMouseEvent.mockClear();
        mockCdp.dispatchMouseEventToSession.mockClear();
        await controller.onMousePressed({ x: 100, y: 200, clientX: 100, clientY: 200, button: 0, clickCount: 1 });

        const allMouseMoved = [
          ...mockCdp.dispatchMouseEvent.mock.calls.filter(c => c[1] === 'mouseMoved'),
          ...mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mouseMoved'),
        ];
        const flushCall = allMouseMoved[allMouseMoved.length - 1];
        expect(flushCall).toBeDefined();
      });

    it('smoother.stop() вызывается в removeSlave', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      const smoother = controller.smoothers.get('slave-1');
      const stopSpy = vi.spyOn(smoother, 'stop');

      controller.removeSlave('slave-1');

      expect(stopSpy).toHaveBeenCalled();
      expect(controller.smoothers.has('slave-1')).toBe(false);
    });
  });

  describe('throttling входящих mousemove', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    function setupSlaves(count) {
      controller.setMaster('master-1');
      controller.setWindowPosition('master-1', 0, 0, 1920, 1080);
      for (let i = 1; i <= count; i++) {
        controller.setWindowPosition(`slave-${i}`, 0, 0, 1920, 1080);
      }
    }

    it('latest-event-wins: за интервал обрабатывается только последнее событие', async () => {
      setupSlaves(1);
      await controller.addSlave('slave-1');
      const spy = vi.spyOn(controller.smoothers.get('slave-1'), 'setTarget');

      controller.onMouseMoved({ x: 10, y: 10, clientX: 10, clientY: 10 });
      controller.onMouseMoved({ x: 50, y: 50, clientX: 50, clientY: 50 });
      controller.onMouseMoved({ x: 100, y: 100, clientX: 100, clientY: 100 });
      expect(spy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(16);

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(100, 100);
    });

    it('единый controller-level throttle: один setTarget на каждый slave за интервал', async () => {
      setupSlaves(2);
      await controller.addSlave('slave-1');
      await controller.addSlave('slave-2');
      const spy1 = vi.spyOn(controller.smoothers.get('slave-1'), 'setTarget');
      const spy2 = vi.spyOn(controller.smoothers.get('slave-2'), 'setTarget');

      controller.onMouseMoved({ x: 10, y: 20, clientX: 10, clientY: 20 });
      controller.onMouseMoved({ x: 30, y: 40, clientX: 30, clientY: 40 });
      controller.onMouseMoved({ x: 50, y: 60, clientX: 50, clientY: 60 });
      vi.advanceTimersByTime(16);

      expect(spy1).toHaveBeenCalledTimes(1);
      expect(spy2).toHaveBeenCalledTimes(1);
      expect(spy1).toHaveBeenCalledWith(50, 60);
      expect(spy2).toHaveBeenCalledWith(50, 60);
    });

    it('не накапливает лишние setTarget при интенсивном потоке событий', async () => {
      setupSlaves(1);
      await controller.addSlave('slave-1');
      const spy = vi.spyOn(controller.smoothers.get('slave-1'), 'setTarget');

      for (let i = 0; i < 25; i++) {
        controller.onMouseMoved({ x: i, y: 0, clientX: i, clientY: 0 });
      }
      expect(spy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(16);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenLastCalledWith(24, 0);
    });

    it('stop() очищает pending и timer', async () => {
      setupSlaves(1);
      await controller.addSlave('slave-1');
      const spy = vi.spyOn(controller.smoothers.get('slave-1'), 'setTarget');

      controller.onMouseMoved({ x: 10, y: 10, clientX: 10, clientY: 10 });
      expect(controller._throttleTimer).not.toBeNull();

      controller.stop();
      expect(controller._throttleTimer).toBeNull();
      expect(controller._pendingMove).toBeNull();

      vi.advanceTimersByTime(100);
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe('адаптивные параметры smoother', () => {
    it('1–2 slave: stepInterval=8, maxPoints=60, moveSpeed=5', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      const s = controller.smoothers.get('slave-1');
      expect(s.stepInterval).toBe(8);
      expect(s._maxPoints).toBe(60);
      expect(s.moveSpeed).toBe(5);
    });

    it('3–4 slave: stepInterval=12, maxPoints=40', async () => {
      controller.setMaster('master-1');
      for (let i = 1; i <= 3; i++) await controller.addSlave(`slave-${i}`);
      for (const [, s] of controller.smoothers) {
        expect(s.stepInterval).toBe(12);
        expect(s._maxPoints).toBe(40);
      }
    });

    it('5+ slave: stepInterval=16, maxPoints=30', async () => {
      controller.setMaster('master-1');
      for (let i = 1; i <= 5; i++) await controller.addSlave(`slave-${i}`);
      for (const [, s] of controller.smoothers) {
        expect(s.stepInterval).toBe(16);
        expect(s._maxPoints).toBe(30);
      }
    });

    it('обновляет уже созданные smoother при добавлении slave', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      const s1 = controller.smoothers.get('slave-1');
      expect(s1._maxPoints).toBe(60);

      await controller.addSlave('slave-2');
      await controller.addSlave('slave-3');
      expect(s1._maxPoints).toBe(40);
      expect(controller.smoothers.get('slave-2')._maxPoints).toBe(40);
      expect(controller.smoothers.get('slave-3')._maxPoints).toBe(40);
    });

    it('обновляет уже созданные smoother при удалении slave', async () => {
      controller.setMaster('master-1');
      for (let i = 1; i <= 5; i++) await controller.addSlave(`slave-${i}`);
      const s1 = controller.smoothers.get('slave-1');
      expect(s1._maxPoints).toBe(30);

      controller.removeSlave('slave-5');
      controller.removeSlave('slave-4');
      expect(s1._maxPoints).toBe(40);

      controller.removeSlave('slave-3');
      expect(s1._maxPoints).toBe(60);
    });
  });

  describe('throttling и события', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('click/flush использует координаты клика и не задерживается pending mousemove', async () => {
      controller.setMaster('master-1');
      controller.setWindowPosition('master-1', 0, 0, 1920, 1080);
      controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      controller.onMouseMoved({ x: 10, y: 10, clientX: 10, clientY: 10 });
      const spy = vi.spyOn(controller.smoothers.get('slave-1'), 'setTarget');

      await controller.onMousePressed({ x: 200, y: 300, clientX: 200, clientY: 300, button: 0, clickCount: 1 });

      // pending mousemove отменён, клик становится целью smoother
      expect(spy).toHaveBeenCalledWith(200, 300);
      expect(controller._throttleTimer).toBeNull();
      expect(controller._pendingMove).toBeNull();

      const moved = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mouseMoved');
      const pressed = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mousePressed');
      expect(moved.length).toBeGreaterThan(0);
      expect(moved[moved.length - 1][3]).toEqual(expect.objectContaining({ x: 200, y: 300 }));
      expect(pressed[pressed.length - 1][3]).toEqual(expect.objectContaining({ x: 200, y: 300 }));

      // поздний pending mousemove не выполняет dispatch после клика
      vi.advanceTimersByTime(40);
      const movedAfter = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mouseMoved');
      expect(movedAfter.length).toBe(moved.length);
    });

    it('scroll и keyboard проходят независимо от throttling мыши', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');
      mockCdp.dispatchMouseEventToSession.mockClear();
      mockCdp.dispatchKeyEventToSession.mockClear();

      controller.onMouseMoved({ x: 10, y: 10, clientX: 10, clientY: 10 });

      await controller.onKeyDown({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await controller.scrollTo({ scrollX: 0, scrollY: 40 });

      expect(mockCdp.dispatchKeyEventToSession).toHaveBeenCalledTimes(1);
      const wheel = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mouseWheel');
      expect(wheel).toHaveLength(0);
      expect(mockCdp.scrollToSession).toHaveBeenCalledWith('slave-1', 's-1', 0, 40);
      // pending mousemove ещё не обработан (интервал не истёк)
      expect(controller.smoothers.get('slave-1')._target).toBeNull();
    });

    it('removeSlave сохраняет pending для оставшихся slave', async () => {
      controller.setMaster('master-1');
      controller.setWindowPosition('master-1', 0, 0, 1920, 1080);
      controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
      controller.setWindowPosition('slave-2', 0, 0, 1920, 1080);
      await controller.addSlave('slave-1');
      await controller.addSlave('slave-2');
      const spy1 = vi.spyOn(controller.smoothers.get('slave-1'), 'setTarget');
      const spy2 = vi.spyOn(controller.smoothers.get('slave-2'), 'setTarget');

      controller.onMouseMoved({ x: 10, y: 20, clientX: 10, clientY: 20 });
      controller.removeSlave('slave-2');

      vi.advanceTimersByTime(25);
      expect(spy1).toHaveBeenCalledWith(10, 20);
      expect(spy2).not.toHaveBeenCalled();
      expect(controller._throttleTimer).toBeNull();
      expect(controller._pendingMove).toBeNull();
    });

    it('removeSlave при нуле slave полностью очищает pending и timer', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');

      controller.onMouseMoved({ x: 10, y: 10, clientX: 10, clientY: 10 });
      expect(controller._throttleTimer).not.toBeNull();

      controller.removeSlave('slave-1');
      expect(controller._throttleTimer).toBeNull();
      expect(controller._pendingMove).toBeNull();
    });

    it('циклы add/remove slave не оставляют лишних timer', async () => {
      controller.setMaster('master-1');
      for (let i = 0; i < 3; i++) await controller.addSlave(`slave-${i}`);
      controller.removeSlave('slave-0');
      controller.removeSlave('slave-1');
      controller.removeSlave('slave-2');

      expect(controller._throttleTimer).toBeNull();
      expect(controller._pendingMove).toBeNull();
      expect(controller.smoothers.size).toBe(0);
      vi.advanceTimersByTime(30);
      expect(mockCdp.dispatchMouseEvent).not.toHaveBeenCalled();
    });
  });

  describe('authoritative document scroll (без wheel-dispatch)', () => {
    it('scrollTo({scrollX, scrollY}) применяет document scroll через scrollToSession, mouseWheel не используется', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      await controller.scrollTo({ clientX: 300, clientY: 400, scrollX: 0, scrollY: 200 });

      expect(mockCdp.scrollToSession).toHaveBeenCalledWith('slave-1', 's-1', 0, 200);
      const wheelCalls = mockCdp.dispatchMouseEvent.mock.calls.filter(c => c[1] === 'mouseWheel');
      expect(wheelCalls).toHaveLength(0);
    });

    it('document scroll не зависит от clientX/clientY: вызов scrollToSession несёт числовые scrollX/scrollY', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      // clientX/clientY отсутствуют — document scroll всё равно применяется.
      await controller.scrollTo({ scrollX: 10, scrollY: 140 });

      const calls = mockCdp.scrollToSession.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expect(typeof call[2]).toBe('number');
        expect(typeof call[3]).toBe('number');
      }
      const last = calls[calls.length - 1];
      expect(last[2]).toBe(10);
      expect(last[3]).toBe(140);
      const wheelCalls = mockCdp.dispatchMouseEvent.mock.calls.filter(c => c[1] === 'mouseWheel');
      expect(wheelCalls).toHaveLength(0);
    });

    it('scrollTo без scrollX/scrollY (только delta) безопасно пропускается', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      await controller.scrollTo({ clientX: 0, clientY: 0, deltaY: 60 });

      expect(mockCdp.scrollToSession).not.toHaveBeenCalled();
      const wheelCalls = mockCdp.dispatchMouseEvent.mock.calls.filter(c => c[1] === 'mouseWheel');
      expect(wheelCalls).toHaveLength(0);
    });

    it('серия быстрых scroll-событий вверх/вниз: применяется последнее абсолютное состояние без backlog', async () => {
      controller.setMaster('master-1');
      controller.setWindowPosition('master-1', 0, 0, 1920, 1080);
      controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      // Фактический scroll slave после применения (с учётом clamp).
      mockCdp.getPageScrollForSession.mockResolvedValue({ scrollX: 0, scrollY: 160 });

      // Быстрая серия вверх/вниз: события не дожидаются друг друга.
      const p1 = controller.scrollTo({ scrollX: 0, scrollY: 120 });
      const p2 = controller.scrollTo({ scrollX: 0, scrollY: 90 });
      const p3 = controller.scrollTo({ scrollX: 0, scrollY: 160 });
      await Promise.all([p1, p2, p3]);

      // Последнее применённое состояние — абсолютное (0,160), без дельт.
      await vi.waitFor(() => {
        const calls = mockCdp.scrollToSession.mock.calls;
        expect(calls[calls.length - 1]).toEqual(['slave-1', 's-1', 0, 160]);
      });

      // Ждём финальный sync фактического scroll slave.
      await vi.waitFor(() => expect(controller.slaves.get('slave-1').scroll.scrollY).toBe(160));

      // Mouse hover использует viewport client coordinates независимо от slave scroll.
      const coords = controller._viewportCoords({ clientX: 150, clientY: 200, x: 300, y: 400 });
      expect(coords).toEqual({ x: 150, y: 200 });

      // После прекращения scroll новых вызовов не появляется (нет backlog).
      const countAfter = mockCdp.scrollToSession.mock.calls.length;
      await new Promise(r => setTimeout(r, 60));
      const countLater = mockCdp.scrollToSession.mock.calls.length;
      expect(countLater).toBe(countAfter);
      expect(controller._scrollRunners.get('slave-1').pending).toBeNull();
    });

    it('устаревший результат sync не перезаписывает новое состояние scroll', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      // Первый sync (старой серии) будет задержан и вернёт устаревший scroll.
      let resolveOldScroll;
      mockCdp.getPageScrollForSession
        .mockImplementationOnce(() => new Promise((resolve) => { resolveOldScroll = resolve; }))
        .mockResolvedValue({ scrollX: 0, scrollY: 400 });

      const p1 = controller.scrollTo({ scrollX: 0, scrollY: 400 });
      await p1;

      // Sync серии 1 начал чтение фактического scroll и завис.
      await vi.waitFor(() => expect(resolveOldScroll).toBeDefined());

      // Серия 2 стартует до завершения старого sync: generation увеличивается.
      const p2 = controller.scrollTo({ scrollX: 0, scrollY: 400 });
      await p2;
      await vi.waitFor(() => expect(controller.slaves.get('slave-1').scroll.scrollY).toBe(400));

      // Старый sync завершается позже с устаревшими данными — он не должен откатить scroll.
      resolveOldScroll({ scrollX: 0, scrollY: 120 });
      await p1;
      await new Promise(r => setTimeout(r, 60));
      expect(controller.slaves.get('slave-1').scroll.scrollY).toBe(400);
    });

    it('чтение scroll, начатое до нового scroll-события, не откатывает состояние внутри той же серии', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      let resolveFirstRead;
      mockCdp.getPageScrollForSession
        .mockImplementationOnce(() => new Promise((resolve) => { resolveFirstRead = resolve; }))
        .mockResolvedValue({ scrollX: 0, scrollY: 200 });

      const p1 = controller.scrollTo({ scrollX: 0, scrollY: 200 });
      await p1;
      await vi.waitFor(() => expect(resolveFirstRead).toBeDefined());

      // Новое scroll-событие приходит до завершения первого чтения.
      const p2 = controller.scrollTo({ scrollX: 0, scrollY: 200 });
      await p2;
      await vi.waitFor(() => expect(controller.slaves.get('slave-1').scroll.scrollY).toBe(200));

      // Первое чтение завершается позже с устаревшими данными — не откатывает состояние.
      resolveFirstRead({ scrollX: 0, scrollY: 60 });
      await p1;
      await new Promise(r => setTimeout(r, 60));
      expect(controller.slaves.get('slave-1').scroll.scrollY).toBe(200);
    });

    it('клик и mousemove используют фактический slave scroll после authoritative scroll', async () => {
      controller.setMaster('master-1');
      controller.setWindowPosition('master-1', 0, 0, 1920, 1080);
      controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      mockCdp.getPageScrollForSession.mockResolvedValue({ scrollX: 0, scrollY: 120 });
      await controller.scrollTo({ scrollX: 0, scrollY: 100 });
      await new Promise(r => setTimeout(r, 40));
      expect(controller.slaves.get('slave-1').scroll).toEqual({ scrollX: 0, scrollY: 120 });

      // mousemove: client (100, 280) используется как есть, slave scroll (120) не влияет
      await controller.onMouseMoved({ x: 400, y: 520, clientX: 100, clientY: 280, scrollX: 0, scrollY: 100 });
      await new Promise(r => setTimeout(r, 25));
      expect(controller.smoothers.get('slave-1')._target).toEqual({ x: 100, y: 280 });

      // click: client (100, 280); с сессией slave dispatch идёт через *ToSession
      await controller.onMousePressed({ x: 400, y: 520, clientX: 100, clientY: 280, button: 0, clickCount: 1, scrollX: 0, scrollY: 100 });
      expect(mockCdp.dispatchMouseEventToSession).toHaveBeenCalledWith(
        'slave-1',
        's-1',
        'mousePressed',
        expect.objectContaining({ x: 100, y: 280 })
      );
    });

    it('регрессия порядка: первый scroll вниз сразу применяет новое абсолютное значение', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      await controller.scrollTo({ scrollX: 0, scrollY: 100 });

      // Первый down уже несёт НОВОЕ значение (не отстаёт на один шаг).
      const calls = mockCdp.scrollToSession.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      expect(calls[0]).toEqual(['slave-1', 's-1', 0, 100]);
    });

    it('регрессия порядка: второй scroll вниз не является первым моментом движения slave', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      const p1 = controller.scrollTo({ scrollX: 0, scrollY: 100 });
      const p2 = controller.scrollTo({ scrollX: 0, scrollY: 200 });
      await Promise.all([p1, p2]);

      await vi.waitFor(() => {
        const calls = mockCdp.scrollToSession.mock.calls;
        // 100 уже было применено первым событием, финал — последнее состояние 200.
        expect(calls.some(c => c[3] === 100)).toBe(true);
        expect(calls[calls.length - 1]).toEqual(['slave-1', 's-1', 0, 200]);
      });
    });

    it('регрессия порядка: первый scroll вверх после down сразу двигает slave вверх', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      const p1 = controller.scrollTo({ scrollX: 0, scrollY: 200 });
      const p2 = controller.scrollTo({ scrollX: 0, scrollY: 100 });
      await Promise.all([p1, p2]);

      await vi.waitFor(() => {
        const calls = mockCdp.scrollToSession.mock.calls;
        expect(calls.some(c => c[3] === 200)).toBe(true);
        // Первое up уже ставит slave на 100 — второй up не нужен для исправления.
        expect(calls[calls.length - 1]).toEqual(['slave-1', 's-1', 0, 100]);
      });
    });

    it('регрессия порядка: второй scroll вверх не требуется для исправления позиции', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');
      mockCdp.getPageScrollForSession.mockResolvedValue({ scrollX: 0, scrollY: 100 });

      // down → up. После up slave уже на 100 (фактический read тоже 100).
      const p1 = controller.scrollTo({ scrollX: 0, scrollY: 200 });
      const p2 = controller.scrollTo({ scrollX: 0, scrollY: 100 });
      await Promise.all([p1, p2]);

      await vi.waitFor(() => {
        expect(controller.slaves.get('slave-1').scroll.scrollY).toBe(100);
      });

      // Позиция уже корректна: дополнительных scrollToSession-вызовов не требуется.
      const countAfter = mockCdp.scrollToSession.mock.calls.length;
      await new Promise(r => setTimeout(r, 60));
      expect(mockCdp.scrollToSession.mock.calls.length).toBe(countAfter);
    });

    it('регрессия порядка: быстрые down/up/down оставляют slave на последнем абсолютном состоянии', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');
      mockCdp.getPageScrollForSession.mockResolvedValue({ scrollX: 0, scrollY: 150 });

      const p1 = controller.scrollTo({ scrollX: 0, scrollY: 100 });
      const p2 = controller.scrollTo({ scrollX: 0, scrollY: 50 });
      const p3 = controller.scrollTo({ scrollX: 0, scrollY: 150 });
      await Promise.all([p1, p2, p3]);

      await vi.waitFor(() => {
        const calls = mockCdp.scrollToSession.mock.calls;
        expect(calls[calls.length - 1]).toEqual(['slave-1', 's-1', 0, 150]);
      });
      await vi.waitFor(() => expect(controller.slaves.get('slave-1').scroll.scrollY).toBe(150));
    });

    it('после применения scroll фактическое чтение идёт через getPageScrollForSession(profileId, sessionId), а не getPageScroll', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');
      mockCdp.getPageScroll.mockClear();
      mockCdp.getPageScrollForSession.mockResolvedValue({ scrollX: 0, scrollY: 130 });

      await controller.scrollTo({ scrollX: 0, scrollY: 100 });
      await vi.waitFor(() => expect(controller.slaves.get('slave-1').scroll.scrollY).toBe(130));

      expect(mockCdp.getPageScrollForSession).toHaveBeenCalledWith('slave-1', 's-1');
      expect(mockCdp.getPageScroll).not.toHaveBeenCalled();
    });
  });

  describe('координаты после scroll: viewport client coordinates', () => {
    it('одинаковый scroll master и slave не влияет на mouse-координаты', async () => {
      controller.setMaster('master-1');
      controller.setWindowPosition('master-1', 0, 0, 1920, 1080);
      controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');
      const slaveData = controller.slaves.get('slave-1');
      slaveData.scroll = { scrollX: 0, scrollY: 300 };

      // master и slave одинаково прокручены на 300. mouse использует client (100, 500).
      await controller.onMousePressed({ x: 800, y: 800, clientX: 100, clientY: 500, button: 0, clickCount: 1, scrollX: 0, scrollY: 300 });

      expect(mockCdp.dispatchMouseEventToSession).toHaveBeenCalledWith(
        'slave-1',
        's-1',
        'mousePressed',
        expect.objectContaining({ x: 100, y: 500 })
      );
    });

    it('mousemove и click при разных scroll master/slave после authoritative scroll используют client', async () => {
      controller.setMaster('master-1');
      controller.setWindowPosition('master-1', 0, 0, 1920, 1080);
      controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');

      mockCdp.getPageScrollForSession.mockResolvedValue({ scrollX: 0, scrollY: 120 });
      await controller.scrollTo({ scrollX: 0, scrollY: 100 });
      await new Promise(r => setTimeout(r, 40));
      expect(controller.slaves.get('slave-1').scroll).toEqual({ scrollX: 0, scrollY: 120 });

      // mousemove: client (100, 280); slave scroll (120) не вычитается.
      await controller.onMouseMoved({ x: 400, y: 520, clientX: 100, clientY: 280, scrollX: 0, scrollY: 100 });
      await new Promise(r => setTimeout(r, 25));
      expect(controller.smoothers.get('slave-1')._target).toEqual({ x: 100, y: 280 });

      // click: client (100, 280); с сессией slave dispatch идёт через *ToSession
      await controller.onMousePressed({ x: 400, y: 520, clientX: 100, clientY: 280, button: 0, clickCount: 1, scrollX: 0, scrollY: 100 });
      expect(mockCdp.dispatchMouseEventToSession).toHaveBeenCalledWith(
        'slave-1',
        's-1',
        'mousePressed',
        expect.objectContaining({ x: 100, y: 280 })
      );
    });
  });

  describe('_debugStats', () => {
    it('собирает счётчики mousemove и сбрасывает при stop', async () => {
      controller.setMaster('master-1');
      controller.setWindowPosition('master-1', 0, 0, 1920, 1080);
      controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
      await controller.addSlave('slave-1');

      controller.onMouseMoved({ x: 10, y: 10, clientX: 10, clientY: 10 });
      controller.onMouseMoved({ x: 20, y: 20, clientX: 20, clientY: 20 });
      await new Promise(r => setTimeout(r, 25));
      controller.onMouseMoved({ x: 30, y: 30, clientX: 30, clientY: 30 });
      await new Promise(r => setTimeout(r, 25));

      expect(controller._debugStats.mousemoveReceived).toBe(3);
      expect(controller._debugStats.mousemoveCoalesced).toBe(1);
      expect(controller._debugStats.mousemoveProcessed).toBe(2);

      controller.stop();
      expect(controller._debugStats.mousemoveReceived).toBe(0);
      expect(controller._debugStats.mousemoveProcessed).toBe(0);
    });

    it('учитывает dispatchCount и stalePointsSkipped через smoother', async () => {
      controller.setMaster('master-1');
      controller.setWindowPosition('master-1', 0, 0, 1920, 1080);
      controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
      await controller.addSlave('slave-1');

      await controller.onMouseMoved({ x: 100, y: 100, clientX: 100, clientY: 100 });
      await vi.waitFor(() => expect(controller._debugStats.dispatchCount).toBeGreaterThan(0), { timeout: 1000 });

      expect(controller._debugStats.stalePointsSkipped).toBeGreaterThanOrEqual(0);
    });

    it('removeSlave не сбрасывает общую статистику controller', async () => {
      controller.setMaster('master-1');
      controller.setWindowPosition('master-1', 0, 0, 1920, 1080);
      controller.setWindowPosition('slave-1', 0, 0, 1920, 1080);
      controller.setWindowPosition('slave-2', 0, 0, 1920, 1080);
      await controller.addSlave('slave-1');
      await controller.addSlave('slave-2');

      controller.onMouseMoved({ x: 10, y: 10, clientX: 10, clientY: 10 });
      await new Promise(r => setTimeout(r, 25));
      const before = controller._debugStats.mousemoveProcessed;

      controller.removeSlave('slave-1');
      expect(controller._debugStats.mousemoveProcessed).toBe(before);
    });

    it('scrollTo и sync обновляют scroll-счётчики', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');
      mockCdp.getPageScrollForSession.mockResolvedValue({ scrollX: 0, scrollY: 90 });

      await controller.scrollTo({ scrollX: 0, scrollY: 60 });
      await new Promise(r => setTimeout(r, 40));

      expect(controller._debugStats.scrollEventsReceived).toBeGreaterThanOrEqual(1);
      expect(controller._debugStats.scrollSyncApplied).toBeGreaterThanOrEqual(1);
    });
  });

  describe('window position tracking', () => {
    it('сохраняет позиции окон', () => {
      controller.setWindowPosition('win-1', 100, 200, 1920, 1080);
      const pos = controller.windowPositions.get('win-1');
      expect(pos).toEqual({ x: 100, y: 200, width: 1920, height: 1080 });
    });

    it('сбрасывает при stop', () => {
      controller.setMaster('m1');
      controller.setWindowPosition('m1', 0, 0, 100, 100);
      controller.stop();
      expect(controller.windowPositions.size).toBe(0);
    });
  });

  describe('onNavigate updates activeMasterTab', () => {
    it('onNavigate вызывает setActiveMasterTab', () => {
      controller.setMaster('master-1');
      controller.setActiveMasterTab('tab-1');

      controller.setActiveMasterTab('tab-2');
      expect(controller.activeMasterTab).toBe('tab-2');
    });

    it('onNavigate с тем же targetId не вызывает _syncActiveTabToSlaves повторно', () => {
      controller.cdp = { activateAndFocusTarget: vi.fn().mockResolvedValue(undefined), getPageTargets: vi.fn().mockResolvedValue([]) };
      controller.setMaster('master-1');
      controller.mapTab('tab-1', 'slave-1', 'slave-tab-1');

      controller.setActiveMasterTab('tab-1');
      expect(controller.cdp.activateAndFocusTarget).toHaveBeenCalledTimes(1);

      controller.setActiveMasterTab('tab-1');
      expect(controller.cdp.activateAndFocusTarget).toHaveBeenCalledTimes(1);
    });
  });

  describe('tab mapping', () => {
    it('mapTab stores master→slave mapping', () => {
      controller.mapTab('master-tab-1', 'slave-A', 'slave-tab-1');
      expect(controller.getSlaveTabForMaster('master-tab-1', 'slave-A')).toBe('slave-tab-1');
    });

    it('mapTab supports multiple slaves per master tab', () => {
      controller.mapTab('master-tab-1', 'slave-A', 'slave-tab-A');
      controller.mapTab('master-tab-1', 'slave-B', 'slave-tab-B');
      expect(controller.getSlaveTabForMaster('master-tab-1', 'slave-A')).toBe('slave-tab-A');
      expect(controller.getSlaveTabForMaster('master-tab-1', 'slave-B')).toBe('slave-tab-B');
    });

    it('getSlaveTabForMaster returns null for unknown', () => {
      expect(controller.getSlaveTabForMaster('unknown')).toBeNull();
    });

    it('getSlaveTabForMaster without slaveId returns first', () => {
      controller.mapTab('master-tab-1', 'slave-A', 'slave-tab-A');
      controller.mapTab('master-tab-1', 'slave-B', 'slave-tab-B');
      const first = controller.getSlaveTabForMaster('master-tab-1');
      expect(['slave-tab-A', 'slave-tab-B']).toContain(first);
    });

    it('removeMasterTab removes all mappings for master tab and registry entry', () => {
      controller.mapTab('master-tab-1', 'slave-A', 'slave-tab-A');
      controller.mapTab('master-tab-1', 'slave-B', 'slave-tab-B');
      controller.removeMasterTab('master-tab-1');
      expect(controller.getSlaveTabForMaster('master-tab-1')).toBeNull();
      expect(controller.tabIndex).not.toContain('master-tab-1');
    });

    it('unmapSlaveTab удаляет только одну slave-связь и не трогает tabIndex', () => {
      controller.mapTab('master-tab-1', 'slave-A', 'slave-tab-A');
      controller.mapTab('master-tab-1', 'slave-B', 'slave-tab-B');
      controller.unmapSlaveTab('master-tab-1', 'slave-A');
      expect(controller.getSlaveTabForMaster('master-tab-1', 'slave-A')).toBeNull();
      expect(controller.getSlaveTabForMaster('master-tab-1', 'slave-B')).toBe('slave-tab-B');
      expect(controller.tabIndex).toEqual(['master-tab-1']);
      // последняя slave-связь удалена — master остаётся в реестре
      controller.unmapSlaveTab('master-tab-1', 'slave-B');
      expect(controller.getSlaveTabForMaster('master-tab-1')).toBeNull();
      expect(controller.tabIndex).toEqual(['master-tab-1']);
    });

    it('stop clears tabMapping', () => {
      controller.mapTab('master-tab-1', 'slave-A', 'slave-tab-A');
      controller.mapTab('master-tab-2', 'slave-B', 'slave-tab-B');
      controller.stop();
      expect(controller.tabMapping.size).toBe(0);
      expect(controller.activeMasterTab).toBeNull();
    });

    it('setActiveMasterTab updates activeMasterTab and calls _syncActiveTabToSlaves', async () => {
      controller.cdp = { activateAndFocusTarget: vi.fn().mockResolvedValue(undefined), getPageTargets: vi.fn().mockResolvedValue([]) };
      controller.setMaster('master-1');
      controller.mapTab('tab-1', 'slave-1', 'slave-tab-1');
      controller.mapTab('tab-1', 'slave-2', 'slave-tab-2');

      controller.setActiveMasterTab('tab-1');
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(controller.activeMasterTab).toBe('tab-1');
      expect(controller.cdp.activateAndFocusTarget).toHaveBeenCalledWith('slave-1', 'slave-tab-1');
      expect(controller.cdp.activateAndFocusTarget).toHaveBeenCalledWith('slave-2', 'slave-tab-2');
    });

    it('setActiveMasterTab does nothing when called with same tab', () => {
      controller.cdp = { activateAndFocusTarget: vi.fn().mockResolvedValue(undefined), getPageTargets: vi.fn().mockResolvedValue([]) };
      controller.activeMasterTab = 'tab-1';

      controller.setActiveMasterTab('tab-1');

      expect(controller.cdp.activateAndFocusTarget).not.toHaveBeenCalled();
    });

    it('_syncActiveTabToSlaves не маппит по URL/index при отсутствии mapping', async () => {
      controller.cdp = {
        activateAndFocusTarget: vi.fn().mockResolvedValue(undefined),
        getPageTargets: vi.fn((profileId) => {
          if (profileId === 'master-1') {
            return Promise.resolve([{ targetId: 'mt1', url: 'http://example.com/page1', type: 'page' }]);
          }
          return Promise.resolve([
            { targetId: 'st1', url: 'http://other.com', type: 'page' },
            { targetId: 'st2', url: 'http://example.com/page1', type: 'page' },
          ]);
        }),
      };
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');

      // Identity mapping создаёт только pair-sync в api-слое; контроллер без
      // готового mapping не должен искать таб по URL/индексу.
      await controller._syncActiveTabToSlaves('mt1');

      expect(controller.cdp.activateAndFocusTarget).not.toHaveBeenCalled();
      expect(controller.getSlaveTabForMaster('mt1', 'slave-1')).toBeNull();
    });

    it('_syncActiveTabToSlaves использует только готовый mapping', async () => {
      controller.cdp = {
        activateAndFocusTarget: vi.fn().mockResolvedValue(undefined),
        getPageTargets: vi.fn((profileId) => {
          if (profileId === 'master-1') {
            return Promise.resolve([
              { targetId: 'mt1', url: 'about:blank', type: 'page' },
              { targetId: 'mt2', url: 'http://example.com/page2', type: 'page' },
            ]);
          }
          return Promise.resolve([
            { targetId: 'st1', url: 'about:blank', type: 'page' },
            { targetId: 'st2', url: 'http://example.com/page2', type: 'page' },
          ]);
        }),
      };
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      controller.mapTab('mt1', 'slave-1', 'st1');
      controller.mapTab('mt2', 'slave-1', 'st2');

      await controller._syncActiveTabToSlaves('mt2');
      expect(controller.cdp.activateAndFocusTarget).toHaveBeenCalledWith('slave-1', 'st2');
    });

    it('_syncActiveTabToSlaves не падает если master target не найден', async () => {
      controller.cdp = {
        activateAndFocusTarget: vi.fn().mockResolvedValue(undefined),
        getPageTargets: vi.fn().mockResolvedValue([]),
      };
      controller.setMaster('master-1');

      await expect(controller._syncActiveTabToSlaves('nonexistent')).resolves.toBeUndefined();
      expect(controller.cdp.activateAndFocusTarget).not.toHaveBeenCalled();
    });
  });

  describe('tabIndex (ordered matrix)', () => {
    it('mapTab adds entry to tabIndex in order', () => {
      controller.mapTab('master-tab-1', 'slave-A', 'slave-tab-A');
      controller.mapTab('master-tab-2', 'slave-A', 'slave-tab-B');
      controller.mapTab('master-tab-3', 'slave-A', 'slave-tab-C');

      expect(controller.tabIndex).toEqual(['master-tab-1', 'master-tab-2', 'master-tab-3']);
    });

    it('mapTab reuses existing tabIndex entry for same master tab', () => {
      controller.mapTab('master-tab-1', 'slave-A', 'slave-tab-A');
      controller.mapTab('master-tab-1', 'slave-B', 'slave-tab-B');

      expect(controller.tabIndex).toEqual(['master-tab-1']);
    });

    it('registerMasterTab is idempotent', () => {
      controller.registerMasterTab('tab-x');
      controller.registerMasterTab('tab-x');
      controller.registerMasterTab('tab-x');
      expect(controller.tabIndex).toEqual(['tab-x']);
    });

    it('unmapSlaveTab не удаляет master из tabIndex (registry)', () => {
      controller.mapTab('master-tab-1', 'slave-A', 'slave-tab-A');
      controller.mapTab('master-tab-2', 'slave-A', 'slave-tab-B');
      controller.unmapSlaveTab('master-tab-1', 'slave-A');

      expect(controller.tabIndex).toEqual(['master-tab-1', 'master-tab-2']);
    });

    it('removeMasterTab удаляет из tabIndex', () => {
      controller.mapTab('master-tab-1', 'slave-A', 'slave-tab-A');
      controller.mapTab('master-tab-2', 'slave-A', 'slave-tab-B');
      controller.removeMasterTab('master-tab-1');

      expect(controller.tabIndex).toEqual(['master-tab-2']);
    });

    it('известный master без mapping остаётся в реестре', () => {
      controller.mapTab('master-tab-1', 'slave-A', 'slave-tab-A');
      controller.unmapSlaveTab('master-tab-1', 'slave-A');

      expect(controller.tabMapping.has('master-tab-1')).toBe(false);
      expect(controller.tabIndex).toEqual(['master-tab-1']);
    });

    it('stop clears tabIndex', () => {
      controller.mapTab('master-tab-1', 'slave-A', 'slave-tab-A');
      controller.mapTab('master-tab-2', 'slave-A', 'slave-tab-B');
      controller.stop();

      expect(controller.tabIndex).toEqual([]);
    });

    it('getTabIndex returns correct index', () => {
      controller.mapTab('tab-A', 's1', 'st1');
      controller.mapTab('tab-B', 's1', 'st2');
      controller.mapTab('tab-C', 's1', 'st3');

      expect(controller.getTabIndex('tab-A')).toBe(0);
      expect(controller.getTabIndex('tab-B')).toBe(1);
      expect(controller.getTabIndex('tab-C')).toBe(2);
      expect(controller.getTabIndex('unknown')).toBe(-1);
    });

    it('getActiveTabIndex returns index of active tab', () => {
      controller.mapTab('tab-A', 's1', 'st1');
      controller.mapTab('tab-B', 's1', 'st2');

      controller.setActiveMasterTab('tab-A');
      expect(controller.getActiveTabIndex()).toBe(0);

      controller.setActiveMasterTab('tab-B');
      expect(controller.getActiveTabIndex()).toBe(1);
    });

    it('getActiveTabIndex returns -1 when no active tab', () => {
      expect(controller.getActiveTabIndex()).toBe(-1);
    });
  });

  describe('master lifecycle и slave destruction разделены', () => {
    it('removeMasterTab не выбирает новый активный tab', () => {
      controller.cdp = { activateAndFocusTarget: vi.fn().mockResolvedValue(undefined), getPageTargets: vi.fn().mockResolvedValue([]) };
      controller.setMaster('master-1');
      controller.mapTab('tab-1', 'slave-1', 'st1');
      controller.mapTab('tab-2', 'slave-1', 'st2');
      controller.setActiveMasterTab('tab-2');

      controller.removeMasterTab('tab-2');

      expect(controller.activeMasterTab).toBe('tab-2');
      expect(controller.tabIndex).toEqual(['tab-1']);
      expect(controller.tabMapping.has('tab-2')).toBe(false);
    });

    it('removeMasterTab чистит newMasterTabs', () => {
      controller.setMaster('master-1');
      controller.markNewMasterTab('tab-x');
      controller.removeMasterTab('tab-x');
      expect(controller.newMasterTabs.has('tab-x')).toBe(false);
    });

    it('_unmapBySlaveTargetId не меняет activeMasterTab и registry', () => {
      controller.cdp = { activateAndFocusTarget: vi.fn().mockResolvedValue(undefined), getPageTargets: vi.fn().mockResolvedValue([]) };
      controller.setMaster('master-1');
      controller.mapTab('tab-1', 'slave-1', 'st1');
      controller.mapTab('tab-2', 'slave-1', 'st2');
      controller.setActiveMasterTab('tab-2');

      controller._unmapBySlaveTargetId('st2');
      expect(controller.activeMasterTab).toBe('tab-2');
      expect(controller.tabIndex).toEqual(['tab-1', 'tab-2']);
      expect(controller.getSlaveTabForMaster('tab-2', 'slave-1')).toBeNull();
    });

    it('ручное закрытие одного slave-target не трогает остальные mappings', () => {
      controller.setMaster('master-1');
      controller.mapTab('tab-1', 'slave-1', 'st1');
      controller.mapTab('tab-1', 'slave-2', 'st2');

      controller._unmapBySlaveTargetId('st1');

      expect(controller.getSlaveTabForMaster('tab-1', 'slave-1')).toBeNull();
      expect(controller.getSlaveTabForMaster('tab-1', 'slave-2')).toBe('st2');
      expect(controller.tabIndex).toEqual(['tab-1']);
    });
  });

  describe('_enforceSlaveFocusOnActiveTab', () => {
    it('вызывает activateAndFocusTarget для правильного slave таба', async () => {
      const bc = { targetSessions: new Map() };
      bc.targetSessions.set('active-slave-tab', { sessionId: 's1' });
      mockCdp.browserConnections.set('slave-1', bc);
      controller.setMaster('master-1');
      controller.mapTab('active-tab', 'slave-1', 'active-slave-tab');
      controller.setActiveMasterTab('active-tab');
      mockCdp.activateAndFocusTarget.mockClear();

      await controller._enforceSlaveFocusOnActiveTab('slave-1');

      expect(mockCdp.activateAndFocusTarget).toHaveBeenCalledWith('slave-1', 'active-slave-tab');
    });

    it('не вызывает activateAndFocusTarget если нет activeMasterTab', async () => {
      controller.setMaster('master-1');
      controller.mapTab('some-tab', 'slave-1', 'some-slave-tab');

      await controller._enforceSlaveFocusOnActiveTab('slave-1');

      expect(mockCdp.activateAndFocusTarget).not.toHaveBeenCalled();
    });

    it('не вызывает activateAndFocusTarget если нет маппинга для activeMasterTab', async () => {
      controller.setMaster('master-1');
      controller.setActiveMasterTab('unknown-tab');

      await controller._enforceSlaveFocusOnActiveTab('slave-1');

      expect(mockCdp.activateAndFocusTarget).not.toHaveBeenCalled();
    });

    it('не падает если нет cdp', async () => {
      controller.cdp = null;
      controller.setMaster('master-1');
      controller.mapTab('active-tab', 'slave-1', 'active-slave-tab');
      controller.setActiveMasterTab('active-tab');

      await expect(controller._enforceSlaveFocusOnActiveTab('slave-1')).resolves.toBeUndefined();
    });

    it('не вызывает activateAndFocusTarget если targetId нет в targetSessions слейва', async () => {
      const bc = { targetSessions: new Map() };
      bc.targetSessions.set('other-tab', { sessionId: 's1' });
      mockCdp.browserConnections.set('slave-1', bc);
      controller.setMaster('master-1');
      controller.mapTab('active-tab', 'slave-1', 'active-slave-tab');
      controller.setActiveMasterTab('active-tab');
      // setActiveMasterTab → _syncActiveTabToSlaves вызывает activateAndFocusTarget — сбрасываем spy,
      // чтобы проверить именно поведение _enforceSlaveFocusOnActiveTab
      mockCdp.activateAndFocusTarget.mockClear();

      await controller._enforceSlaveFocusOnActiveTab('slave-1');

      expect(mockCdp.activateAndFocusTarget).not.toHaveBeenCalled();
    });

    it('логирует ошибку если activateAndFocusTarget падает', async () => {
      const bc = { targetSessions: new Map() };
      bc.targetSessions.set('active-slave-tab', { sessionId: 's1' });
      mockCdp.browserConnections.set('slave-1', bc);
      mockCdp.activateAndFocusTarget = vi.fn().mockRejectedValue(new Error('CDP down'));
      controller.setMaster('master-1');
      controller.mapTab('active-tab', 'slave-1', 'active-slave-tab');
      controller.setActiveMasterTab('active-tab');

      await expect(controller._enforceSlaveFocusOnActiveTab('slave-1')).resolves.toBeUndefined();
      expect(mockCdp.activateAndFocusTarget).toHaveBeenCalledWith('slave-1', 'active-slave-tab');
    });
  });

  describe('keyboard: printable текст и управляющие клавиши', () => {
    async function setupSingleSlave() {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');
    }

    it('printable keyDown не dispatch-ится: символ идёт единственным текстовым каналом (insertText)', async () => {
      await setupSingleSlave();

      await controller.onKeyDown({
        key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65,
        text: 'a', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, altGr: false,
      });
      await controller.onCharInput({ text: 'a' });

      expect(mockCdp.dispatchKeyEventToSession).not.toHaveBeenCalled();
      expect(mockCdp.insertTextToSession).toHaveBeenCalledTimes(1);
      expect(mockCdp.insertTextToSession).toHaveBeenCalledWith('slave-1', 's-1', 'a');
    });

    it('printable keyDown с Shift не dispatch-ится, а символ вставляется один раз', async () => {
      await setupSingleSlave();

      await controller.onKeyDown({
        key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65,
        text: 'A', ctrlKey: false, shiftKey: true, altKey: false, metaKey: false, altGr: false,
      });
      await controller.onCharInput({ text: 'A' });

      expect(mockCdp.dispatchKeyEventToSession).not.toHaveBeenCalled();
      expect(mockCdp.insertTextToSession).toHaveBeenCalledTimes(1);
      expect(mockCdp.insertTextToSession).toHaveBeenCalledWith('slave-1', 's-1', 'A');
    });

    it('AltGr-символ остаётся текстовым вводом: keyDown не dispatch-ится, insertText один', async () => {
      await setupSingleSlave();

      await controller.onKeyDown({
        key: '2', code: 'Digit2', windowsVirtualKeyCode: 50,
        text: '@', ctrlKey: true, shiftKey: false, altKey: true, metaKey: false, altGr: true,
      });
      await controller.onCharInput({ text: '@' });

      expect(mockCdp.dispatchKeyEventToSession).not.toHaveBeenCalled();
      expect(mockCdp.insertTextToSession).toHaveBeenCalledTimes(1);
      expect(mockCdp.insertTextToSession).toHaveBeenCalledWith('slave-1', 's-1', '@');
    });

    it('Ctrl-сочетание с текстом (Ctrl+1) продолжает dispatch-иться, текст не вставляется повторно', async () => {
      await setupSingleSlave();

      await controller.onKeyDown({
        key: '1', code: 'Digit1', windowsVirtualKeyCode: 49,
        text: '1', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, altGr: false,
      });

      expect(mockCdp.dispatchKeyEventToSession).toHaveBeenCalledTimes(1);
      expect(mockCdp.dispatchKeyEventToSession).toHaveBeenCalledWith('slave-1', 's-1', 'keyDown', expect.objectContaining({ key: '1', modifiers: 2 }));
      expect(mockCdp.insertTextToSession).not.toHaveBeenCalled();
    });

    it('Meta-сочетание с текстом dispatch-ится (не printable)', async () => {
      await setupSingleSlave();

      await controller.onKeyDown({
        key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65,
        text: 'a', ctrlKey: false, shiftKey: false, altKey: false, metaKey: true, altGr: false,
      });

      expect(mockCdp.dispatchKeyEventToSession).toHaveBeenCalledTimes(1);
    });

    it('обычный Alt-текст (не AltGr) dispatch-ится (не printable)', async () => {
      await setupSingleSlave();

      await controller.onKeyDown({
        key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65,
        text: 'a', ctrlKey: false, shiftKey: false, altKey: true, metaKey: false, altGr: false,
      });

      expect(mockCdp.dispatchKeyEventToSession).toHaveBeenCalledTimes(1);
    });

    it('Enter без text продолжает dispatch-иться как управляющая клавиша', async () => {
      await setupSingleSlave();

      await controller.onKeyDown({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '' });

      expect(mockCdp.dispatchKeyEventToSession).toHaveBeenCalledTimes(1);
    });

    it('keyUp для printable-клавиши продолжает dispatch-иться (состояние клавиш синхронизируется)', async () => {
      await setupSingleSlave();

      await controller.onKeyDown({
        key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65,
        text: 'a', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, altGr: false,
      });
      await controller.onKeyUp({
        key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65,
        text: '', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, altGr: false,
      });

      const downCalls = mockCdp.dispatchKeyEventToSession.mock.calls.filter(c => c[2] === 'keyDown');
      const upCalls = mockCdp.dispatchKeyEventToSession.mock.calls.filter(c => c[2] === 'keyUp');
      expect(downCalls).toHaveLength(0);
      expect(upCalls).toHaveLength(1);
      expect(upCalls[0][0]).toBe('slave-1');
    });

    it('printable keyDown с пустым/отсутствующим text остаётся управляющей клавишей', async () => {
      await setupSingleSlave();

      await controller.onKeyDown({ key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });

      expect(mockCdp.dispatchKeyEventToSession).toHaveBeenCalledTimes(1);
    });

    it('Backspace (управляющий text \\b) не считает printable: dispatch c пустым text, insertText не вызывается', async () => {
      await setupSingleSlave();

      await controller.onKeyDown({
        key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8,
        text: '\b', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, altGr: false,
      });

      expect(mockCdp.dispatchKeyEventToSession).toHaveBeenCalledTimes(1);
      expect(mockCdp.dispatchKeyEventToSession).toHaveBeenCalledWith('slave-1', 's-1', 'keyDown', expect.objectContaining({
        key: 'Backspace', text: '',
      }));
      expect(mockCdp.insertTextToSession).not.toHaveBeenCalled();
    });

    it('Tab/Enter с управляющим text dispatch-ится, text очищен (CDP не вставит \\t/\\r)', async () => {
      await setupSingleSlave();

      await controller.onKeyDown({ key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, text: '\t' });
      await controller.onKeyDown({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });

      const downCalls = mockCdp.dispatchKeyEventToSession.mock.calls.filter(c => c[2] === 'keyDown');
      expect(downCalls).toHaveLength(2);
      for (const [, , , params] of downCalls) {
        expect(params.text).toBe('');
      }
      expect(mockCdp.insertTextToSession).not.toHaveBeenCalled();
    });
  });

  describe('keyboard modifiers (CDP bitmask) и sanitised payload', () => {
    async function setupSingleSlave() {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedMappedSlave('slave-1', 's-1', 'slave-1-target');
    }

    it('Alt/Ctrl/Meta/Shift формируют 1/2/4/8 и комбинации', async () => {
      await setupSingleSlave();
      await controller.onKeyDown({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, altKey: true });
      await controller.onKeyDown({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ctrlKey: true });
      await controller.onKeyDown({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, metaKey: true });
      await controller.onKeyDown({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, shiftKey: true });
      await controller.onKeyDown({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ctrlKey: true, shiftKey: true });

      const downCalls = mockCdp.dispatchKeyEventToSession.mock.calls.filter(c => c[2] === 'keyDown');
      expect(downCalls).toHaveLength(5);
      expect(downCalls[0][3].modifiers).toBe(1);
      expect(downCalls[1][3].modifiers).toBe(2);
      expect(downCalls[2][3].modifiers).toBe(4);
      expect(downCalls[3][3].modifiers).toBe(8);
      expect(downCalls[4][3].modifiers).toBe(10);
    });

    it('transport-only поля не попадают в CDP payload', async () => {
      await setupSingleSlave();
      await controller.onKeyDown({
        key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
        sourcePid: 1234, ctrlKey: true, altGr: true, altKey: false, shiftKey: false, metaKey: false,
      });

      const down = mockCdp.dispatchKeyEventToSession.mock.calls[0][3];
      expect(down.sourcePid).toBeUndefined();
      expect(down.ctrlKey).toBeUndefined();
      expect(down.altGr).toBeUndefined();
      expect(down.altKey).toBeUndefined();
      expect(down.modifiers).toBe(2);
    });

    it('Enter/Backspace/navigation keys продолжают dispatch-иться', async () => {
      await setupSingleSlave();
      await controller.onKeyDown({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '' });
      await controller.onKeyDown({ key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, text: '\b' });
      await controller.onKeyDown({ key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
      expect(mockCdp.dispatchKeyEventToSession).toHaveBeenCalledTimes(3);
    });

    it('printable symbols идут только через insertText', async () => {
      await setupSingleSlave();
      await controller.onKeyDown({ key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, text: 'a' });
      await controller.onCharInput({ text: 'a' });
      expect(mockCdp.dispatchKeyEventToSession).not.toHaveBeenCalled();
      expect(mockCdp.insertTextToSession).toHaveBeenCalledTimes(1);
    });

    it('keyUp payload также sanitised (modifiers вместо boolean-флагов)', async () => {
      await setupSingleSlave();
      await controller.onKeyUp({ key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, shiftKey: true, sourcePid: 9 });

      const up = mockCdp.dispatchKeyEventToSession.mock.calls[0][3];
      expect(up.modifiers).toBe(8);
      expect(up.sourcePid).toBeUndefined();
      expect(up.shiftKey).toBeUndefined();
    });

    it('Ctrl+T/W/N не регрессируют (блокируются в controller)', async () => {
      await setupSingleSlave();
      await controller.onKeyDown({ key: 't', code: 'KeyT', windowsVirtualKeyCode: 84, ctrlKey: true });
      await controller.onKeyDown({ key: 'w', code: 'KeyW', windowsVirtualKeyCode: 87, ctrlKey: true });
      await controller.onKeyDown({ key: 'n', code: 'KeyN', windowsVirtualKeyCode: 78, ctrlKey: true });
      expect(mockCdp.dispatchKeyEventToSession).not.toHaveBeenCalled();
    });
  });

  describe('mapped reload (reloadActiveSlaves)', () => {
    async function setupMapped(slaveIds, { activeTab = 'active-tab' } = {}) {
      controller.setMaster('master-1');
      for (let i = 0; i < slaveIds.length; i++) {
        const sid = slaveIds[i];
        await controller.addSlave(sid);
        const tid = `${sid}-target`;
        const sess = `sess-${i + 1}`;
        seedSlaveSession(sid, sess, tid);
        controller.mapTab(activeTab, sid, tid);
      }
      controller.activeMasterTab = activeTab;
    }

    it('master + четыре mapped slave: каждый slave получает ровно один reload своей mapped session', async () => {
      const ids = ['slave-1', 'slave-2', 'slave-3', 'slave-4'];
      await setupMapped(ids);

      const result = await controller.reloadActiveSlaves({ ignoreCache: false });

      expect(result).toEqual({ requests: 4, applied: 4, skipped: 0, failed: 0 });
      expect(mockCdp.reloadSession).toHaveBeenCalledTimes(4);
      for (let i = 0; i < ids.length; i++) {
        expect(mockCdp.reloadSession).toHaveBeenCalledWith(ids[i], `sess-${i + 1}`, { ignoreCache: false });
      }
      // master не reload-ится
      expect(mockCdp.reloadSession.mock.calls.some(c => c[0] === 'master-1')).toBe(false);
    });

    it('ignoreCache:true для Ctrl+Shift+R (hard reload)', async () => {
      await setupMapped(['slave-1']);
      await controller.reloadActiveSlaves({ ignoreCache: true });
      expect(mockCdp.reloadSession).toHaveBeenCalledWith('slave-1', 'sess-1', { ignoreCache: true });
    });

    it('один slave без mapping пропускается, остальные reload-ятся', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      await controller.addSlave('slave-2');
      seedSlaveSession('slave-1', 'sess-1', 'target-1');
      controller.mapTab('active-tab', 'slave-1', 'target-1');
      controller.activeMasterTab = 'active-tab';

      const result = await controller.reloadActiveSlaves({ ignoreCache: false });

      expect(result.skipped).toBe(1);
      expect(result.applied).toBe(1);
      expect(mockCdp.reloadSession).toHaveBeenCalledTimes(1);
      expect(mockCdp.reloadSession).toHaveBeenCalledWith('slave-1', 'sess-1', { ignoreCache: false });
      expect(controller._debugStats.reloadSkippedNoMapping).toBe(1);
    });

    it('reject одного slave не отменяет остальные', async () => {
      await setupMapped(['slave-1', 'slave-2']);
      mockCdp.reloadSession
        .mockImplementationOnce(() => Promise.reject(new Error('CDP down')))
        .mockResolvedValue({ applied: true, status: 'ok' });

      const result = await controller.reloadActiveSlaves({ ignoreCache: false });

      expect(result).toEqual({ requests: 2, applied: 1, skipped: 0, failed: 1 });
      expect(controller._debugStats.reloadFailed).toBe(1);
    });

    it('applied:false (session-not-found) учитывается как failed', async () => {
      await setupMapped(['slave-1']);
      mockCdp.reloadSession.mockResolvedValue({ applied: false, reason: 'session-not-found' });
      const result = await controller.reloadActiveSlaves({ ignoreCache: false });
      expect(result).toEqual({ requests: 1, applied: 0, skipped: 0, failed: 1 });
      expect(controller._debugStats.reloadFailed).toBe(1);
    });

    it('без activeMasterTab ничего не reload-ится', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedSlaveSession('slave-1', 'sess-1', 'target-1');
      controller.mapTab('active-tab', 'slave-1', 'target-1');

      const result = await controller.reloadActiveSlaves({ ignoreCache: false });
      expect(result).toEqual({ requests: 0, applied: 0, skipped: 0, failed: 0 });
      expect(mockCdp.reloadSession).not.toHaveBeenCalled();
    });

    it('не использует default session: reload уходит в mapped session активного tab', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedSlaveSession('slave-1', 'first-sess', 'first-target');
      seedSlaveSession('slave-1', 'mapped-sess', 'mapped-target');
      controller.mapTab('active-tab', 'slave-1', 'mapped-target');
      controller.activeMasterTab = 'active-tab';

      await controller.reloadActiveSlaves({ ignoreCache: false });
      expect(mockCdp.reloadSession).toHaveBeenCalledWith('slave-1', 'mapped-sess', { ignoreCache: false });
    });
  });

  describe('_getSlaveSession: mapped session для mouse/scroll/keyboard', () => {
    it('возвращает mapped session для activeMasterTab', () => {
      controller.setMaster('master-1');
      controller.addSlave('slave-1');
      seedSlaveSession('slave-1', 'first-sess', 'first-target');
      seedSlaveSession('slave-1', 'mapped-sess', 'mapped-target');
      controller.mapTab('active-tab', 'slave-1', 'mapped-target');
      controller.activeMasterTab = 'active-tab';

      expect(controller._getSlaveSession('slave-1').sessionId).toBe('mapped-sess');
    });

    it('не откатывается на первую session для нового unmapped master-tab', () => {
      controller.setMaster('master-1');
      controller.addSlave('slave-1');
      seedSlaveSession('slave-1', 'first-sess', 'first-target');
      seedSlaveSession('slave-1', 'second-sess', 'second-target');
      controller.markNewMasterTab('new-tab');
      controller.activeMasterTab = 'new-tab';

      expect(controller._getSlaveSession('slave-1')).toBeNull();
    });

    it('без activeMasterTab ввод не уходит в первую/default session (fallback запрещён)', () => {
      controller.setMaster('master-1');
      controller.addSlave('slave-1');
      seedSlaveSession('slave-1', 'first-sess', 'first-target');

      // Активация ещё не происходила — active tab null. Input пропускается,
      // default/info (первая) session НЕ используется.
      expect(controller._getSlaveSession('slave-1')).toBeNull();

      // Любой известный/unregistered target без mapping — также null.
      controller.activeMasterTab = 'unmapped-known-tab';
      expect(controller._getSlaveSession('slave-1')).toBeNull();
    });

    it('после восстановления mapping возвращает mapped session', () => {
      controller.setMaster('master-1');
      controller.addSlave('slave-1');
      seedSlaveSession('slave-1', 'first-sess', 'first-target');
      seedSlaveSession('slave-1', 'recovered-sess', 'recovered-target');
      controller.markNewMasterTab('new-tab');
      controller.mapTab('new-tab', 'slave-1', 'recovered-target');
      controller.activeMasterTab = 'new-tab';

      expect(controller._getSlaveSession('slave-1').sessionId).toBe('recovered-sess');
    });

    it('unmark/remove: target без mapping не возвращает первую session', () => {
      controller.setMaster('master-1');
      controller.addSlave('slave-1');
      seedSlaveSession('slave-1', 'first-sess', 'first-target');

      controller.markNewMasterTab('tab-x');
      controller.activeMasterTab = 'tab-x';
      expect(controller._getSlaveSession('slave-1')).toBeNull();

      controller.unmarkNewMasterTab('tab-x');
      // Даже после unmark известный target без mapping не использует fallback.
      expect(controller._getSlaveSession('slave-1')).toBeNull();
    });

    it('keyboard использует mapped session, а не первую', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedSlaveSession('slave-1', 'first-sess', 'first-target');
      seedSlaveSession('slave-1', 'mapped-sess', 'mapped-target');
      controller.mapTab('active-tab', 'slave-1', 'mapped-target');
      controller.activeMasterTab = 'active-tab';

      await controller.onKeyDown({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '' });

      expect(mockCdp.dispatchKeyEventToSession).toHaveBeenCalledWith('slave-1', 'mapped-sess', 'keyDown', expect.anything());
      expect(mockCdp.dispatchKeyEvent).not.toHaveBeenCalled();
    });

    it('keyboard для нового unmapped tab не уходит в первую session', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedSlaveSession('slave-1', 'first-sess', 'first-target');
      controller.markNewMasterTab('new-tab');
      controller.activeMasterTab = 'new-tab';

      await controller.onKeyDown({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '' });

      expect(mockCdp.dispatchKeyEvent).not.toHaveBeenCalled();
      expect(mockCdp.dispatchKeyEventToSession).not.toHaveBeenCalled();
    });

    it('scroll использует mapped session', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedSlaveSession('slave-1', 'first-sess', 'first-target');
      seedSlaveSession('slave-1', 'mapped-sess', 'mapped-target');
      controller.mapTab('active-tab', 'slave-1', 'mapped-target');
      controller.activeMasterTab = 'active-tab';

      await controller.scrollTo({ scrollX: 0, scrollY: 120 });
      await new Promise(r => setTimeout(r, 40));

      expect(mockCdp.scrollToSession).toHaveBeenCalledWith('slave-1', 'mapped-sess', 0, 120);
    });

    it('scroll для нового unmapped tab не применяется к первой session', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      seedSlaveSession('slave-1', 'first-sess', 'first-target');
      controller.markNewMasterTab('new-tab');
      controller.activeMasterTab = 'new-tab';

      await controller.scrollTo({ scrollX: 0, scrollY: 120 });
      await new Promise(r => setTimeout(r, 40));

      expect(mockCdp.scrollToSession).not.toHaveBeenCalled();
    });

    it('после восстановления mapping focus активирует нужный slave-target', async () => {
      const bc = mockCdp.browserConnections.get('slave-1') || { ws: {}, targetSessions: new Map(), cdpPort: 1 };
      bc.targetSessions.set('recovered-target', { ws: {}, sessionId: 'recovered-sess', targetId: 'recovered-target', profileId: 'slave-1' });
      mockCdp.browserConnections.set('slave-1', bc);
      controller.setMaster('master-1');
      controller.markNewMasterTab('new-tab');
      controller.mapTab('new-tab', 'slave-1', 'recovered-target');

      controller.setActiveMasterTab('new-tab');
      await new Promise(r => setTimeout(r, 0));

      expect(mockCdp.activateAndFocusTarget).toHaveBeenCalledWith('slave-1', 'recovered-target');
    });
  });

  describe('mapped wheel dispatch', () => {
    function setupMapped(slaveId, sessionId, targetId) {
      seedSlaveSession(slaveId, sessionId, targetId);
    }

    it('активный master tab с mapping отправляет mouseWheel в mapped session, не в первую session', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      setupMapped('slave-1', 'first-sess', 'first-target');
      setupMapped('slave-1', 'mapped-sess', 'mapped-target');
      controller.mapTab('active-tab', 'slave-1', 'mapped-target');
      controller.activeMasterTab = 'active-tab';

      controller.onWheel({ clientX: 10, clientY: 20, deltaX: 0, deltaY: 100 });

      const wheelCalls = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mouseWheel');
      expect(wheelCalls).toHaveLength(1);
      expect(wheelCalls[0][0]).toBe('slave-1');
      expect(wheelCalls[0][1]).toBe('mapped-sess');
      expect(mockCdp.dispatchMouseEvent).not.toHaveBeenCalled();
    });

    it('передаёт clientX/clientY, normalized delta и modifiers bitmask', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      setupMapped('slave-1', 'mapped-sess', 'mapped-target');
      controller.mapTab('active-tab', 'slave-1', 'mapped-target');
      controller.activeMasterTab = 'active-tab';

      controller.onWheel({ clientX: 10.6, clientY: 20.2, deltaX: 5, deltaY: 100, ctrlKey: true, altKey: true, shiftKey: true, metaKey: true });

      const wheelCalls = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mouseWheel');
      expect(wheelCalls).toHaveLength(1);
      expect(wheelCalls[0][3]).toEqual(expect.objectContaining({
        x: 11,
        y: 20,
        deltaX: 5,
        deltaY: 100,
        modifiers: 15,
        pointerType: 'mouse',
      }));
    });

    it('два slave получают по одному dispatch каждый', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      await controller.addSlave('slave-2');
      setupMapped('slave-1', 'sess-1', 'target-1');
      setupMapped('slave-2', 'sess-2', 'target-2');
      controller.mapTab('active-tab', 'slave-1', 'target-1');
      controller.mapTab('active-tab', 'slave-2', 'target-2');
      controller.activeMasterTab = 'active-tab';

      controller.onWheel({ clientX: 10, clientY: 20, deltaX: 0, deltaY: 100 });

      const wheelCalls = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mouseWheel');
      expect(wheelCalls).toHaveLength(2);
      expect(wheelCalls[0][0]).toBe('slave-1');
      expect(wheelCalls[1][0]).toBe('slave-2');
    });

    it('один slave без mapping пропускается, другой mapped продолжает', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      await controller.addSlave('slave-2');
      setupMapped('slave-1', 'sess-1', 'target-1');
      setupMapped('slave-2', 'sess-2', 'target-2');
      controller.mapTab('active-tab', 'slave-1', 'target-1');
      controller.activeMasterTab = 'active-tab';

      controller.onWheel({ clientX: 10, clientY: 20, deltaX: 0, deltaY: 100 });

      const wheelCalls = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mouseWheel');
      expect(wheelCalls).toHaveLength(1);
      expect(wheelCalls[0][0]).toBe('slave-1');
      expect(controller._debugStats.wheelDispatchSkippedNoMapping).toBe(1);
    });

    it('при activeMasterTab === null default session не используется', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      setupMapped('slave-1', 'first-sess', 'first-target');
      controller.activeMasterTab = null;

      controller.onWheel({ clientX: 10, clientY: 20, deltaX: 0, deltaY: 100 });

      expect(mockCdp.dispatchMouseEventToSession).not.toHaveBeenCalled();
      expect(mockCdp.dispatchMouseEvent).not.toHaveBeenCalled();
    });

    it('после переключения tab wheel идёт в mapping нового active target', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      setupMapped('slave-1', 'sess-a', 'target-a');
      setupMapped('slave-1', 'sess-b', 'target-b');
      controller.mapTab('tab-a', 'slave-1', 'target-a');
      controller.mapTab('tab-b', 'slave-1', 'target-b');
      controller.activeMasterTab = 'tab-a';

      controller.onWheel({ clientX: 10, clientY: 20, deltaX: 0, deltaY: 100 });
      controller.activeMasterTab = 'tab-b';
      controller.onWheel({ clientX: 10, clientY: 20, deltaX: 0, deltaY: 100 });

      const wheelCalls = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mouseWheel');
      expect(wheelCalls).toHaveLength(2);
      expect(wheelCalls[0][1]).toBe('sess-a');
      expect(wheelCalls[1][1]).toBe('sess-b');
    });
  });

  describe('wheel и document scroll каналы', () => {
    function setupMapped(slaveId, sessionId, targetId) {
      seedSlaveSession(slaveId, sessionId, targetId);
    }

    it('только wheel вызывает mouseWheel, но не scrollToSession (container scroll)', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      setupMapped('slave-1', 'mapped-sess', 'mapped-target');
      controller.mapTab('active-tab', 'slave-1', 'mapped-target');
      controller.activeMasterTab = 'active-tab';

      controller.onWheel({ clientX: 10, clientY: 20, deltaX: 0, deltaY: 100 });

      const wheelCalls = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mouseWheel');
      expect(wheelCalls).toHaveLength(1);
      expect(mockCdp.scrollToSession).not.toHaveBeenCalled();
    });

    it('wheel → window.scroll вызывает один mouseWheel, затем одну absolute correction', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      setupMapped('slave-1', 'mapped-sess', 'mapped-target');
      controller.mapTab('active-tab', 'slave-1', 'mapped-target');
      controller.activeMasterTab = 'active-tab';
      mockCdp.waitForDefaultExecutionContext = vi.fn().mockResolvedValue({ executionContextId: 7, revision: 1 });
      mockCdp.scrollToSession = vi.fn().mockResolvedValue({ applied: true });
      mockCdp.getPageScrollForSession = vi.fn().mockResolvedValue({ scrollX: 0, scrollY: 100 });

      controller.onWheel({ clientX: 10, clientY: 20, deltaX: 0, deltaY: 100 });
      await controller.scrollTo({ scrollX: 0, scrollY: 100 });
      await new Promise(r => setTimeout(r, 40));

      const wheelCalls = mockCdp.dispatchMouseEventToSession.mock.calls.filter(c => c[2] === 'mouseWheel');
      expect(wheelCalls).toHaveLength(1);
      expect(mockCdp.scrollToSession).toHaveBeenCalledWith('slave-1', 'mapped-sess', 0, 100);
    });

    it('программный window.scroll без wheel вызывает только absolute correction', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      setupMapped('slave-1', 'mapped-sess', 'mapped-target');
      controller.mapTab('active-tab', 'slave-1', 'mapped-target');
      controller.activeMasterTab = 'active-tab';
      mockCdp.waitForDefaultExecutionContext = vi.fn().mockResolvedValue({ executionContextId: 7, revision: 1 });
      mockCdp.scrollToSession = vi.fn().mockResolvedValue({ applied: true });
      mockCdp.getPageScrollForSession = vi.fn().mockResolvedValue({ scrollX: 0, scrollY: 200 });

      await controller.scrollTo({ scrollX: 0, scrollY: 200 });
      await new Promise(r => setTimeout(r, 40));

      expect(mockCdp.dispatchMouseEventToSession).not.toHaveBeenCalled();
      expect(mockCdp.scrollToSession).toHaveBeenCalledWith('slave-1', 'mapped-sess', 0, 200);
    });
  });

  describe('scroll во время attach/navigation (context wait/retry)', () => {
    function setupMapped(slaveId, sessionId, targetId) {
      seedSlaveSession(slaveId, sessionId, targetId);
    }

    it('scroll приходит до context; после появления context применяется к той же mapped session', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      setupMapped('slave-1', 'mapped-sess', 'mapped-target');
      controller.mapTab('active-tab', 'slave-1', 'mapped-target');
      controller.activeMasterTab = 'active-tab';
      let ready = false;
      mockCdp.waitForDefaultExecutionContext = vi.fn(async () => {
        if (!ready) return null;
        return { executionContextId: 7, revision: 1 };
      });
      mockCdp.scrollToSession = vi.fn().mockResolvedValue({ applied: true });
      mockCdp.getPageScrollForSession = vi.fn().mockResolvedValue({ scrollX: 0, scrollY: 100 });

      const p = controller.scrollTo({ scrollX: 0, scrollY: 100 });
      await new Promise(r => setTimeout(r, 30));
      expect(mockCdp.scrollToSession).not.toHaveBeenCalled();
      ready = true;
      await p;
      expect(mockCdp.scrollToSession).toHaveBeenCalledWith('slave-1', 'mapped-sess', 0, 100);
    });

    it('пока context отсутствует, несколько absolute events оставляют только последнюю generation', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      setupMapped('slave-1', 'mapped-sess', 'mapped-target');
      controller.mapTab('active-tab', 'slave-1', 'mapped-target');
      controller.activeMasterTab = 'active-tab';
      let resolveContext;
      const gate = new Promise(r => { resolveContext = r; });
      mockCdp.waitForDefaultExecutionContext = vi.fn(async () => {
        await gate;
        return { executionContextId: 7, revision: 1 };
      });
      mockCdp.scrollToSession = vi.fn().mockResolvedValue({ applied: true });
      mockCdp.getPageScrollForSession = vi.fn().mockResolvedValue({ scrollX: 0, scrollY: 300 });

      const p1 = controller.scrollTo({ scrollX: 0, scrollY: 100 });
      const p2 = controller.scrollTo({ scrollX: 0, scrollY: 200 });
      const p3 = controller.scrollTo({ scrollX: 0, scrollY: 300 });
      await new Promise(r => setTimeout(r, 20));
      resolveContext();
      await Promise.all([p1, p2, p3]);

      const calls = mockCdp.scrollToSession.mock.calls;
      expect(calls.some(c => c[3] === 100)).toBe(false);
      expect(calls.some(c => c[3] === 200)).toBe(false);
      expect(calls.some(c => c[3] === 300)).toBe(true);
    });

    it('stale context error очищает ID и повторяет current generation после нового context', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      setupMapped('slave-1', 'mapped-sess', 'mapped-target');
      controller.mapTab('active-tab', 'slave-1', 'mapped-target');
      controller.activeMasterTab = 'active-tab';
      mockCdp.waitForDefaultExecutionContext = vi.fn().mockResolvedValue({ executionContextId: 7, revision: 1 });
      let lostOnce = true;
      mockCdp.scrollToSession = vi.fn(async () => {
        if (lostOnce) { lostOnce = false; return { applied: false, reason: 'context-lost' }; }
        return { applied: true };
      });
      mockCdp.getPageScrollForSession = vi.fn().mockResolvedValue({ scrollX: 0, scrollY: 100 });

      await controller.scrollTo({ scrollX: 0, scrollY: 100 });

      await vi.waitFor(() => {
        expect(mockCdp.scrollToSession).toHaveBeenCalledTimes(2);
        expect(mockCdp.scrollToSession).toHaveBeenLastCalledWith('slave-1', 'mapped-sess', 0, 100);
      });
    });

    it('после 20 timeout retries pending удаляется и увеличивается discard counter', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      setupMapped('slave-1', 'mapped-sess', 'mapped-target');
      controller.mapTab('active-tab', 'slave-1', 'mapped-target');
      controller.activeMasterTab = 'active-tab';
      mockCdp.waitForDefaultExecutionContext = vi.fn().mockResolvedValue(null);
      mockCdp.scrollToSession = vi.fn().mockResolvedValue({ applied: true });

      await controller.scrollTo({ scrollX: 0, scrollY: 100 });

      const st = controller._scrollRunners.get('slave-1');
      expect(st.pending).toBeNull();
      expect(controller._debugStats.scrollSyncDiscarded).toBe(1);
      expect(mockCdp.scrollToSession).not.toHaveBeenCalled();
    }, 10000);

    it('смена active tab во время ожидания запрещает применение в старую session', async () => {
      controller.setMaster('master-1');
      await controller.addSlave('slave-1');
      setupMapped('slave-1', 'sess-a', 'target-a');
      setupMapped('slave-1', 'sess-b', 'target-b');
      controller.mapTab('tab-a', 'slave-1', 'target-a');
      controller.mapTab('tab-b', 'slave-1', 'target-b');
      controller.activeMasterTab = 'tab-a';
      let resolveContext;
      const gate = new Promise(r => { resolveContext = r; });
      mockCdp.waitForDefaultExecutionContext = vi.fn(async () => {
        await gate;
        return { executionContextId: 7, revision: 1 };
      });
      mockCdp.scrollToSession = vi.fn().mockResolvedValue({ applied: true });
      mockCdp.getPageScrollForSession = vi.fn().mockResolvedValue({ scrollX: 0, scrollY: 100 });

      const p = controller.scrollTo({ scrollX: 0, scrollY: 100 });
      await new Promise(r => setTimeout(r, 20));
      controller.activeMasterTab = 'tab-b';
      resolveContext();
      await p;

      const aCalls = mockCdp.scrollToSession.mock.calls.filter(c => c[1] === 'sess-a');
      expect(aCalls).toHaveLength(0);
    });
  });
});
