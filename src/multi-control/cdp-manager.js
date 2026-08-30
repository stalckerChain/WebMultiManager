const WebSocket = require('ws');
const { logger } = require('../logger');
const cdp = require('../cdp/client');

const SYNC_EVENT_SCRIPT = `
(function() {
  if (window.__MM_SYNC_ACTIVE__) return;
  window.__MM_SYNC_ACTIVE__ = true;

  var HAS_BINDING = typeof window['__MM_SYNC_BIND__'] === 'function';

  function SEND(data) {
    if (typeof window['__MM_SYNC_BIND__'] === 'function') {
      window['__MM_SYNC_BIND__'](data);
    } else {
      console.log(data);
    }
  }

  var _buf = null, _timer = null, THROTTLE = 16;
  var _scrollBuf = null, _scrollTimer = null;
  function send(msg) { SEND(JSON.stringify(msg)); }
  function flush() { var b = _buf; _buf = null; _timer = null; if (b) send(b); }
  function flushScroll() { var b = _scrollBuf; _scrollBuf = null; _scrollTimer = null; if (b) send(b); }
  function emit(type, data) {
    var msg = Object.assign({ __mm_event: true, type: type }, data);
    if (type === 'mouseMove') {
      _buf = msg; if (!_timer) _timer = setTimeout(flush, THROTTLE);
    } else if (type === 'scroll') {
      // Частые scroll-события коалесцируются до последнего абсолютного состояния.
      _scrollBuf = msg; if (!_scrollTimer) _scrollTimer = setTimeout(flushScroll, THROTTLE);
    } else {
      if (_timer) { clearTimeout(_timer); _timer = null; _buf = null; }
      flushScroll();
      send(msg);
    }
  }

  document.addEventListener('mousemove', function(e) { emit('mouseMove', { x: e.pageX, y: e.pageY, clientX: e.clientX, clientY: e.clientY, scrollX: window.scrollX, scrollY: window.scrollY }); }, true);
  document.addEventListener('mousedown', function(e) { emit('mouseDown', { x: e.pageX, y: e.pageY, clientX: e.clientX, clientY: e.clientY, button: e.button, clickCount: e.detail || 1, scrollX: window.scrollX, scrollY: window.scrollY }); }, true);
  document.addEventListener('mouseup', function(e) { emit('mouseUp', { x: e.pageX, y: e.pageY, clientX: e.clientX, clientY: e.clientY, button: e.button, scrollX: window.scrollX, scrollY: window.scrollY }); }, true);
  // Wheel — основной способ пользовательской прокрутки. Помимо координат и delta
  // несёт deltaMode и модификаторы (Ctrl+wheel = zoom). window.scrollX/scrollY в
  // обработчике wheel ещё не отражают новую прокрутку — они диагностические;
  // authoritative document scroll формируется отдельным событием window.scroll.
  document.addEventListener('wheel', function(e) { emit('wheel', { x: e.pageX, y: e.pageY, clientX: e.clientX, clientY: e.clientY, deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey, metaKey: e.metaKey, scrollX: window.scrollX, scrollY: window.scrollY }); }, true);
  window.addEventListener('scroll', function() { emit('scroll', { scrollX: window.scrollX, scrollY: window.scrollY }); }, true);
  document.addEventListener('click', function(e) {
    emit('click', { x: e.pageX, y: e.pageY, clientX: e.clientX, clientY: e.clientY, button: e.button, clickCount: e.detail || 1, scrollX: window.scrollX, scrollY: window.scrollY });
  }, true);
  document.addEventListener('visibilitychange', function() { if (!document.hidden) { emit('tabActivated', {}); } });
})();
`;

class CdpManager {
  constructor() {
    this.sessions = new Map();
    this.onEvent = null;
    this.onNavigate = null;
    this.onNewTab = null;
    this.onTabDestroyed = null;
    this.onTabActivated = null;
    this.onTabAttached = null;

    this.browserConnections = new Map();
    this.sessionBySid = new Map();
    this.targetBySid = new Map();
  }

  async _discoverWsUrl(cdpPort) {
    return cdp.discoverWsUrl(cdpPort);
  }

  async connect(profileId, cdpPort, opts = {}) {
    if (this.sessions.has(profileId)) {
      this.disconnect(profileId);
    }

    const { enableInput = true } = opts;
    const wsUrl = await this._discoverWsUrl(cdpPort);

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { handshakeTimeout: 5000 });
      let connected = false;

      ws.on('open', () => {
        connected = true;

        this.browserConnections.set(profileId, {
          ws,
          targetSessions: new Map(),
          cdpPort,
        });

        this._setupBrowserMessageHandler(ws, profileId, enableInput, resolve, reject);
      });

      ws.on('error', (err) => {
        if (!connected) {
          reject(err);
        }
      });

      ws.on('close', () => {
        this._cleanupBrowserConnection(profileId);
      });

      setTimeout(() => {
        if (!connected) {
          ws.close();
          reject(new Error('CDP connection timeout'));
        }
      }, 5000);
    });
  }

  _setupBrowserMessageHandler(ws, profileId, enableInput, resolve, reject) {
    const getTargetsId = Math.floor(Math.random() * 1e9);
    let firstSessionResolved = false;

    ws.send(JSON.stringify({
      id: getTargetsId,
      method: 'Target.getTargets',
    }));

    ws.send(JSON.stringify({
      method: 'Target.setAutoAttach',
      params: { autoAttach: true, flatten: true, waitForDebuggerOnStart: false },
    }));

    const handler = (raw) => {
      try {
        const msg = JSON.parse(raw);

        if (msg.id === getTargetsId && msg.result) {
          const pages = (msg.result.targetInfos || []).filter(
            t => t.type === 'page' && !t.url.startsWith('devtools://')
          );

          if (pages.length === 0) {
            ws.removeListener('message', handler);
            ws.close();
            reject(new Error('No page targets found'));
            return;
          }

          this._attachToTarget(ws, profileId, pages[0].targetId, enableInput, (session) => {
            firstSessionResolved = true;
            resolve(session);
          });
        }

        if (msg.method === 'Target.attachedToTarget') {
          const { sessionId: newSid, targetInfo } = msg.params;
          if (targetInfo.type !== 'page') return;
          if (this.sessionBySid.has(newSid)) return;

          logger.info({
            profileId,
            targetId: targetInfo.targetId,
            url: targetInfo.url,
            sessionId: newSid,
          }, 'CDP: AUTO-ATTACHED to new target');

          const newSession = this._createSession(ws, newSid, targetInfo.targetId, profileId);

          this.sessionBySid.set(newSid, profileId);
          this.targetBySid.set(newSid, targetInfo.targetId);
          const bc = this.browserConnections.get(profileId);
          if (bc) bc.targetSessions.set(targetInfo.targetId, newSession);

          if (!this.sessions.has(profileId)) {
            this.sessions.set(profileId, newSession);
          }

          if (!firstSessionResolved) {
            firstSessionResolved = true;
            resolve(newSession);
          }

          // Runtime.enable для ВСЕХ сессий: без него не приходит
          // Runtime.executionContextCreated, и не будет executionContextId,
          // который нужен Runtime.callFunctionOn (authoritative document scroll).
          this._send(newSession, 'Runtime.enable', {});

          if (enableInput) {
            this._enableInput(newSession);
          }

          if (this.onNewTab) {
            this.onNewTab(profileId, targetInfo, newSession);
          }
          if (this.onTabAttached) {
            this.onTabAttached(profileId, targetInfo, newSession);
          }
        }

        if (msg.method === 'Target.targetDestroyed') {
          const { targetId } = msg.params;
          const bc = this.browserConnections.get(profileId);
          if (bc) {
            const deadSession = bc.targetSessions.get(targetId);
            if (deadSession) {
              this._rejectContextWaiters(deadSession);
              this.sessionBySid.delete(deadSession.sessionId);
              this.targetBySid.delete(deadSession.sessionId);
              bc.targetSessions.delete(targetId);
              logger.info({ profileId, targetId }, 'CDP: target destroyed, cleaned up');

              if (this.sessions.get(profileId)?.targetId === targetId) {
                const remaining = bc.targetSessions.values().next().value;
                if (remaining) {
                  this.sessions.set(profileId, remaining);
                  logger.info({ profileId, newTargetId: remaining.targetId }, 'CDP: updated default session to surviving target');
                } else {
                  this.sessions.delete(profileId);
                }
              }

              if (this.onTabDestroyed) {
                logger.info({ profileId, targetId }, 'CDP: Target.targetDestroyed, calling onTabDestroyed');
                this.onTabDestroyed(profileId, targetId);
              }
            }
          }
        }

        if (msg.method === 'Page.frameNavigated' && msg.params?.frame && !msg.params.frame.parentId) {
          const navSid = msg.sessionId;
          const navProfileId = this.sessionBySid.get(navSid);
          const navUrl = msg.params.frame.url;
          if (navProfileId && enableInput) {
            logger.info({ profileId: navProfileId, frameId: msg.params.frame.id, url: navUrl }, 'CDP: frame navigated, re-adding binding');
            const bc = this.browserConnections.get(navProfileId);
            if (bc) {
              for (const [, s] of bc.targetSessions) {
                if (s.sessionId === navSid) {
                  // Main-frame navigation: старый context недействителен до
                  // появления нового default context. Revision сохраняется.
                  s.executionContextId = null;
                  this._reAddBinding(s);
                  break;
                }
              }
            }
            if (this.onNavigate) {
              this.onNavigate(navProfileId, navUrl, navSid);
            }
          }
        }

        if (msg.method === 'Runtime.bindingCalled') {
          const eventProfileId = this.sessionBySid.get(msg.sessionId);
          if (eventProfileId && this.onEvent) {
            const bp = msg.params?.payload ?? msg.payload;
            if (bp) {
              try {
                const event = JSON.parse(bp);
                if (event.__mm_event) {
                  this.onEvent(eventProfileId, event, msg.sessionId);
                }
              } catch (err) {
                logger.debug({ error: err.message }, 'CDP: ошибка парсинга sync event');
              }
            }
          }
        }

        // Target.targetInfoChanged приходит при изменении URL/title и НЕ является
        // доказательством активации вкладки. Активация обрабатывается только
        // реальным focus/activation событием (binding 'tabActivated').
        if (msg.method === 'Target.targetInfoChanged') {
          // намеренно игнорируем
        }

        if (msg.method === 'Target.targetCreated') {
          const { targetInfo } = msg.params;
          if (targetInfo.type !== 'page') return;
          const bc = this.browserConnections.get(profileId);
          if (!bc) return;
          if (bc.targetSessions.has(targetInfo.targetId)) return;

          logger.info({
            profileId,
            targetId: targetInfo.targetId,
            url: targetInfo.url,
          }, 'CDP: TARGET CREATED — auto-attaching');

          this._attachToTarget(ws, profileId, targetInfo.targetId, enableInput, (session) => {
            if (this.onNewTab) {
              this.onNewTab(profileId, targetInfo, session);
            }
          });
          return;
        }

        if (msg.method === 'Runtime.consoleAPICalled') {
          const consoleProfileId = this.sessionBySid.get(msg.sessionId);
          if (consoleProfileId && this.onEvent) {
            const args = msg.params?.args;
            if (args && args.length > 0 && args[0].type === 'string') {
              try {
                const event = JSON.parse(args[0].value);
                if (event.__mm_event) {
                  // sessionId обязателен: API разрешает master-target только через
                  // targetBySid.get(sessionId). Unknown session → event пропускается.
                  this.onEvent(consoleProfileId, event, msg.sessionId);
                }
              } catch (err) {
                logger.debug({ error: err.message }, 'CDP: ошибка парсинга console event');
              }
            }
          }
        }

        // Захват идентификатора default execution context сессии: используется для
        // Runtime.callFunctionOn (window.scrollTo) без конкатенации значений в JS-строку.
        if (msg.method === 'Runtime.executionContextCreated') {
          const ctxProfileId = this.sessionBySid.get(msg.sessionId);
          const ctx = msg.params?.context;
          if (ctxProfileId && ctx && (ctx.type === 'default' || ctx.auxData?.isDefault === true)) {
            const bc = this.browserConnections.get(ctxProfileId);
            if (bc) {
              for (const [, s] of bc.targetSessions) {
                if (s.sessionId === msg.sessionId) {
                  s.executionContextId = ctx.id;
                  s.executionContextRevision = (s.executionContextRevision || 0) + 1;
                  this._resolveContextWaiters(s);
                  break;
                }
              }
            }
          }
        }

        // Уничтожение контекста: stale executionContextId очищается, но waiters НЕ
        // разрешаются — они дожидаются нового default context.
        if (msg.method === 'Runtime.executionContextDestroyed') {
          const destroyedProfileId = this.sessionBySid.get(msg.sessionId);
          const destroyedId = msg.params?.executionContextId;
          if (destroyedProfileId && typeof destroyedId === 'number') {
            const bc = this.browserConnections.get(destroyedProfileId);
            if (bc) {
              for (const [, s] of bc.targetSessions) {
                if (s.sessionId === msg.sessionId) {
                  if (s.executionContextId === destroyedId) {
                    s.executionContextId = null;
                  }
                  break;
                }
              }
            }
          }
        }

        // Полная очистка контекстов (навигация/вкладка): ID сбрасывается, waiters
        // НЕ разрешаются — они дожидаются нового default context.
        if (msg.method === 'Runtime.executionContextsCleared') {
          const clearedProfileId = this.sessionBySid.get(msg.sessionId);
          if (clearedProfileId) {
            const bc = this.browserConnections.get(clearedProfileId);
            if (bc) {
              for (const [, s] of bc.targetSessions) {
                if (s.sessionId === msg.sessionId) {
                  s.executionContextId = null;
                  break;
                }
              }
            }
          }
        }

        if (!firstSessionResolved) return;

        if (msg.method === 'Runtime.exceptionThrown') {
          const excProfileId = this.sessionBySid.get(msg.sessionId);
          if (excProfileId) {
            logger.error({ profileId: excProfileId, details: msg.params?.exceptionDetails?.text }, 'CDP: exception in page');
          }
        }
      } catch (err) {
        logger.debug({ error: err.message }, 'CDP: ошибка обработки сообщения');
      }
    };

    ws.on('message', handler);
  }

  _attachToTarget(ws, profileId, targetId, enableInput, callback) {
    const attachId = Math.floor(Math.random() * 1e9);
    ws.send(JSON.stringify({
      id: attachId,
      method: 'Target.attachToTarget',
      params: { targetId, flatten: true },
    }));

    const handler = (raw) => {
      try {
        const msg = JSON.parse(raw);
        if (msg.id === attachId) {
          ws.removeListener('message', handler);
          if (msg.error) {
            logger.error({ profileId, targetId, error: msg.error.message }, 'CDP: attachToTarget failed');
            return;
          }
          const sessionId = msg.result.sessionId;

          const bc = this.browserConnections.get(profileId);

          if (this.sessionBySid.has(sessionId)) {
            logger.info({ targetId, sessionId }, 'CDP: attachToTarget skipped — already attached via auto-attach');
            return;
          }

          const session = this._createSession(ws, sessionId, targetId, profileId);

          this.sessionBySid.set(sessionId, profileId);
          this.targetBySid.set(sessionId, targetId);
          this.sessions.set(profileId, session);

          if (bc) bc.targetSessions.set(targetId, session);

          this._send(session, 'Runtime.enable', {});

          if (enableInput) {
            this._enableInput(session);
          }

          callback(session);
        }
      } catch (err) {
        logger.debug({ profileId, targetId, error: err.message }, 'CDP: ошибка обработки attachToTarget');
      }
    };
    ws.on('message', handler);
  }

  _enableInput(session) {
    this._send(session, 'Runtime.enable', {});
    this._send(session, 'Page.enable', {});

    const bindingId = `__MM_SYNC_BIND__`;
    logger.info({
      profileId: session.profileId,
      bindingId,
      sessionId: session.sessionId,
      targetId: session.targetId,
    }, 'CDP: ENABLE INPUT — starting setup');

    this._addBinding(session, bindingId);
    this._injectSyncScript(session, bindingId);
    this._testBinding(session, bindingId);
  }

  _addBinding(session, bindingId) {
    const addBindingId = Math.floor(Math.random() * 1e9);
    session.ws.send(JSON.stringify({
      id: addBindingId,
      method: 'Runtime.addBinding',
      sessionId: session.sessionId,
      params: { name: bindingId },
    }));
  }

  _injectSyncScript(session, bindingId) {
    const script = SYNC_EVENT_SCRIPT.replace(/__MM_SYNC_BIND__/g, bindingId);

    const addScriptId = Math.floor(Math.random() * 1e9);
    session.ws.send(JSON.stringify({
      id: addScriptId,
      method: 'Page.addScriptToEvaluateOnNewDocument',
      sessionId: session.sessionId,
      params: { source: script },
    }));

    const evalId = Math.floor(Math.random() * 1e9);
    session.ws.send(JSON.stringify({
      id: evalId,
      method: 'Runtime.evaluate',
      sessionId: session.sessionId,
      params: { expression: script },
    }));
  }

  _testBinding(session, bindingId) {
    const testId = Math.floor(Math.random() * 1e9);
    session.ws.send(JSON.stringify({
      id: testId,
      method: 'Runtime.evaluate',
      sessionId: session.sessionId,
      params: {
        expression: `(function() { try { window['${bindingId}'](JSON.stringify({__mm_event:true,type:'test',x:0,y:0})); return 'binding_ok'; } catch(e) { return 'binding_error:' + e.message; } })()`,
        returnByValue: true,
      },
    }));
  }

  _reAddBinding(session) {
    const bindingId = `__MM_SYNC_BIND__`;
    this._addBinding(session, bindingId);
    this._injectSyncScript(session, bindingId);
    this._testBinding(session, bindingId);
    logger.info({ profileId: session.profileId, sessionId: session.sessionId }, 'CDP: re-added binding after navigation');
  }

  _send(session, method, params) {
    const id = Math.floor(Math.random() * 1e9);
    session.ws.send(JSON.stringify({
      id,
      sessionId: session.sessionId,
      method,
      params,
    }));
  }

  _sendAndWait(ws, method, params, sessionId) {
    return cdp.call(ws, method, params, { sessionId, timeout: 10000 });
  }

  async activateAndFocusTarget(profileId, targetId) {
    const bc = this.browserConnections.get(profileId);
    if (!bc) {
      logger.warn({ profileId, targetId }, 'CDP: activateAndFocusTarget — no browser connection');
      return;
    }

    try {
      await this._sendAndWait(bc.ws, 'Target.activateTarget', { targetId });
      logger.info({ profileId, targetId }, 'CDP: activateTarget done');

      const session = bc.targetSessions.get(targetId);
      if (session) {
        await this._sendAndWait(bc.ws, 'Page.bringToFront', {}, session.sessionId);
        logger.info({ profileId, targetId }, 'CDP: Page.bringToFront done');

        await this._sendAndWait(bc.ws, 'DOM.enable', {}, session.sessionId);
        await this._sendAndWait(bc.ws, 'DOM.focus', { nodeId: 1 }, session.sessionId);
        logger.info({ profileId, targetId }, 'CDP: DOM.focus done');

        await this._sendAndWait(bc.ws, 'Runtime.evaluate', {
          expression: 'document.body && document.body.focus()',
        }, session.sessionId);
      }
    } catch (err) {
      logger.error({ profileId, targetId, error: err.message }, 'CDP: activateAndFocusTarget failed');
    }
  }

  dispatchMouseEvent(profileId, type, params) {
    const session = this.sessions.get(profileId);
    if (!session) {
      logger.warn({ profileId, type }, 'CDP: dispatchMouseEvent — no session');
      return;
    }
    const cdpParams = { type, ...params };
    if (type === 'mousePressed' || type === 'mouseReleased') {
      if (!cdpParams.clickCount || cdpParams.clickCount < 1) cdpParams.clickCount = 1;
    }
    this._send(session, 'Input.dispatchMouseEvent', cdpParams);
  }

  dispatchKeyEvent(profileId, type, params) {
    const session = this.sessions.get(profileId);
    if (!session) return;
    this._send(session, 'Input.dispatchKeyEvent', { type, ...params });
  }

  insertText(profileId, text) {
    const session = this.sessions.get(profileId);
    if (!session) return;
    this._send(session, 'Input.insertText', { text });
  }

  setWindowTitle(profileId, title) {
    const session = this.sessions.get(profileId);
    if (!session) return;
    this._send(session, 'Runtime.evaluate', {
      expression: `document.title = ${JSON.stringify(title)}`,
    });
  }

  async getPageScroll(profileId) {
    const session = this.sessions.get(profileId);
    if (!session) return { scrollX: 0, scrollY: 0 };

    return new Promise((resolve) => {
      const id = Math.floor(Math.random() * 1e9);
      const timeout = setTimeout(() => resolve({ scrollX: 0, scrollY: 0 }), 2000);

      const handler = (raw) => {
        try {
          const msg = JSON.parse(raw);
          if (msg.id === id) {
            clearTimeout(timeout);
            session.ws.removeListener('message', handler);
            const val = msg.result?.result?.value;
            if (typeof val === 'string') {
              const parts = val.split(',');
              resolve({ scrollX: parseInt(parts[0]) || 0, scrollY: parseInt(parts[1]) || 0 });
            } else {
              resolve({ scrollX: 0, scrollY: 0 });
            }
          }
        } catch (err) {
          logger.debug({ profileId, error: err.message }, 'CDP: ошибка парсинга scroll');
        }
      };
      session.ws.on('message', handler);
      this._send(session, 'Runtime.evaluate', {
        expression: 'String(window.scrollX) + "," + String(window.scrollY)',
      });
    });
  }

  _findSessionBySessionId(profileId, sessionId) {
    const bc = this.browserConnections.get(profileId);
    if (!bc) return null;
    for (const [, s] of bc.targetSessions) {
      if (s.sessionId === sessionId) return s;
    }
    return null;
  }

  // Единое создание сессии: все пути (auto-attach, _attachToTarget,
  // attachToExistingTarget) заводят context lifecycle-поля.
  _createSession(ws, sessionId, targetId, profileId) {
    return {
      ws,
      sessionId,
      targetId,
      profileId,
      executionContextId: null,
      executionContextRevision: 0,
      contextWaiters: new Set(),
    };
  }

  _resolveContextWaiters(session) {
    if (!session || !session.contextWaiters) return;
    const waiters = Array.from(session.contextWaiters);
    session.contextWaiters.clear();
    for (const waiter of waiters) {
      waiter({ executionContextId: session.executionContextId, revision: session.executionContextRevision });
    }
  }

  // Waiters завершаются null при disconnect / target destruction / stop.
  _rejectContextWaiters(session) {
    if (!session || !session.contextWaiters) return;
    const waiters = Array.from(session.contextWaiters);
    session.contextWaiters.clear();
    for (const waiter of waiters) {
      waiter(null);
    }
  }

  /**
   * Дождаться готового default execution context сессии.
   *
   * - Немедленно возвращает контекст, если ID числовой и revision больше
   *   `afterRevision` (либо `afterRevision` не передан).
   * - Иначе регистрирует waiter и возвращает {executionContextId, revision} при
   *   появлении нового default context, либо null по timeout.
   * - Waiter удаляется по resolve/timeout. При disconnect/destruction/stop все
   *   waiters завершаются null.
   */
  async waitForDefaultExecutionContext(profileId, sessionId, options = {}) {
    const { timeoutMs = 1000, afterRevision } = options;
    const session = this._findSessionBySessionId(profileId, sessionId);
    if (!session) return null;
    // Сессии, созданные вне _createSession (тесты, legacy), получают lifecycle-поля.
    if (!session.contextWaiters) session.contextWaiters = new Set();
    if (typeof session.executionContextId !== 'number') session.executionContextId = null;
    if (typeof session.executionContextRevision !== 'number') session.executionContextRevision = 0;

    const ready = () => {
      if (typeof session.executionContextId !== 'number') return null;
      if (afterRevision !== undefined && (session.executionContextRevision || 0) <= afterRevision) return null;
      return {
        executionContextId: session.executionContextId,
        revision: session.executionContextRevision,
      };
    };

    const immediate = ready();
    if (immediate) return immediate;

    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        session.contextWaiters.delete(waiter);
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      const waiter = (value) => finish(value);
      session.contextWaiters.add(waiter);
    });
  }

  // Выполнение функции в конкретной slave-сессии через Runtime.callFunctionOn.
  // Значения передаются аргументами (числовыми), а не конкатенацией в JS-строку.
  // Единственный разрешённый путь — executionContextId сессии (захватывается из
  // Runtime.executionContextCreated после Runtime.enable). Fallback на
  // Runtime.evaluate (получение window/objectId) НЕ используется: при отсутствии
  // корректного context применение считается неуспешным (controller увеличивает
  // диагностический счётчик discard).
  async _callFunctionOnSession(profileId, sessionId, functionDeclaration, args, returnByValue) {
    const bc = this.browserConnections.get(profileId);
    const session = this._findSessionBySessionId(profileId, sessionId);
    if (!bc || !session) {
      throw new Error('CDP: сессия не найдена');
    }
    if (typeof session.executionContextId !== 'number') {
      throw new Error('CDP: execution context сессии недоступен');
    }
    return this._sendAndWait(bc.ws, 'Runtime.callFunctionOn', {
      functionDeclaration,
      arguments: args,
      executionContextId: session.executionContextId,
      returnByValue: !!returnByValue,
    }, session.sessionId);
  }

  async scrollToSession(profileId, sessionId, scrollX, scrollY) {
    const session = this._findSessionBySessionId(profileId, sessionId);
    const usedContextId = session ? session.executionContextId : null;
    try {
      await this._callFunctionOnSession(
        profileId,
        sessionId,
        'function(x, y) { window.scrollTo(x, y); }',
        [{ value: scrollX }, { value: scrollY }],
        false
      );
      return { applied: true };
    } catch (err) {
      if (this._isContextLostError(err)) {
        const s = this._findSessionBySessionId(profileId, sessionId);
        if (s && s.executionContextId === usedContextId) {
          s.executionContextId = null;
        }
        logger.debug({ profileId, sessionId, error: err.message }, 'CDP: scroll context lost, scheduling retry');
        return { applied: false, reason: 'context-lost' };
      }
      logger.debug({ profileId, sessionId, error: err.message }, 'CDP: ошибка применения scroll');
      return { applied: false };
    }
  }

  _isContextLostError(err) {
    const msg = (err && err.message) || '';
    return /cannot find context with specified id|execution context was destroyed|execution context is not available|context was destroyed|inspected target navigated or closed/i.test(msg);
  }

  async getPageScrollForSession(profileId, sessionId) {
    try {
      const res = await this._callFunctionOnSession(
        profileId,
        sessionId,
        'function() { return [window.scrollX, window.scrollY]; }',
        [],
        true
      );
      const val = res?.result?.value;
      if (Array.isArray(val)) {
        return { scrollX: val[0] || 0, scrollY: val[1] || 0 };
      }
      return { scrollX: 0, scrollY: 0 };
    } catch (err) {
      logger.debug({ profileId, sessionId, error: err.message }, 'CDP: ошибка чтения scroll сессии');
      return { scrollX: 0, scrollY: 0 };
    }
  }

  navigateTo(profileId, url) {
    const session = this.sessions.get(profileId);
    if (!session) return;
    logger.info({ profileId, url }, 'CDP: navigating');
    this._send(session, 'Page.navigate', { url });
  }

  async createTab(profileId, url) {
    const bc = this.browserConnections.get(profileId);
    if (!bc) {
      logger.error({ profileId }, 'CDP: createTab failed — no browser connection');
      return null;
    }

    logger.info({ profileId, url }, 'CDP: createTab called');

    return new Promise((resolve) => {
      const id = Math.floor(Math.random() * 1e9);
      const timeout = setTimeout(() => {
        logger.warn({ profileId, id }, 'CDP: createTarget timed out');
        bc.ws.removeListener('message', handler);
        resolve(null);
      }, 5000);

      const params = { url: url || 'about:blank' };
      bc.ws.send(JSON.stringify({ id, method: 'Target.createTarget', params }));

      const handler = (raw) => {
        try {
          const msg = JSON.parse(raw);
          if (msg.id === id) {
            clearTimeout(timeout);
            bc.ws.removeListener('message', handler);
            if (msg.error) {
              logger.error({ profileId, error: msg.error.message }, 'CDP: createTarget failed');
              resolve(null);
              return;
            }
            const targetId = msg.result.targetId;
            logger.info({ profileId, targetId, url }, 'CDP: created new tab');
            resolve(targetId);
          }
        } catch (err) {
          logger.debug({ profileId, error: err.message }, 'CDP: ошибка парсинга createTarget');
        }
      };
      bc.ws.on('message', handler);
    });
  }

  async navigateToSession(profileId, sessionId, url) {
    const bc = this.browserConnections.get(profileId);
    if (!bc) return { navigated: false, contextReady: false };
    const session = this._findSessionBySessionId(profileId, sessionId);
    if (!session) return { navigated: false, contextReady: false };
    const beforeRevision = session.executionContextRevision || 0;
    logger.info({ profileId, sessionId, url }, 'CDP: navigating session');
    try {
      await this._sendAndWait(bc.ws, 'Page.navigate', { url }, session.sessionId);
    } catch (err) {
      logger.error({ profileId, sessionId, error: err.message }, 'CDP: navigation failed');
      return { navigated: false, contextReady: false };
    }
    // Старый context после navigation недействителен: ждём новый default context
    // (revision выше, чем до навигации).
    session.executionContextId = null;
    const ctx = await this.waitForDefaultExecutionContext(profileId, sessionId, {
      timeoutMs: 1000,
      afterRevision: beforeRevision,
    });
    return { navigated: true, contextReady: Boolean(ctx) };
  }

  /**
   * Перезагрузить ровно одну mapped session через Page.reload (Ctrl+R).
   *
   * Session ищется ТОЛЬКО в `browserConnections.get(profileId).targetSessions`;
   * default/info fallback (sessions.get) не используется. Page.frameNavigated
   * переустановит binding после reload. Не вызывает Page.navigate и не создаёт
   * вторую navigation.
   *
   * @returns {Promise<{applied:boolean, reason?:string, status?:string, error?:string}>}
   */
  async reloadSession(profileId, sessionId, { ignoreCache = false } = {}) {
    const bc = this.browserConnections.get(profileId);
    if (!bc) return { applied: false, reason: 'no-browser-connection' };
    const session = this._findSessionBySessionId(profileId, sessionId);
    if (!session) return { applied: false, reason: 'session-not-found' };
    try {
      await this._sendAndWait(bc.ws, 'Page.reload', { ignoreCache }, session.sessionId);
      return { applied: true, status: 'ok' };
    } catch (err) {
      logger.warn({ profileId, sessionId, error: err.message }, 'CDP: Page.reload failed');
      return { applied: false, reason: 'cdp-error', error: err.message };
    }
  }

  dispatchMouseEventToSession(profileId, sessionId, type, params) {
    const bc = this.browserConnections.get(profileId);
    if (!bc) {
      logger.warn({ profileId }, 'CDP: dispatchMouseEventToSession — no browser connection');
      return;
    }
    const session = bc.targetSessions.values().find(s => s.sessionId === sessionId);
    if (!session) {
      logger.warn({ profileId, sessionId, type }, 'CDP: dispatchMouseEventToSession — session not found');
      return;
    }
    const cdpParams = { type, ...params };
    if (type === 'mousePressed' || type === 'mouseReleased') {
      if (!cdpParams.clickCount || cdpParams.clickCount < 1) cdpParams.clickCount = 1;
    }
    this._send(session, 'Input.dispatchMouseEvent', cdpParams);
  }

  dispatchKeyEventToSession(profileId, sessionId, type, params) {
    const bc = this.browserConnections.get(profileId);
    if (!bc) return;
    const session = bc.targetSessions.values().find(s => s.sessionId === sessionId);
    if (!session) return;
    this._send(session, 'Input.dispatchKeyEvent', { type, ...params });
  }

  insertTextToSession(profileId, sessionId, text) {
    const bc = this.browserConnections.get(profileId);
    if (!bc) return;
    const session = bc.targetSessions.values().find(s => s.sessionId === sessionId);
    if (!session) return;
    this._send(session, 'Input.insertText', { text });
  }

  _cleanupBrowserConnection(profileId) {
    const bc = this.browserConnections.get(profileId);
    if (bc) {
      for (const [targetId, session] of bc.targetSessions) {
        this._rejectContextWaiters(session);
        this.sessionBySid.delete(session.sessionId);
        this.targetBySid.delete(session.sessionId);
      }
      bc.targetSessions.clear();
      this.browserConnections.delete(profileId);
    }
    this.sessions.delete(profileId);
  }

  disconnect(profileId) {
    const bc = this.browserConnections.get(profileId);
    if (bc) {
      bc.ws.close();
    }
    this._cleanupBrowserConnection(profileId);
  }

  disconnectAll() {
    for (const [id] of this.browserConnections) {
      this.disconnect(id);
    }
  }

  isConnected(profileId) {
    return this.sessions.has(profileId);
  }

  activateTarget(profileId, targetId) {
    const bc = this.browserConnections.get(profileId);
    if (!bc) return;
    const id = Math.floor(Math.random() * 1e9);
    bc.ws.send(JSON.stringify({
      id,
      method: 'Target.activateTarget',
      params: { targetId },
    }));
    logger.info({ profileId, targetId }, 'CDP: activateTarget');
  }

  closeTarget(profileId, targetId) {
    const bc = this.browserConnections.get(profileId);
    if (!bc) return;
    const id = Math.floor(Math.random() * 1e9);
    bc.ws.send(JSON.stringify({
      id,
      method: 'Target.closeTarget',
      params: { targetId },
    }));
    logger.info({ profileId, targetId }, 'CDP: closeTarget');
  }

  async getPageTargets(profileId) {
    const bc = this.browserConnections.get(profileId);
    if (!bc) return [];

    return new Promise((resolve) => {
      const id = Math.floor(Math.random() * 1e9);
      const timeout = setTimeout(() => resolve([]), 3000);

      bc.ws.send(JSON.stringify({ id, method: 'Target.getTargets' }));

      const handler = (raw) => {
        try {
          const msg = JSON.parse(raw);
          if (msg.id === id) {
            clearTimeout(timeout);
            bc.ws.removeListener('message', handler);
            const targets = (msg.result?.targetInfos || []).filter(
              t => t.type === 'page' && !t.url.startsWith('devtools://')
            );
            resolve(targets);
          }
        } catch (err) {
          logger.debug({ profileId, error: err.message }, 'CDP: ошибка парсинга getTargets');
        }
      };
      bc.ws.on('message', handler);
    });
  }

  async getActiveTargetId(profileId) {
    const targets = await this.getPageTargets(profileId);
    if (targets.length === 0) return null;

    const bc = this.browserConnections.get(profileId);
    if (!bc) return targets[0].targetId;

    for (const t of targets) {
      if (bc.targetSessions.has(t.targetId)) {
        return t.targetId;
      }
    }
    return targets[0].targetId;
  }

  /**
   * Список табов через HTTP DevTools endpoint GET /json.
   *
   * В отличие от getPageTargets (через WS Target.getTargets), этот путь НЕ зависит
   * от CDP-подписок и надёжно возвращает ВСЕ табы браузера, включая нативно открытые
   * (_blank, адресная строка). Антидетект-браузер не шлёт Target.targetCreated для
   * таких табов через WS, поэтому единственный надёжный источник — HTTP /json.
   *
   * @returns {Promise<Array<{targetId: string, url: string, type: string}>>}
   */
  async getHttpTabs(profileId) {
    const bc = this.browserConnections.get(profileId);
    const cdpPort = bc?.cdpPort;
    if (!cdpPort) return [];

    const tabs = await cdp.getHttpTabs(cdpPort);
    return tabs.map(t => ({ targetId: t.id, url: t.url, type: t.type }));
  }

  /**
   * Подключение (attach) к уже существующему табу, который был открыт нативно
   * (_blank, адресная строка) или через createTab. Антидетект не шлёт
   * Target.attachedToTarget, поэтому attach нужно вызвать вручную, иначе таб не
   * попадёт в targetSessions и ввод (dispatchKeyEvent/insertText) на нём невозможен.
   *
   * @returns {Promise<object|null>} сессия или null при ошибке
   */
  async attachToExistingTarget(profileId, targetId) {
    const bc = this.browserConnections.get(profileId);
    if (!bc) {
      logger.warn({ profileId, targetId }, 'CDP: attachToExistingTarget — no browser connection');
      return null;
    }
    if (bc.targetSessions.has(targetId)) {
      return bc.targetSessions.get(targetId);
    }

    return new Promise((resolve) => {
      const attachId = Math.floor(Math.random() * 1e9);
      const timeout = setTimeout(() => {
        bc.ws.removeListener('message', handler);
        logger.warn({ profileId, targetId }, 'CDP: attachToExistingTarget timed out');
        resolve(null);
      }, 5000);

      bc.ws.send(JSON.stringify({
        id: attachId,
        method: 'Target.attachToTarget',
        params: { targetId, flatten: true },
      }));

      const handler = (raw) => {
        try {
          const msg = JSON.parse(raw);
          if (msg.id === attachId) {
            clearTimeout(timeout);
            bc.ws.removeListener('message', handler);
            if (msg.error) {
              logger.error({ profileId, targetId, error: msg.error.message }, 'CDP: attachToExistingTarget failed');
              resolve(null);
              return;
            }
            const sessionId = msg.result.sessionId;
            if (!sessionId || this.sessionBySid.has(sessionId)) {
              logger.info({ targetId, sessionId }, 'CDP: attachToExistingTarget — session exists, skipping');
              resolve(bc.targetSessions.get(targetId) || null);
              return;
            }
            const session = this._createSession(bc.ws, sessionId, targetId, profileId);
            this.sessionBySid.set(sessionId, profileId);
            this.targetBySid.set(sessionId, targetId);
            bc.targetSessions.set(targetId, session);
            this._enableInput(session);
            logger.info({ profileId, targetId, sessionId }, 'CDP: attachToExistingTarget attached');
            resolve(session);
          }
        } catch (err) {
          logger.debug({ profileId, targetId, error: err.message }, 'CDP: ошибка обработки attachToExistingTarget');
        }
      };
      bc.ws.on('message', handler);
    });
  }
}

const cdpManager = new CdpManager();

module.exports = { CdpManager, cdpManager };
