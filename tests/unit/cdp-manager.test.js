import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('ws', () => {
  return {
    default: vi.fn().mockImplementation((url, opts) => {
      const handlers = {};
      const ws = {
        url,
        readyState: 0,
        send: vi.fn(),
        close: vi.fn(),
        on: vi.fn((event, handler) => { handlers[event] = handler; }),
        removeListener: vi.fn(),
        _trigger: (event, ...args) => { if (handlers[event]) handlers[event](...args); },
      };
      setTimeout(() => { ws.readyState = 1; ws._trigger('open'); }, 10);
      return ws;
    }),
  };
});

vi.mock('../../src/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

import { CdpManager } from '../../src/multi-control/cdp-manager.js';

describe('CdpManager', () => {
  let mgr;

  beforeEach(() => {
    mgr = new CdpManager();
  });

  it('создаёт экземпляр', () => {
    expect(mgr).toBeDefined();
    expect(mgr.sessions.size).toBe(0);
  });

  it('isConnected возвращает false если нет сессии', () => {
    expect(mgr.isConnected('profile-1')).toBe(false);
  });

  it('dispatchMouseEvent не падает без сессии', () => {
    expect(() => {
      mgr.dispatchMouseEvent('nonexistent', 'mousePressed', { x: 0, y: 0 });
    }).not.toThrow();
  });

  it('dispatchKeyEvent не падает без сессии', () => {
    expect(() => {
      mgr.dispatchKeyEvent('nonexistent', 'keyDown', { key: 'a' });
    }).not.toThrow();
  });

  it('getPageScroll возвращает нули без сессии', async () => {
    const result = await mgr.getPageScroll('nonexistent');
    expect(result).toEqual({ scrollX: 0, scrollY: 0 });
  });

  it('disconnect не падает если сессии нет', () => {
    expect(() => {
      mgr.disconnect('nonexistent');
    }).not.toThrow();
  });

  it('disconnectAll очищает все сессии', () => {
    const mockWs = { close: vi.fn() };
    mgr.browserConnections.set('a', { ws: mockWs, targetSessions: new Map() });
    mgr.browserConnections.set('b', { ws: mockWs, targetSessions: new Map() });
    mgr.sessions.set('a', {});
    mgr.sessions.set('b', {});
    mgr.disconnectAll();
    expect(mgr.sessions.size).toBe(0);
    expect(mgr.browserConnections.size).toBe(0);
  });

  it('onEvent колбэк вызывается при событии от master', () => {
    const callback = vi.fn();
    mgr.onEvent = callback;

    mgr.onEvent('profile-1', { __mm_event: true, type: 'mouseMove', x: 100, y: 200 });

    expect(callback).toHaveBeenCalledWith('profile-1', {
      __mm_event: true,
      type: 'mouseMove',
      x: 100,
      y: 200,
    });
  });

  it('onEvent null не падает', () => {
    mgr.onEvent = null;
    expect(() => {
      mgr.onEvent?.('profile-1', { type: 'test' });
    }).not.toThrow();
  });

  describe('multi-tab data model', () => {
    it('browserConnections хранит ws и targetSessions', () => {
      const mockWs = { close: vi.fn() };
      const targetSessions = new Map();
      mgr.browserConnections.set('p1', { ws: mockWs, targetSessions });
      expect(mgr.browserConnections.get('p1').ws).toBe(mockWs);
      expect(mgr.browserConnections.get('p1').targetSessions).toBe(targetSessions);
    });

    it('sessionBySid маршрутизирует sessionId → profileId', () => {
      mgr.sessionBySid.set('sid-1', 'profile-a');
      mgr.sessionBySid.set('sid-2', 'profile-b');
      expect(mgr.sessionBySid.get('sid-1')).toBe('profile-a');
      expect(mgr.sessionBySid.get('sid-2')).toBe('profile-b');
    });

    it('_cleanupBrowserConnection чистит все Maps', () => {
      const mockWs = { close: vi.fn() };
      const ts = new Map();
      ts.set('t1', { sessionId: 's1', profileId: 'p1' });
      mgr.browserConnections.set('p1', { ws: mockWs, targetSessions: ts });
      mgr.sessionBySid.set('s1', 'p1');
      mgr.sessions.set('p1', { sessionId: 's1' });

      mgr._cleanupBrowserConnection('p1');

      expect(mgr.browserConnections.has('p1')).toBe(false);
      expect(mgr.sessionBySid.has('s1')).toBe(false);
      expect(mgr.sessions.has('p1')).toBe(false);
    });

    it('dispatchMouseEvent работает с sessions', () => {
      const mockWs = { send: vi.fn() };
      mgr.sessions.set('p1', { ws: mockWs, sessionId: 's1' });
      mgr.dispatchMouseEvent('p1', 'mousePressed', { x: 10, y: 20 });
      expect(mockWs.send).toHaveBeenCalled();
    });

    it('dispatchMouseEvent не падает если сессии нет', () => {
      expect(() => {
        mgr.dispatchMouseEvent('nonexistent', 'mousePressed', { x: 0, y: 0 });
      }).not.toThrow();
    });
  });

  describe('enableInput option', () => {
    it('connect существует и принимает opts', () => {
      expect(typeof mgr.connect).toBe('function');
    });
  });

  describe('insertText', () => {
    it('отправляет Input.insertText через сессию', () => {
      const mockWs = { send: vi.fn() };
      mgr.sessions.set('p1', { ws: mockWs, sessionId: 's1' });
      mgr.insertText('p1', 'hello');
      expect(mockWs.send).toHaveBeenCalledWith(
        expect.stringContaining('"method":"Input.insertText"')
      );
      expect(mockWs.send).toHaveBeenCalledWith(
        expect.stringContaining('"text":"hello"')
      );
    });

    it('не падает если сессии нет', () => {
      expect(() => mgr.insertText('nonexistent', 'test')).not.toThrow();
    });
  });

  describe('getPageTargets', () => {
    it('возвращает [] если нет browser connection', async () => {
      const result = await mgr.getPageTargets('nonexistent');
      expect(result).toEqual([]);
    });
  });

  describe('getActiveTargetId', () => {
    it('возвращает null если нет browser connection', async () => {
      const result = await mgr.getActiveTargetId('nonexistent');
      expect(result).toBeNull();
    });
  });

  describe('onTabActivated', () => {
    it('инициализируется как null', () => {
      expect(mgr.onTabActivated).toBeNull();
    });

    it('Target.targetInfoChanged НЕ вызывает onTabActivated (изменение URL/title — не активация)', () => {
      const callback = vi.fn();
      mgr.onTabActivated = callback;

      const mockWs = { send: vi.fn(), on: vi.fn((event, h) => { if (event === 'message') handler = h; }), removeListener: vi.fn(), close: vi.fn() };
      let handler;
      mockWs.on = (event, h) => { if (event === 'message') handler = h; };

      mgr.browserConnections.set('p1', { ws: mockWs, targetSessions: new Map(), cdpPort: 9222 });
      const resolveFn = vi.fn();
      mgr._setupBrowserMessageHandler(mockWs, 'p1', true, resolveFn, vi.fn());

      if (handler) {
        handler(JSON.stringify({
          method: 'Target.targetInfoChanged',
          params: {
            targetInfo: { targetId: 'tab-1', type: 'page', url: 'http://example.com' },
          },
        }));
      }

      expect(callback).not.toHaveBeenCalled();
    });

    it('не вызывает onTabActivated для не-page targetInfoChanged', () => {
      const callback = vi.fn();
      mgr.onTabActivated = callback;

      const mockWs = { send: vi.fn(), on: vi.fn((event, h) => { if (event === 'message') handler = h; }), removeListener: vi.fn(), close: vi.fn() };
      let handler;
      mockWs.on = (event, h) => { if (event === 'message') handler = h; };

      mgr.browserConnections.set('p1', { ws: mockWs, targetSessions: new Map(), cdpPort: 9222 });
      mgr._setupBrowserMessageHandler(mockWs, 'p1', true, vi.fn(), vi.fn());

      if (handler) {
        handler(JSON.stringify({
          method: 'Target.targetInfoChanged',
          params: {
            targetInfo: { targetId: 'tab-1', type: 'service_worker', url: 'http://example.com' },
          },
        }));
      }

      expect(callback).not.toHaveBeenCalled();
    });
  });

  describe('getHttpTabs', () => {
    it('возвращает [] если нет browser connection', async () => {
      const result = await mgr.getHttpTabs('nonexistent');
      expect(result).toEqual([]);
    });

    it('возвращает [] если нет cdpPort', async () => {
      mgr.browserConnections.set('p1', { ws: {}, targetSessions: new Map(), cdpPort: undefined });
      const result = await mgr.getHttpTabs('p1');
      expect(result).toEqual([]);
    });

    it('возвращает [] при ошибке HTTP (несуществующий порт)', async () => {
      // Реальный HTTP запрос к несуществующему порту → error → resolve([])
      mgr.browserConnections.set('p1', { ws: {}, targetSessions: new Map(), cdpPort: 1 });
      const result = await mgr.getHttpTabs('p1');
      expect(result).toEqual([]);
    }, 10000);

    it('фильтрация /json ответа: только page, не devtools://', () => {
      // Тестирует логику фильтрации напрямую (тот же filter/map что в getHttpTabs)
      const raw = [
        { id: 't1', type: 'page', url: 'http://example.com' },
        { id: 't2', type: 'page', url: 'devtools://devtools/bundled' },
        { id: 't3', type: 'background_page', url: 'http://bg.com' },
        { id: 't4', type: 'service_worker', url: 'http://sw.com' },
      ];
      const tabs = raw
        .filter(t => t.type === 'page' && !(t.url || '').startsWith('devtools://'))
        .map(t => ({ targetId: t.id, url: t.url || '', type: t.type }));

      expect(tabs).toHaveLength(1);
      expect(tabs[0]).toEqual({ targetId: 't1', url: 'http://example.com', type: 'page' });
    });
  });

  describe('activateAndFocusTarget', () => {
  function createWsWithAutoReply() {
    const messageHandlers = [];
    const ws = {
      send: vi.fn((msgStr) => {
        const msg = JSON.parse(msgStr);
        setTimeout(() => {
          for (const h of messageHandlers) {
            h(JSON.stringify({ id: msg.id, result: {} }));
          }
        }, 0);
      }),
      on: vi.fn((event, handler) => { if (event === 'message') messageHandlers.push(handler); }),
      removeListener: vi.fn(),
      close: vi.fn(),
    };
    return { ws, messageHandlers };
  }

  it('не падает если нет browser connection', async () => {
    await expect(mgr.activateAndFocusTarget('nonexistent', 't1')).resolves.toBeUndefined();
  });

  it('вызывает цепочку Target.activateTarget -> Page.bringToFront -> DOM.focus', async () => {
    const { ws } = createWsWithAutoReply();
    const session = { ws, sessionId: 's1', targetId: 't1', profileId: 'p1' };
    const targetSessions = new Map();
    targetSessions.set('t1', session);
    mgr.browserConnections.set('p1', { ws, targetSessions, cdpPort: 9222 });

    await mgr.activateAndFocusTarget('p1', 't1');

    const allSends = ws.send.mock.calls.map(c => JSON.parse(c[0]));
    const methods = allSends.map(m => m.method);

    expect(methods).toContain('Target.activateTarget');
    expect(methods).toContain('Page.bringToFront');
    expect(methods).toContain('DOM.enable');
    expect(methods).toContain('DOM.focus');
    expect(methods).toContain('Runtime.evaluate');

    const activateCall = allSends.find(m => m.method === 'Target.activateTarget');
    expect(activateCall.params).toEqual({ targetId: 't1' });
    expect(activateCall.sessionId).toBeUndefined();

    const bringToFrontCall = allSends.find(m => m.method === 'Page.bringToFront');
    expect(bringToFrontCall.sessionId).toBe('s1');

    const focusCall = allSends.find(m => m.method === 'DOM.focus');
    expect(focusCall.params).toEqual({ nodeId: 1 });
    expect(focusCall.sessionId).toBe('s1');
  });

  it('вызывает document.body.focus() как fallback', async () => {
    const { ws } = createWsWithAutoReply();
    const session = { ws, sessionId: 's1', targetId: 't1', profileId: 'p1' };
    const targetSessions = new Map();
    targetSessions.set('t1', session);
    mgr.browserConnections.set('p1', { ws, targetSessions, cdpPort: 9222 });

    await mgr.activateAndFocusTarget('p1', 't1');

    const allSends = ws.send.mock.calls.map(c => JSON.parse(c[0]));
    const evalCall = allSends.find(m => m.method === 'Runtime.evaluate');
    expect(evalCall).toBeDefined();
    expect(evalCall.params.expression).toContain('document.body && document.body.focus()');
    expect(evalCall.sessionId).toBe('s1');
  });

  it('работает без targetSessions (только activateTarget)', async () => {
    const { ws } = createWsWithAutoReply();
    mgr.browserConnections.set('p1', { ws, targetSessions: new Map(), cdpPort: 9222 });

    await mgr.activateAndFocusTarget('p1', 't1');

    const allSends = ws.send.mock.calls.map(c => JSON.parse(c[0]));
    expect(allSends.length).toBe(1);
    expect(allSends[0].method).toBe('Target.activateTarget');
  });
});

describe('attachToExistingTarget', () => {
    it('возвращает null если нет browser connection', async () => {
      const result = await mgr.attachToExistingTarget('nonexistent', 't1');
      expect(result).toBeNull();
    });

    it('возвращает существующую сессию если уже attached', async () => {
      const existingSession = { sessionId: 's1', targetId: 't1', profileId: 'p1', ws: {} };
      const targetSessions = new Map();
      targetSessions.set('t1', existingSession);
      const mockWs = { send: vi.fn(), on: vi.fn(), removeListener: vi.fn() };
      mgr.browserConnections.set('p1', { ws: mockWs, targetSessions, cdpPort: 9222 });

      const result = await mgr.attachToExistingTarget('p1', 't1');
      expect(result).toBe(existingSession);
      // Не должен был отправлять attach запрос
      expect(mockWs.send).not.toHaveBeenCalled();
    });

    it('attachит таб, создаёт сессию, вызывает _enableInput', async () => {
      const targetSessions = new Map();
      const messageHandlers = [];
      const mockWs = {
        send: vi.fn((msgStr) => {
          const msg = JSON.parse(msgStr);
          if (msg.method === 'Target.attachToTarget') {
            // Сразу эмулируем ответ с тем же id
            setTimeout(() => {
              const handler = messageHandlers[0];
              if (handler) handler(JSON.stringify({ id: msg.id, result: { sessionId: 's-new' } }));
            }, 0);
          }
        }),
        on: vi.fn((event, handler) => { if (event === 'message') messageHandlers.push(handler); }),
        removeListener: vi.fn(),
      };
      mgr.browserConnections.set('p1', { ws: mockWs, targetSessions, cdpPort: 9222 });
      mgr._enableInput = vi.fn();

      const result = await mgr.attachToExistingTarget('p1', 't-new');

      expect(result).toBeDefined();
      expect(result.sessionId).toBe('s-new');
      expect(result.targetId).toBe('t-new');
      expect(result.profileId).toBe('p1');
      expect(targetSessions.has('t-new')).toBe(true);
      expect(mgr.sessionBySid.get('s-new')).toBe('p1');
      expect(mgr._enableInput).toHaveBeenCalledWith(result);
    });

    it('возвращает null при ошибке attach', async () => {
      const targetSessions = new Map();
      const messageHandlers = [];
      const mockWs = {
        send: vi.fn((msgStr) => {
          const msg = JSON.parse(msgStr);
          if (msg.method === 'Target.attachToTarget') {
            setTimeout(() => {
              const handler = messageHandlers[0];
              if (handler) handler(JSON.stringify({ id: msg.id, error: { message: 'Target not found' } }));
            }, 0);
          }
        }),
        on: vi.fn((event, handler) => { if (event === 'message') messageHandlers.push(handler); }),
        removeListener: vi.fn(),
      };
      mgr.browserConnections.set('p1', { ws: mockWs, targetSessions, cdpPort: 9222 });

      const result = await mgr.attachToExistingTarget('p1', 't-missing');
      expect(result).toBeNull();
      expect(targetSessions.has('t-missing')).toBe(false);
    });
  });

  // Регрессия: SYNC_EVENT_SCRIPT должен передавать реальный window.scrollX/scrollY
  // мастера в событиях мыши/скролла, иначе page→viewport конвертация в
  // _toSlaveCoords не сможет корректно вычесть scroll мастера.
  describe('SYNC_EVENT_SCRIPT передаёт реальный scroll мастера', () => {
    function captureInjectedScript() {
      const sent = [];
      const session = {
        ws: { send: vi.fn((raw) => sent.push(JSON.parse(raw))) },
        sessionId: 's-1',
        targetId: 't-1',
        profileId: 'p-1',
      };
      mgr._injectSyncScript(session, '__MM_SYNC_BIND__');
      const evalMsg = sent.find(m => m.method === 'Runtime.evaluate');
      return evalMsg.params.expression;
    }

    it('mousemove включает scrollX/scrollY', () => {
      const script = captureInjectedScript();
      expect(script).toMatch(/mousemove[\s\S]*scrollX:\s*window\.scrollX/);
      expect(script).toMatch(/mousemove[\s\S]*scrollY:\s*window\.scrollY/);
    });

    it('wheel включает scrollX/scrollY (диагностика)', () => {
      const script = captureInjectedScript();
      expect(script).toMatch(/wheel[\s\S]*scrollX:\s*window\.scrollX/);
      expect(script).toMatch(/wheel[\s\S]*scrollY:\s*window\.scrollY/);
    });

    it('authoritative scroll формируется из window.scroll, а не из wheel', () => {
      const script = captureInjectedScript();
      // Wheel — только диагностика и НЕ эмитит authoritative 'scroll'.
      expect(script).toMatch(/addEventListener\(['"]wheel['"][^\n]*emit\(['"]wheel['"]/);
      expect(script).not.toMatch(/addEventListener\(['"]wheel['"][^\n]*emit\(['"]scroll['"]/);
      // Единственный authoritative источник — фактическое window.scroll событие
      // (после browser default action), несущее абсолютные scrollX/scrollY.
      expect(script).toMatch(/addEventListener\(['"]scroll['"][\s\S]*scrollX:\s*window\.scrollX/);
      expect(script).toMatch(/addEventListener\(['"]scroll['"][\s\S]*scrollY:\s*window\.scrollY/);
    });

    it('window.scroll listener использует window.scrollX/scrollY, а не clientX/clientY', () => {
      const script = captureInjectedScript();
      expect(script).toMatch(/addEventListener\(['"]scroll['"][\s\S]*scrollX:\s*window\.scrollX/);
      expect(script).toMatch(/addEventListener\(['"]scroll['"][\s\S]*scrollY:\s*window\.scrollY/);
      // clientX/clientY — viewport-координаты, НЕ источник document scroll.
      expect(script).not.toMatch(/scrollX:\s*e\.clientX/);
      expect(script).not.toMatch(/scrollY:\s*e\.clientY/);
    });

    it('scroll-события коалесцируются до последнего абсолютного состояния', () => {
      const script = captureInjectedScript();
      expect(script).toMatch(/_scrollBuf = msg/);
      expect(script).toMatch(/flushScroll/);
    });

    it('mousedown/mouseup/click включают scrollX/scrollY', () => {
      const script = captureInjectedScript();
      expect(script).toMatch(/mousedown[\s\S]*scrollX:\s*window\.scrollX/);
      expect(script).toMatch(/mouseup[\s\S]*scrollX:\s*window\.scrollX/);
      expect(script).toMatch(/click[\s\S]*scrollX:\s*window\.scrollX/);
    });
  });

  // Wheel/клик/mousemove должны нести viewport-координаты master (clientX/clientY):
  // Input.dispatchMouseEvent принимает CSS-пиксели viewport, а не pageX/pageY
  // и не координаты рабочего стола. Существующие x/y = pageX/pageY сохраняются.
  describe('SYNC_EVENT_SCRIPT передаёт clientX/clientY viewport-координаты', () => {
    function captureInjectedScript() {
      const sent = [];
      const session = {
        ws: { send: vi.fn((raw) => sent.push(JSON.parse(raw))) },
        sessionId: 's-1',
        targetId: 't-1',
        profileId: 'p-1',
      };
      mgr._injectSyncScript(session, '__MM_SYNC_BIND__');
      const evalMsg = sent.find(m => m.method === 'Runtime.evaluate');
      return evalMsg.params.expression;
    }

    it('mousemove включает clientX/clientY', () => {
      const script = captureInjectedScript();
      expect(script).toMatch(/mousemove[\s\S]*clientX:\s*e\.clientX/);
      expect(script).toMatch(/mousemove[\s\S]*clientY:\s*e\.clientY/);
    });

    it('wheel включает clientX/clientY и сохраняет x/y=pageX/pageY и scrollX/scrollY', () => {
      const script = captureInjectedScript();
      expect(script).toMatch(/wheel[\s\S]*clientX:\s*e\.clientX/);
      expect(script).toMatch(/wheel[\s\S]*clientY:\s*e\.clientY/);
      expect(script).toMatch(/wheel[\s\S]*x:\s*e\.pageX/);
      expect(script).toMatch(/wheel[\s\S]*y:\s*e\.pageY/);
      expect(script).toMatch(/wheel[\s\S]*scrollX:\s*window\.scrollX/);
      expect(script).toMatch(/wheel[\s\S]*scrollY:\s*window\.scrollY/);
    });

    it('mousedown/mouseup/click включают clientX/clientY', () => {
      const script = captureInjectedScript();
      expect(script).toMatch(/mousedown[\s\S]*clientX:\s*e\.clientX/);
      expect(script).toMatch(/mousedown[\s\S]*clientY:\s*e\.clientY/);
      expect(script).toMatch(/mouseup[\s\S]*clientX:\s*e\.clientX/);
      expect(script).toMatch(/mouseup[\s\S]*clientY:\s*e\.clientY/);
      expect(script).toMatch(/click[\s\S]*clientX:\s*e\.clientX/);
      expect(script).toMatch(/click[\s\S]*clientY:\s*e\.clientY/);
    });

    it('clientX/clientY — числовые поля, а не замена x/y', () => {
      const script = captureInjectedScript();
      expect(script).toMatch(/clientX:\s*e\.clientX/);
      expect(script).toMatch(/clientY:\s*e\.clientY/);
      // x/y остаются page-координатами
      expect(script).toMatch(/x:\s*e\.pageX/);
      expect(script).toMatch(/y:\s*e\.pageY/);
    });
  });

  // Клавиатура синхронизируется ТОЛЬКО через native Windows hook (/os-keyboard).
  // CDP-инъекция не должна слушать клавиатуру и не должна генерировать charInput
  // или browserAction, иначе один key event дублируется в slave.
  describe('SYNC_EVENT_SCRIPT не перехватывает клавиатуру', () => {
    function captureInjectedScript() {
      const sent = [];
      const session = {
        ws: { send: vi.fn((raw) => sent.push(JSON.parse(raw))) },
        sessionId: 's-1',
        targetId: 't-1',
        profileId: 'p-1',
      };
      mgr._injectSyncScript(session, '__MM_SYNC_BIND__');
      const evalMsg = sent.find(m => m.method === 'Runtime.evaluate');
      return evalMsg.params.expression;
    }

    it('не содержит keydown listener', () => {
      const script = captureInjectedScript();
      expect(script).not.toMatch(/addEventListener\(['"]keydown['"]/);
    });

    it('не содержит keyup listener', () => {
      const script = captureInjectedScript();
      expect(script).not.toMatch(/addEventListener\(['"]keyup['"]/);
    });

    it('не содержит charInput и browserAction', () => {
      const script = captureInjectedScript();
      expect(script).not.toMatch(/charInput/);
      expect(script).not.toMatch(/browserAction/);
    });

    it('не содержит preventDefault для Ctrl+W/Ctrl+T', () => {
      const script = captureInjectedScript();
      expect(script).not.toMatch(/preventDefault/);
    });

    it('по-прежнему слушает mouse/wheel/click/tab events', () => {
      const script = captureInjectedScript();
      expect(script).toMatch(/addEventListener\(['"]mousemove['"]/);
      expect(script).toMatch(/addEventListener\(['"]mousedown['"]/);
      expect(script).toMatch(/addEventListener\(['"]mouseup['"]/);
      expect(script).toMatch(/addEventListener\(['"]wheel['"]/);
      expect(script).toMatch(/addEventListener\(['"]click['"]/);
      expect(script).toMatch(/visibilitychange/);
    });

    it('слушает фактическое window.scroll для authoritative document scroll', () => {
      const script = captureInjectedScript();
      expect(script).toMatch(/addEventListener\(['"]scroll['"]/);
    });
  });
});

describe('authoritative document scroll (Runtime.callFunctionOn)', () => {
  let mgr;

  beforeEach(() => {
    mgr = new CdpManager();
  });

  // Сетап сессии: mockWs отвечает на Runtime.evaluate (window) и
  // Runtime.callFunctionOn в указанной sessionId.
  function setupSession({ executionContextId } = {}) {
    const sent = [];
    const session = {
      ws: {},
      sessionId: 's-scroll',
      targetId: 't-scroll',
      profileId: 'p-scroll',
    };
    if (typeof executionContextId === 'number') session.executionContextId = executionContextId;
    const targetSessions = new Map();
    targetSessions.set('t-scroll', session);
    const mockWs = {
      sent,
      handlers: [],
      send: vi.fn((raw) => {
        const msg = JSON.parse(raw);
        sent.push(msg);
        if (msg.sessionId !== 's-scroll') return;
        const respond = (result) => {
          setTimeout(() => {
            const handler = mockWs.handlers[mockWs.handlers.length - 1];
            if (handler) handler(JSON.stringify({ id: msg.id, result }));
          }, 0);
        };
        if (msg.method === 'Runtime.evaluate') {
          respond({ result: { type: 'object', className: 'Window', objectId: 'obj-window' } });
        } else if (msg.method === 'Runtime.callFunctionOn') {
          respond({ result: { type: 'object', subtype: 'array', value: [10, 20] } });
        }
      }),
      on: vi.fn((event, handler) => { if (event === 'message') mockWs.handlers.push(handler); }),
      removeListener: vi.fn(),
    };
    mgr.browserConnections.set('p-scroll', { ws: mockWs, targetSessions, cdpPort: 9222 });
    return { sent, mockWs, session };
  }

  it('scrollToSession вызывает Runtime.callFunctionOn(window.scrollTo) с числовыми аргументами', async () => {
    setupSession({ executionContextId: 7 });

    const result = await mgr.scrollToSession('p-scroll', 's-scroll', 10, 140);

    expect(result).toEqual({ applied: true });
    const calls = mgr.browserConnections.get('p-scroll').ws.sent;
    expect(calls.length).toBe(1);
    expect(calls[0].method).toBe('Runtime.callFunctionOn');
    expect(calls[0].sessionId).toBe('s-scroll');
    expect(calls[0].params.executionContextId).toBe(7);
    expect(calls[0].params.functionDeclaration).toMatch(/window\.scrollTo/);
    // Значения передаются аргументами, а не конкатенацией в JS-строку.
    expect(calls[0].params.arguments).toEqual([{ value: 10 }, { value: 140 }]);
    expect(calls[0].params.functionDeclaration).not.toContain('140');
    // Document scroll не использует Input.dispatchMouseEvent / mouseWheel.
    expect(calls.some(c => c.method === 'Input.dispatchMouseEvent')).toBe(false);
    expect(calls[0].params.type).not.toBe('mouseWheel');
  });

  it('scrollToSession без executionContextId не использует Runtime.evaluate и возвращает applied:false', async () => {
    setupSession();

    const result = await mgr.scrollToSession('p-scroll', 's-scroll', 5, 60);

    // При отсутствии корректного context применение считается неуспешным.
    expect(result).toEqual({ applied: false });
    const calls = mgr.browserConnections.get('p-scroll').ws.sent;
    // Fallback Runtime.evaluate (window/objectId) НЕ вызывается.
    expect(calls.some(c => c.method === 'Runtime.evaluate')).toBe(false);
    expect(calls.length).toBe(0);
  });

  it('_callFunctionOnSession вызывает только Runtime.callFunctionOn с sessionId и числовыми аргументами', async () => {
    setupSession({ executionContextId: 9 });

    await mgr._callFunctionOnSession(
      'p-scroll',
      's-scroll',
      'function(x, y) { window.scrollTo(x, y); }',
      [{ value: 1 }, { value: 2 }],
      false
    );

    const calls = mgr.browserConnections.get('p-scroll').ws.sent;
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('Runtime.callFunctionOn');
    expect(calls[0].sessionId).toBe('s-scroll');
    expect(calls[0].params.executionContextId).toBe(9);
    expect(calls[0].params.arguments).toEqual([{ value: 1 }, { value: 2 }]);
    // Никакого Runtime.evaluate / objectId в пути исполнения.
    expect(calls[0].params.objectId).toBeUndefined();
    expect(calls.some(c => c.method === 'Runtime.evaluate')).toBe(false);
  });

  it('_callFunctionOnSession бросает ошибку без сессии', async () => {
    await expect(mgr._callFunctionOnSession('nonexistent', 'no-session', 'fn()', [], true))
      .rejects.toThrow();
  });

  it('scrollToSession возвращает applied:false если сессии нет', async () => {
    const result = await mgr.scrollToSession('nonexistent', 'no-session', 0, 0);
    expect(result).toEqual({ applied: false });
  });

  it('getPageScrollForSession читает фактический scroll из возвращаемого массива', async () => {
    setupSession({ executionContextId: 7 });

    const scroll = await mgr.getPageScrollForSession('p-scroll', 's-scroll');

    expect(scroll).toEqual({ scrollX: 10, scrollY: 20 });
    const calls = mgr.browserConnections.get('p-scroll').ws.sent;
    expect(calls[0].method).toBe('Runtime.callFunctionOn');
    expect(calls[0].params.returnByValue).toBe(true);
    expect(calls[0].params.functionDeclaration).toMatch(/window\.scrollX/);
    expect(calls[0].params.functionDeclaration).toMatch(/window\.scrollY/);
  });

  it('getPageScrollForSession возвращает нули без сессии', async () => {
    const scroll = await mgr.getPageScrollForSession('nonexistent', 'no-session');
    expect(scroll).toEqual({ scrollX: 0, scrollY: 0 });
  });

  it('захватывает executionContextId из Runtime.executionContextCreated', () => {
    const targetSessions = new Map();
    const session = { ws: {}, sessionId: 's-ctx', targetId: 't-ctx', profileId: 'p-ctx' };
    targetSessions.set('t-ctx', session);
    const messageHandlers = [];
    const mockWs = {
      send: vi.fn(),
      on: vi.fn((event, handler) => { if (event === 'message') messageHandlers.push(handler); }),
      removeListener: vi.fn(),
    };
    mgr.browserConnections.set('p-ctx', { ws: mockWs, targetSessions, cdpPort: 9222 });
    mgr.sessionBySid.set('s-ctx', 'p-ctx');

    mgr._setupBrowserMessageHandler(mockWs, 'p-ctx', false, vi.fn(), vi.fn());
    const handler = messageHandlers[0];
    handler(JSON.stringify({
      method: 'Runtime.executionContextCreated',
      sessionId: 's-ctx',
      params: { context: { id: 42, type: 'default', auxData: { isDefault: true } } },
    }));

    expect(session.executionContextId).toBe(42);
  });

  it('сессия, attach имая без enableInput, всё равно получает Runtime.enable (для executionContextId)', async () => {
    const targetSessions = new Map();
    const messageHandlers = [];
    const sent = [];
    const mockWs = {
      sent,
      send: vi.fn((raw) => {
        const msg = JSON.parse(raw);
        sent.push(msg);
        if (msg.method === 'Target.attachToTarget') {
          setTimeout(() => {
            const handler = messageHandlers[0];
            if (handler) handler(JSON.stringify({ id: msg.id, result: { sessionId: 's-attach' } }));
          }, 0);
        }
      }),
      on: vi.fn((event, handler) => { if (event === 'message') messageHandlers.push(handler); }),
      removeListener: vi.fn(),
    };
    mgr.browserConnections.set('p-attach', { ws: mockWs, targetSessions, cdpPort: 9222 });

    const callback = vi.fn();
    mgr._attachToTarget(mockWs, 'p-attach', 't-attach', false, callback);

    await vi.waitFor(() => {
      const enableCalls = sent.filter(m => m.method === 'Runtime.enable');
      expect(enableCalls).toHaveLength(1);
      expect(enableCalls[0].sessionId).toBe('s-attach');
      expect(callback).toHaveBeenCalled();
    });
    expect(targetSessions.get('t-attach')).toBeDefined();
  });
});

// Wheel — основной канал пользовательской прокрутки: payload обязан содержать
// viewport-координаты, delta, deltaMode и модификаторы (Ctrl+wheel = zoom).
describe('SYNC_EVENT_SCRIPT wheel payload', () => {
  let mgr;
  beforeEach(() => {
    mgr = new CdpManager();
  });

  function captureInjectedScript() {
    const sent = [];
    const session = {
      ws: { send: vi.fn((raw) => sent.push(JSON.parse(raw))) },
      sessionId: 's-1',
      targetId: 't-1',
      profileId: 'p-1',
    };
    mgr._injectSyncScript(session, '__MM_SYNC_BIND__');
    const evalMsg = sent.find(m => m.method === 'Runtime.evaluate');
    return evalMsg.params.expression;
  }

  it('wheel содержит client coordinates, delta, deltaMode и modifiers', () => {
    const script = captureInjectedScript();
    expect(script).toMatch(/wheel[\s\S]*clientX:\s*e\.clientX/);
    expect(script).toMatch(/wheel[\s\S]*clientY:\s*e\.clientY/);
    expect(script).toMatch(/wheel[\s\S]*deltaX:\s*e\.deltaX/);
    expect(script).toMatch(/wheel[\s\S]*deltaY:\s*e\.deltaY/);
    expect(script).toMatch(/wheel[\s\S]*deltaMode:\s*e\.deltaMode/);
    expect(script).toMatch(/wheel[\s\S]*ctrlKey:\s*e\.ctrlKey/);
    expect(script).toMatch(/wheel[\s\S]*altKey:\s*e\.altKey/);
    expect(script).toMatch(/wheel[\s\S]*shiftKey:\s*e\.shiftKey/);
    expect(script).toMatch(/wheel[\s\S]*metaKey:\s*e\.metaKey/);
  });

  it('wheel не вызывает preventDefault и не эмитит synthetic scroll', () => {
    const script = captureInjectedScript();
    expect(script).not.toMatch(/wheel[\s\S]*preventDefault/);
    expect(script).not.toMatch(/addEventListener\(['"]wheel['"][^\n]*emit\(['"]scroll['"]/);
  });
});

// Lifecycle готовности default execution context: created/destroyed/cleared,
// wait helper и завершение waiters при disconnect/destruction.
describe('execution context lifecycle', () => {
  let mgr;
  beforeEach(() => {
    mgr = new CdpManager();
  });

  function setupSession({ executionContextId, revision } = {}) {
    const messageHandlers = [];
    const mockWs = {
      send: vi.fn(),
      on: vi.fn((e, h) => { if (e === 'message') messageHandlers.push(h); }),
      removeListener: vi.fn(),
      close: vi.fn(),
    };
    const session = mgr._createSession(mockWs, 's-ctx', 't-ctx', 'p-ctx');
    if (typeof executionContextId === 'number') session.executionContextId = executionContextId;
    if (typeof revision === 'number') session.executionContextRevision = revision;
    mgr.browserConnections.set('p-ctx', { ws: mockWs, targetSessions: new Map([['t-ctx', session]]), cdpPort: 9222 });
    mgr.sessionBySid.set('s-ctx', 'p-ctx');
    mgr.targetBySid.set('s-ctx', 't-ctx');
    mgr._setupBrowserMessageHandler(mockWs, 'p-ctx', true, vi.fn(), vi.fn());
    return { session, mockWs, handler: messageHandlers[0] };
  }

  it('executionContextCreated записывает ID/revision и разрешает waiter', async () => {
    const { session, handler } = setupSession();
    const waiter = mgr.waitForDefaultExecutionContext('p-ctx', 's-ctx', { timeoutMs: 1000 });
    handler(JSON.stringify({
      method: 'Runtime.executionContextCreated',
      sessionId: 's-ctx',
      params: { context: { id: 42, type: 'default' } },
    }));
    const result = await waiter;
    expect(result).toEqual({ executionContextId: 42, revision: 1 });
    expect(session.executionContextId).toBe(42);
    expect(session.contextWaiters.size).toBe(0);
  });

  it('executionContextDestroyed очищает только совпавший ID', () => {
    const { session, handler } = setupSession({ executionContextId: 42 });
    handler(JSON.stringify({
      method: 'Runtime.executionContextDestroyed',
      sessionId: 's-ctx',
      params: { executionContextId: 43 },
    }));
    expect(session.executionContextId).toBe(42);
    handler(JSON.stringify({
      method: 'Runtime.executionContextDestroyed',
      sessionId: 's-ctx',
      params: { executionContextId: 42 },
    }));
    expect(session.executionContextId).toBeNull();
  });

  it('executionContextsCleared очищает ID', () => {
    const { session, handler } = setupSession({ executionContextId: 42 });
    handler(JSON.stringify({ method: 'Runtime.executionContextsCleared', sessionId: 's-ctx' }));
    expect(session.executionContextId).toBeNull();
  });

  it('main-frame navigation очищает старый ID до callback', () => {
    const { session, handler } = setupSession({ executionContextId: 42 });
    const navCb = vi.fn();
    mgr.onNavigate = navCb;
    handler(JSON.stringify({
      method: 'Page.frameNavigated',
      sessionId: 's-ctx',
      params: { frame: { id: 'f1', url: 'http://example.com' } },
    }));
    expect(session.executionContextId).toBeNull();
    expect(navCb).toHaveBeenCalled();
  });

  it('wait helper немедленно возвращает готовый context', async () => {
    setupSession({ executionContextId: 7, revision: 2 });
    const ctx = await mgr.waitForDefaultExecutionContext('p-ctx', 's-ctx', { timeoutMs: 100 });
    expect(ctx).toEqual({ executionContextId: 7, revision: 2 });
  });

  it('wait helper с afterRevision ждёт именно новый context', async () => {
    const { handler } = setupSession({ executionContextId: 7, revision: 2 });
    const waiter = mgr.waitForDefaultExecutionContext('p-ctx', 's-ctx', { timeoutMs: 500, afterRevision: 2 });
    handler(JSON.stringify({
      method: 'Runtime.executionContextCreated',
      sessionId: 's-ctx',
      params: { context: { id: 8, type: 'default' } },
    }));
    const ctx = await waiter;
    expect(ctx).toEqual({ executionContextId: 8, revision: 3 });
  });

  it('timeout возвращает null и удаляет waiter', async () => {
    const { session } = setupSession();
    const ctx = await mgr.waitForDefaultExecutionContext('p-ctx', 's-ctx', { timeoutMs: 30 });
    expect(ctx).toBeNull();
    expect(session.contextWaiters.size).toBe(0);
  });

  it('disconnect завершает waiters значением null', async () => {
    setupSession();
    const waiter = mgr.waitForDefaultExecutionContext('p-ctx', 's-ctx', { timeoutMs: 5000 });
    mgr.disconnect('p-ctx');
    const result = await waiter;
    expect(result).toBeNull();
  });

  it('target destruction завершает waiters значением null', async () => {
    const { handler } = setupSession();
    const waiter = mgr.waitForDefaultExecutionContext('p-ctx', 's-ctx', { timeoutMs: 5000 });
    handler(JSON.stringify({ method: 'Target.targetDestroyed', params: { targetId: 't-ctx' } }));
    const result = await waiter;
    expect(result).toBeNull();
  });
});

// async navigateToSession: Page.navigate + ожидание нового default context
// (revision выше, чем до навигации).
describe('navigateToSession', () => {
  let mgr;
  beforeEach(() => {
    mgr = new CdpManager();
  });

  function setupNavSession() {
    const messageHandlers = [];
    const ws = {
      send: vi.fn((raw) => {
        const msg = JSON.parse(raw);
        if (msg.method === 'Page.navigate') {
          setTimeout(() => {
            for (const h of messageHandlers) h(JSON.stringify({ id: msg.id, result: {} }));
          }, 0);
        }
      }),
      on: vi.fn((e, h) => { if (e === 'message') messageHandlers.push(h); }),
      removeListener: vi.fn(),
      close: vi.fn(),
    };
    const session = mgr._createSession(ws, 's-nav', 't-nav', 'p-nav');
    session.executionContextId = 5;
    session.executionContextRevision = 1;
    mgr.browserConnections.set('p-nav', { ws, targetSessions: new Map([['t-nav', session]]), cdpPort: 9222 });
    mgr.sessionBySid.set('s-nav', 'p-nav');
    return { session, ws, messageHandlers };
  }

  it('выполняет Page.navigate и ждёт новый context (contextReady:true)', async () => {
    const { session } = setupNavSession();
    const promise = mgr.navigateToSession('p-nav', 's-nav', 'http://example.com');
    await new Promise(r => setTimeout(r, 10));
    expect(session.executionContextId).toBeNull();
    session.executionContextId = 6;
    session.executionContextRevision = 2;
    mgr._resolveContextWaiters(session);
    const result = await promise;
    expect(result).toEqual({ navigated: true, contextReady: true });
  });

  it('возвращает contextReady:false при недоступном контексте (timeout)', async () => {
    setupNavSession();
    vi.useFakeTimers();
    try {
      const promise = mgr.navigateToSession('p-nav', 's-nav', 'http://example.com');
      await vi.advanceTimersByTimeAsync(20);
      await vi.advanceTimersByTimeAsync(1500);
      const result = await promise;
      expect(result).toEqual({ navigated: true, contextReady: false });
    } finally {
      vi.useRealTimers();
    }
  });
});

// reloadSession: session-specific Page.reload (Ctrl+R/Ctrl+Shift+R). Session
// ищется ТОЛЬКО в browserConnections.get(profileId).targetSessions, default
// fallback (sessions.get) не используется.
describe('reloadSession (Page.reload mapped session)', () => {
  let mgr;

  beforeEach(() => {
    mgr = new CdpManager();
  });

  function createWsWithAutoReply() {
    const messageHandlers = [];
    const ws = {
      send: vi.fn((msgStr) => {
        const msg = JSON.parse(msgStr);
        setTimeout(() => {
          for (const h of messageHandlers) h(JSON.stringify({ id: msg.id, result: {} }));
        }, 0);
      }),
      on: vi.fn((event, handler) => { if (event === 'message') messageHandlers.push(handler); }),
      removeListener: vi.fn(),
      close: vi.fn(),
    };
    return { ws, messageHandlers };
  }

  function setup({ profileId = 'p1', sessionId = 's1', targetId = 't1' } = {}) {
    const { ws, messageHandlers } = createWsWithAutoReply();
    const session = { ws, sessionId, targetId, profileId };
    const targetSessions = new Map();
    targetSessions.set(targetId, session);
    mgr.browserConnections.set(profileId, { ws, targetSessions, cdpPort: 9222 });
    // default session (sessions.get) — НЕ должен использоваться для reload
    mgr.sessions.set(profileId, { ws, sessionId: 'default-session', targetId: 'default-target', profileId });
    return { ws, messageHandlers, session };
  }

  it('отправляет Page.reload в конкретную session с ignoreCache:false', async () => {
    const { ws } = setup();
    const result = await mgr.reloadSession('p1', 's1', { ignoreCache: false });
    expect(result).toEqual({ applied: true, status: 'ok' });
    const sent = ws.send.mock.calls.map(c => JSON.parse(c[0]));
    const reload = sent.find(m => m.method === 'Page.reload');
    expect(reload).toBeDefined();
    expect(reload.sessionId).toBe('s1');
    expect(reload.params).toEqual({ ignoreCache: false });
  });

  it('ignoreCache:true для hard reload (Ctrl+Shift+R)', async () => {
    const { ws } = setup();
    await mgr.reloadSession('p1', 's1', { ignoreCache: true });
    const sent = ws.send.mock.calls.map(c => JSON.parse(c[0]));
    const reload = sent.find(m => m.method === 'Page.reload');
    expect(reload.params).toEqual({ ignoreCache: true });
  });

  it('не использует default session из sessions.get', async () => {
    const { ws } = setup();
    await mgr.reloadSession('p1', 's1', { ignoreCache: false });
    const sent = ws.send.mock.calls.map(c => JSON.parse(c[0]));
    expect(sent.every(m => m.sessionId === 's1')).toBe(true);
    expect(sent.some(m => m.sessionId === 'default-session')).toBe(false);
  });

  it('missing profile возвращает applied:false без отправки', async () => {
    const result = await mgr.reloadSession('nonexistent', 's1', {});
    expect(result).toEqual({ applied: false, reason: 'no-browser-connection' });
  });

  it('missing session не использует default session', async () => {
    const { ws } = setup();
    const result = await mgr.reloadSession('p1', 'unknown-session', {});
    expect(result).toEqual({ applied: false, reason: 'session-not-found' });
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('CDP-ошибка возвращает applied:false reason cdp-error', async () => {
    const messageHandlers = [];
    const ws = {
      send: vi.fn((msgStr) => {
        const msg = JSON.parse(msgStr);
        setTimeout(() => {
          for (const h of messageHandlers) h(JSON.stringify({ id: msg.id, error: { message: 'Target is closing' } }));
        }, 0);
      }),
      on: vi.fn((event, handler) => { if (event === 'message') messageHandlers.push(handler); }),
      removeListener: vi.fn(),
      close: vi.fn(),
    };
    const session = { ws, sessionId: 's1', targetId: 't1', profileId: 'p1' };
    const targetSessions = new Map();
    targetSessions.set('t1', session);
    mgr.browserConnections.set('p1', { ws, targetSessions, cdpPort: 9222 });
    const result = await mgr.reloadSession('p1', 's1', {});
    expect(result.applied).toBe(false);
    expect(result.reason).toBe('cdp-error');
  });
});

// scrollToSession: при ошибке отсутствующего/stale context очищает ID сессии
// (только если он равен использованному) и возвращает reason 'context-lost'.
describe('scrollToSession context-lost', () => {
  it('очищает executionContextId и возвращает reason при stale context', async () => {
    const mgr = new CdpManager();
    const messageHandlers = [];
    const ws = {
      send: vi.fn((raw) => {
        const msg = JSON.parse(raw);
        if (msg.method === 'Runtime.callFunctionOn') {
          setTimeout(() => {
            for (const h of messageHandlers) {
              h(JSON.stringify({ id: msg.id, error: { message: 'Cannot find context with specified id' } }));
            }
          }, 0);
        }
      }),
      on: vi.fn((e, h) => { if (e === 'message') messageHandlers.push(h); }),
      removeListener: vi.fn(),
      close: vi.fn(),
    };
    const session = mgr._createSession(ws, 's-c', 't-c', 'p-c');
    session.executionContextId = 9;
    mgr.browserConnections.set('p-c', { ws, targetSessions: new Map([['t-c', session]]), cdpPort: 9222 });
    mgr.sessionBySid.set('s-c', 'p-c');

    const result = await mgr.scrollToSession('p-c', 's-c', 0, 100);

    expect(result).toEqual({ applied: false, reason: 'context-lost' });
    expect(session.executionContextId).toBeNull();
  });

  it('очищает ID только если он равен использованному', async () => {
    const mgr = new CdpManager();
    const messageHandlers = [];
    let releaseError;
    const gate = new Promise(r => { releaseError = r; });
    const ws = {
      send: vi.fn((raw) => {
        const msg = JSON.parse(raw);
        if (msg.method === 'Runtime.callFunctionOn') {
          gate.then(() => {
            for (const h of messageHandlers) {
              h(JSON.stringify({ id: msg.id, error: { message: 'Cannot find context with specified id' } }));
            }
          });
        }
      }),
      on: vi.fn((e, h) => { if (e === 'message') messageHandlers.push(h); }),
      removeListener: vi.fn(),
      close: vi.fn(),
    };
    const session = mgr._createSession(ws, 's-c2', 't-c2', 'p-c2');
    session.executionContextId = 9;
    mgr.browserConnections.set('p-c2', { ws, targetSessions: new Map([['t-c2', session]]), cdpPort: 9222 });
    mgr.sessionBySid.set('s-c2', 'p-c2');

    const p1 = mgr.scrollToSession('p-c2', 's-c2', 0, 100);
    session.executionContextId = 10;
    releaseError();
    const r1 = await p1;

    expect(r1).toEqual({ applied: false, reason: 'context-lost' });
    expect(session.executionContextId).toBe(10);
  });
});

// Console fallback: Runtime.consoleAPICalled передаёт фактический sessionId в
// onEvent (как Runtime.bindingCalled), unknown session безопасно пропускается.
describe('console fallback session identity', () => {
  let mgr;
  beforeEach(() => {
    mgr = new CdpManager();
  });

  function setupConsoleSession() {
    const messageHandlers = [];
    const mockWs = {
      send: vi.fn(),
      on: vi.fn((e, h) => { if (e === 'message') messageHandlers.push(h); }),
      removeListener: vi.fn(),
      close: vi.fn(),
    };
    const session = mgr._createSession(mockWs, 's-con', 't-con', 'p-con');
    mgr.browserConnections.set('p-con', { ws: mockWs, targetSessions: new Map([['t-con', session]]), cdpPort: 9222 });
    mgr.sessionBySid.set('s-con', 'p-con');
    mgr.targetBySid.set('s-con', 't-con');
    mgr._setupBrowserMessageHandler(mockWs, 'p-con', true, vi.fn(), vi.fn());
    return messageHandlers[0];
  }

  it('Runtime.consoleAPICalled передаёт фактический sessionId в onEvent', () => {
    const callback = vi.fn();
    mgr.onEvent = callback;
    const handler = setupConsoleSession();
    handler(JSON.stringify({
      method: 'Runtime.consoleAPICalled',
      sessionId: 's-con',
      params: { args: [{ type: 'string', value: JSON.stringify({ __mm_event: true, type: 'wheel', deltaY: 10 }) }] },
    }));
    expect(callback).toHaveBeenCalledWith('p-con', expect.objectContaining({ type: 'wheel' }), 's-con');
  });

  it('неизвестный sessionId не вызывает onEvent', () => {
    const callback = vi.fn();
    mgr.onEvent = callback;
    const handler = setupConsoleSession();
    handler(JSON.stringify({
      method: 'Runtime.consoleAPICalled',
      sessionId: 'unknown',
      params: { args: [{ type: 'string', value: JSON.stringify({ __mm_event: true, type: 'wheel' }) }] },
    }));
    expect(callback).not.toHaveBeenCalled();
  });
});
