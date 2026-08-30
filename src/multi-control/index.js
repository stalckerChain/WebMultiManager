const { logger } = require('../logger');
const { MouseSmoother } = require('./mouse-smoothing');

const SCROLL_TICK_MS = 16;
const SCROLL_CONTEXT_RETRY_MS = 50;
const MAX_SCROLL_CONTEXT_RETRIES = 20;

class MultiController {
  constructor(cdpManagerRef) {
    this.masterId = null;
    this.slaves = new Map();
    this.smoothers = new Map();
    this.active = false;
    this.masterScroll = { scrollX: 0, scrollY: 0 };
    this.windowPositions = new Map();
    this.cdp = cdpManagerRef || null;
    this.tabMapping = new Map();
    this.tabIndex = [];
    this.activeMasterTab = null;
    this.newMasterTabs = new Set();
    this._throttleInterval = 16;
    this._throttleTimer = null;
    this._pendingMove = null;
    this._scrollRunners = new Map();
    this._debugStats = this._createDebugStats();
    this._lastDebugLogAt = 0;
  }

  setMaster(profileId) {
    this.masterId = profileId;
    for (const smoother of this.smoothers.values()) smoother.stop();
    this.smoothers.clear();
    this.slaves.clear();
    this.tabMapping.clear();
    this.tabIndex = [];
    this.activeMasterTab = null;
    this.newMasterTabs.clear();
    this.active = true;
    this._clearThrottle();
    this._debugStats = this._createDebugStats();
    this._lastDebugLogAt = 0;
    this._loadMasterScroll();
    logger.info(`Multi-control: master установлен — ${profileId}`);
    logger.info({ masterId: this.masterId, active: this.active }, 'Multi-control: setMaster DONE');
  }

  async addSlave(profileId) {
    this.slaves.set(profileId, { position: null });
    logger.info(`Multi-control: slave добавлен — ${profileId}, всего: ${this.slaves.size}`);
    await this._loadSlavePosition(profileId);

    const smoother = new MouseSmoother({
      dispatch: (x, y) => this._dispatchSlaveMove(profileId, x, y),
      onStats: (stats) => this._accumulateSmootherStats(stats),
    });
    this.smoothers.set(profileId, smoother);
    this._applySmootherProfile();
  }

  removeSlave(profileId) {
    const smoother = this.smoothers.get(profileId);
    if (smoother) {
      smoother.stop();
      this.smoothers.delete(profileId);
    }
    this.slaves.delete(profileId);
    this._cancelScrollTimers(profileId);
    this._scrollRunners.delete(profileId);
    for (const [masterTid, bySlave] of this.tabMapping) {
      if (bySlave.delete(profileId)) {
        if (bySlave.size === 0) this.tabMapping.delete(masterTid);
      }
    }
    if (this.slaves.size === 0) {
      this._clearThrottle();
    } else {
      this._applySmootherProfile();
    }
    logger.info(`Multi-control: slave удалён — ${profileId}, всего: ${this.slaves.size}`);
  }

  stop() {
    this.active = false;
    this.masterId = null;
    this._clearThrottle();
    this._cancelScrollTimers();
    this._scrollRunners.clear();
    for (const smoother of this.smoothers.values()) {
      smoother.stop();
    }
    this.smoothers.clear();
    this.slaves.clear();
    this.masterScroll = { scrollX: 0, scrollY: 0 };
    this.windowPositions.clear();
    this.tabMapping.clear();
    this.tabIndex = [];
    this.activeMasterTab = null;
    this.newMasterTabs.clear();
    this._debugStats = this._createDebugStats();
    this._lastDebugLogAt = 0;
    logger.info('Multi-control: остановлен');
  }

  setWindowPosition(profileId, x, y, width, height) {
    this.windowPositions.set(profileId, { x, y, width, height });
  }

  mapTab(masterTargetId, slaveId, slaveTargetId) {
    this.registerMasterTab(masterTargetId);
    let bySlave = this.tabMapping.get(masterTargetId);
    if (!bySlave) {
      bySlave = new Map();
      this.tabMapping.set(masterTargetId, bySlave);
    }
    bySlave.set(slaveId, slaveTargetId);
    logger.info({ masterTargetId, slaveId, slaveTargetId }, 'Multi-control: tab mapped');
  }

  /**
   * Реестр известных master-target IDs. Идемпотентно добавляет ID в `tabIndex`.
   * `tabIndex` НЕ является следствием наличия slave mapping: известный
   * master-target остаётся в реестре даже без mappings и ожидает recovery.
   */
  registerMasterTab(masterTargetId) {
    if (!masterTargetId || this.tabIndex.includes(masterTargetId)) return;
    this.tabIndex.push(masterTargetId);
    logger.debug({ masterTargetId }, 'Multi-control: master tab registered');
  }

  /**
   * Удалить ровно одну slave-связь. Не трогает `tabIndex`, `activeMasterTab`
   * и `newMasterTabs`: потеря slave-target не означает закрытие master-tab.
   */
  unmapSlaveTab(masterTargetId, slaveId) {
    const bySlave = this.tabMapping.get(masterTargetId);
    if (!bySlave) return;
    if (bySlave.delete(slaveId)) {
      logger.info({ masterTargetId, slaveId }, 'Multi-control: slave link unmapped');
    }
    if (bySlave.size === 0) {
      this.tabMapping.delete(masterTargetId);
    }
  }

  /**
   * Атомарно удалить master-target: все его slave mappings, запись из
   * `tabIndex` и признак нового таба. Не выбирает новый active tab — это делает
   * слой api через post-close fallback либо реальное activation событие.
   */
  removeMasterTab(masterTargetId) {
    this.tabMapping.delete(masterTargetId);
    this._removeFromTabIndex(masterTargetId);
    this.newMasterTabs.delete(masterTargetId);
    logger.info({ masterTargetId }, 'Multi-control: master tab removed');
  }

  /**
   * Пометить master-target как новый/discovered таб. Для таких табов до создания
   * mapping запрещён fallback на первую CDP-сессию (info-tab): mouse/scroll/
   * keyboard возвращают отсутствие сессии, пока mapping не восстановлен.
   */
  markNewMasterTab(targetId) {
    this.newMasterTabs.add(targetId);
  }

  unmarkNewMasterTab(targetId) {
    this.newMasterTabs.delete(targetId);
  }

  _removeFromTabIndex(masterTargetId) {
    const idx = this.tabIndex.indexOf(masterTargetId);
    if (idx !== -1) this.tabIndex.splice(idx, 1);
  }

  /**
   * Удалить slave-связь по закрытому slave-target. Потеря slave-target не меняет
   * master registry и не переключает активный master-tab.
   */
  _unmapBySlaveTargetId(slaveTargetId) {
    for (const [masterTid, bySlave] of this.tabMapping) {
      for (const [sid, stid] of bySlave) {
        if (stid === slaveTargetId) {
          bySlave.delete(sid);
          logger.info({ masterTargetId: masterTid, slaveId: sid, slaveTargetId }, 'Multi-control: slave tab destroyed, slave link unmapped');
          if (bySlave.size === 0) {
            this.tabMapping.delete(masterTid);
          }
          return;
        }
      }
    }
  }

  getSlaveTabForMaster(masterTargetId, slaveId) {
    const bySlave = this.tabMapping.get(masterTargetId);
    if (!bySlave) return null;
    if (slaveId) return bySlave.get(slaveId) || null;
    return bySlave.values().next().value || null;
  }

  async _enforceSlaveFocusOnActiveTab(slaveId) {
    if (!this.activeMasterTab || !this.cdp) return;
    const slaveTargetId = this.getSlaveTabForMaster(this.activeMasterTab, slaveId);
    if (!slaveTargetId) return;
    const bc = this.cdp.browserConnections?.get(slaveId);
    if (!bc || !bc.targetSessions.has(slaveTargetId)) return;
    try {
      await this.cdp.activateAndFocusTarget(slaveId, slaveTargetId);
      logger.info({ slaveId, masterTab: this.activeMasterTab, slaveTargetId }, 'Multi-control: enforced focus on active tab in slave');
    } catch (err) {
      logger.error(`Multi-control: _enforceSlaveFocusOnActiveTab error slave ${slaveId}`, { error: err.message });
    }
  }

  getTabIndex(masterTargetId) {
    return this.tabIndex.indexOf(masterTargetId);
  }

  getActiveTabIndex() {
    if (!this.activeMasterTab) return -1;
    return this.getTabIndex(this.activeMasterTab);
  }

  setActiveMasterTab(targetId) {
    if (this.activeMasterTab === targetId) return;
    this.activeMasterTab = targetId;
    logger.info({ targetId }, 'Multi-control: active master tab changed, syncing to slaves');
    this._syncActiveTabToSlaves(targetId);
  }

  async _syncActiveTabToSlaves(masterTargetId) {
    if (!this.cdp) return;

    const bySlave = this.tabMapping.get(masterTargetId);
    if (!bySlave || bySlave.size === 0) return;
    for (const [slaveId, slaveTargetId] of bySlave) {
      try {
        await this.cdp.activateAndFocusTarget(slaveId, slaveTargetId);
      } catch (err) {
        logger.error(`Multi-control: activateAndFocusTarget error slave ${slaveId}`, { error: err.message });
      }
    }
  }

  _toCdpButton(raw) {
    if (typeof raw === 'string') return raw;
    if (raw === 1) return 'middle';
    if (raw === 2) return 'right';
    return 'left';
  }

  // Viewport-координаты для CDP Input.dispatchMouseEvent: CDP ожидает
  // clientX/clientY главного frame в CSS pixels, без slaveScroll, window offsets
  // и device pixel ratio. Одна и та же пара используется для каждого slave.
  // Возвращает null, если обе конечные координаты отсутствуют: событие без
  // viewport-координат пропускается (fallback на pageX/pageY запрещён), иначе
  // dispatch ушёл бы в левый верхний угол (0,0).
  _viewportCoords(params) {
    if (!params || typeof params.clientX !== 'number' || !Number.isFinite(params.clientX) ||
        typeof params.clientY !== 'number' || !Number.isFinite(params.clientY)) {
      return null;
    }
    return { x: Math.max(0, Math.round(params.clientX)), y: Math.max(0, Math.round(params.clientY)) };
  }

  async _loadMasterScroll() {
    if (!this.masterId || !this.cdp) return;
    try {
      this.masterScroll = await this.cdp.getPageScroll(this.masterId);
    } catch {
      this.masterScroll = { scrollX: 0, scrollY: 0 };
    }
  }

  async _loadSlavePosition(profileId) {
    if (!this.cdp) return;
    try {
      const scroll = await this.cdp.getPageScroll(profileId);
      const slaveData = this.slaves.get(profileId);
      if (slaveData) slaveData.scroll = scroll;
    } catch (err) {
      logger.debug({ profileId, error: err.message }, 'Multi-control: ошибка загрузки scroll позиции');
    }
  }

  async onMouseMoved(params) {
    if (!this.active || this.slaves.size === 0) return;

    // Controller-level throttling, latest-event-wins: за интервал хранится
    // только последнее событие master, по истечении интервала обрабатывается оно.
    this._debugStats.mousemoveReceived += 1;
    this._pendingMove = {
      clientX: params.clientX,
      clientY: params.clientY,
      x: params.x,
      y: params.y,
      scrollX: params.scrollX || 0,
      scrollY: params.scrollY || 0,
    };
    if (this._throttleTimer) {
      this._debugStats.mousemoveCoalesced += 1;
      return;
    }

    this._throttleTimer = setTimeout(() => {
      this._throttleTimer = null;
      const event = this._pendingMove;
      this._pendingMove = null;
      if (event && this.active && this.slaves.size > 0) this._processMove(event);
    }, this._throttleInterval);
  }

  _processMove(params) {
    this._debugStats.mousemoveProcessed += 1;
    const coords = this._viewportCoords(params);
    if (!coords) {
      this._debugStats.mouseEventsSkippedInvalidViewport += 1;
      this._logDebugStats();
      return;
    }
    for (const [slaveId] of this.slaves) {
      const smoother = this.smoothers.get(slaveId);
      if (smoother) smoother.setTarget(coords.x, coords.y);
    }
    this._logDebugStats();
  }

  _cancelThrottle() {
    if (this._throttleTimer) {
      clearTimeout(this._throttleTimer);
      this._throttleTimer = null;
    }
  }

  _clearThrottle() {
    this._cancelThrottle();
    this._pendingMove = null;
  }

  _createDebugStats() {
    return {
      mousemoveReceived: 0,
      mousemoveProcessed: 0,
      mousemoveCoalesced: 0,
      stalePointsSkipped: 0,
      dispatchCount: 0,
      mouseEventsSkippedInvalidViewport: 0,
      mouseDispatchApplied: 0,
      mouseDispatchSkippedNoMapping: 0,
      reloadRequests: 0,
      reloadApplied: 0,
      reloadSkippedNoMapping: 0,
      reloadFailed: 0,
      scrollEventsReceived: 0,
      scrollSyncApplied: 0,
      scrollSyncDiscarded: 0,
      wheelEventsReceived: 0,
      wheelDispatchApplied: 0,
      wheelDispatchSkippedNoMapping: 0,
      scrollContextWaits: 0,
      scrollContextTimeouts: 0,
      scrollContextRetries: 0,
      currentLagMs: 0,
      maxLagMs: 0,
      windowStartedAt: Date.now(),
    };
  }

  _accumulateSmootherStats(stats) {
    const d = this._debugStats;
    d.stalePointsSkipped += stats.stalePointsSkipped;
    d.currentLagMs = stats.currentLagMs;
    if (stats.currentLagMs > d.maxLagMs) d.maxLagMs = stats.currentLagMs;
    this._logDebugStats();
  }

  _logDebugStats() {
    const now = Date.now();
    if (now - this._lastDebugLogAt < 1000) return;
    this._lastDebugLogAt = now;
    const d = this._debugStats;
    const elapsedSec = Math.max(1, (now - d.windowStartedAt) / 1000);
    const dispatchPerSecond = Math.round(d.dispatchCount / elapsedSec);
    const coalescingRate = d.mousemoveReceived > 0
      ? Math.round((d.mousemoveCoalesced / d.mousemoveReceived) * 100) / 100
      : 0;
    logger.debug({
      mousemoveReceived: d.mousemoveReceived,
      mousemoveProcessed: d.mousemoveProcessed,
      mousemoveCoalesced: d.mousemoveCoalesced,
      stalePointsSkipped: d.stalePointsSkipped,
      dispatchCount: d.dispatchCount,
      mouseEventsSkippedInvalidViewport: d.mouseEventsSkippedInvalidViewport,
      mouseDispatchApplied: d.mouseDispatchApplied,
      mouseDispatchSkippedNoMapping: d.mouseDispatchSkippedNoMapping,
      reloadRequests: d.reloadRequests,
      reloadApplied: d.reloadApplied,
      reloadSkippedNoMapping: d.reloadSkippedNoMapping,
      reloadFailed: d.reloadFailed,
      scrollEventsReceived: d.scrollEventsReceived,
      scrollSyncApplied: d.scrollSyncApplied,
      scrollSyncDiscarded: d.scrollSyncDiscarded,
      wheelEventsReceived: d.wheelEventsReceived,
      wheelDispatchApplied: d.wheelDispatchApplied,
      wheelDispatchSkippedNoMapping: d.wheelDispatchSkippedNoMapping,
      scrollContextWaits: d.scrollContextWaits,
      scrollContextTimeouts: d.scrollContextTimeouts,
      scrollContextRetries: d.scrollContextRetries,
      currentLagMs: d.currentLagMs,
      maxLagMs: d.maxLagMs,
      dispatchPerSecond,
      coalescingRate,
    }, 'Multi-control: debug stats');
  }

  _getSmootherProfile() {
    const count = this.slaves.size;
    if (count >= 5) return { stepInterval: 16, maxPoints: 30 };
    if (count >= 3) return { stepInterval: 12, maxPoints: 40 };
    return { stepInterval: 8, maxPoints: 60 };
  }

  _applySmootherProfile() {
    const profile = this._getSmootherProfile();
    for (const smoother of this.smoothers.values()) {
      smoother.updateOptions(profile);
    }
  }

  async onMousePressed(params) {
    if (!this.active) return;
    const hasPendingMove = this._pendingMove !== null || this._throttleTimer !== null;
    this._clearThrottle();
    const coords = this._viewportCoords(params);
    if (!coords) {
      this._debugStats.mouseEventsSkippedInvalidViewport += 1;
      this._logDebugStats();
      return;
    }
    for (const [, smoother] of this.smoothers) {
      // Если последний mousemove ещё не обработан throttling — координаты клика
      // становятся актуальной целью smoother, чтобы курсор точно попал в цель.
      if (hasPendingMove) {
        smoother.setTarget(coords.x, coords.y);
      }
      smoother.flush();
    }
    await this._broadcastMouse('mousePressed', params, coords);
  }

  async onMouseReleased(params) {
    if (!this.active) return;
    const hasPendingMove = this._pendingMove !== null || this._throttleTimer !== null;
    this._clearThrottle();
    const coords = this._viewportCoords(params);
    if (!coords) {
      this._debugStats.mouseEventsSkippedInvalidViewport += 1;
      this._logDebugStats();
      return;
    }
    for (const [, smoother] of this.smoothers) {
      if (hasPendingMove) {
        smoother.setTarget(coords.x, coords.y);
      }
      smoother.flush();
    }
    await this._broadcastMouse('mouseReleased', params, coords);
  }

  // Printable-символ, который пойдёт в slave единым текстовым каналом
  // (charInput → Input.insertText). keyDown для него не dispatch-ится, иначе
  // браузер вставит символ повторно. Управляющие клавиши, навигация, Enter,
  // Backspace/Delete/Tab, модификаторы и browser shortcuts текст не несут или
  // не печатаются как текст (Ctrl/Meta/обычный Alt); AltGr остаётся текстовым.
  // Управляющие символы C0/DEL (\b, \t, \r, \x7f), которые ToUnicodeEx может
  // вернуть для Backspace/Tab/Enter/Delete, текстом не считаются — это клавиши.
  _isPrintableText(params) {
    if (!params || typeof params.text !== 'string' || params.text.length === 0) return false;
    if (Array.from(params.text).some((ch) => {
      const code = ch.codePointAt(0);
      return code < 0x20 || code === 0x7f;
    })) return false;
    if (params.metaKey) return false;
    if (params.ctrlKey && !params.altGr) return false;
    if (params.altKey && !params.altGr) return false;
    return true;
  }

  // CDP Input.dispatchKeyEvent ожидает integer bitmask modifiers:
  // Alt=1, Ctrl=2, Meta=4, Shift=8. Boolean-флаги из native hook не являются
  // CDP-параметрами.
  _toCdpModifiers(params) {
    let m = 0;
    if (params && params.altKey) m |= 1;
    if (params && params.ctrlKey) m |= 2;
    if (params && params.metaKey) m |= 4;
    if (params && params.shiftKey) m |= 8;
    return m;
  }

  // Разрешённый CDP payload клавиши: только поля Input.dispatchKeyEvent.
  // Transport-only поля (sourcePid, boolean modifiers, altGr) в CDP не уходят.
  // Для управляющего keyDown text принудительно очищается (CDP не вставит \b/\t/\r).
  _toCdpKeyParams(type, params) {
    const out = {
      key: params.key,
      code: params.code,
      windowsVirtualKeyCode: params.windowsVirtualKeyCode,
      modifiers: this._toCdpModifiers(params),
    };
    if (params.nativeVirtualKeyCode !== undefined) out.nativeVirtualKeyCode = params.nativeVirtualKeyCode;
    if (params.autoRepeat !== undefined) out.autoRepeat = params.autoRepeat;
    if (params.isKeypad !== undefined) out.isKeypad = params.isKeypad;
    if (params.isSystemKey !== undefined) out.isSystemKey = params.isSystemKey;
    if (params.location !== undefined) out.location = params.location;
    if (type === 'keyDown') out.text = '';
    return out;
  }

  async onKeyDown(params) {
    if (!this.active || !this.cdp) return;
    if (params.ctrlKey && ['t', 'n', 'w'].includes((params.key || '').toLowerCase())) {
      logger.debug({ ctrlKey: params.ctrlKey }, 'MC-KEY: Ctrl+W/T/N blocked from CDP forwarding (handled by browserAction or OS hook)');
      return;
    }
    if (this._isPrintableText(params)) {
      logger.debug('MC-KEY: printable keyDown skipped, text goes through charInput');
      return;
    }
    // Управляющая клавиша (Backspace/Tab/Enter/Delete/стрелки/Ctrl+...). Текст
    // принудительно очищается: у неё он либо пуст, либо содержит управляющий
    // символ (\b, \t, \r, \x7f) из ToUnicodeEx, который CDP вставил бы в input.
    const keyParams = this._toCdpKeyParams('keyDown', params);
    for (const [id] of this.slaves) {
      try {
        const session = this._getSlaveSession(id);
        if (session) {
          this.cdp.dispatchKeyEventToSession(id, session.sessionId, 'keyDown', keyParams);
        } else if (this._shouldUseLegacyFallbackSession()) {
          this.cdp.dispatchKeyEvent(id, 'keyDown', keyParams);
        }
      } catch (err) {
        logger.error(`Multi-control: keyboard error slave ${id}`, { error: err.message });
      }
    }
  }

  async onKeyUp(params) {
    if (!this.active || !this.cdp) return;
    const keyParams = this._toCdpKeyParams('keyUp', params);
    for (const [id] of this.slaves) {
      try {
        const session = this._getSlaveSession(id);
        if (session) {
          this.cdp.dispatchKeyEventToSession(id, session.sessionId, 'keyUp', keyParams);
        } else if (this._shouldUseLegacyFallbackSession()) {
          this.cdp.dispatchKeyEvent(id, 'keyUp', keyParams);
        }
      } catch (err) {
        logger.error(`Multi-control: keyboard error slave ${id}`, { error: err.message });
      }
    }
  }

  async onCharInput(params) {
    if (!this.active || !this.cdp) return;
    for (const [id] of this.slaves) {
      try {
        const session = this._getSlaveSession(id);
        if (session) {
          this.cdp.insertTextToSession(id, session.sessionId, params.text);
        } else if (this._shouldUseLegacyFallbackSession()) {
          this.cdp.insertText(id, params.text);
        }
      } catch (err) {
        logger.error(`Multi-control: charInput error slave ${id}`, { error: err.message });
      }
    }
  }

  /**
   * Явный mapped reload активной вкладки каждого slave (Ctrl+R/Ctrl+Shift+R).
   *
   * Использует session текущего `activeMasterTab` без default/info fallback.
   * Slave без mapping пропускается (reloadSkippedNoMapping); ошибка одного slave
   * не блокирует остальные (Promise.allSettled). Master не reload-ится: master
   * Chromium обрабатывает сочетание нативно.
   *
   * @returns {Promise<{requests:number, applied:number, skipped:number, failed:number}>}
   */
  async reloadActiveSlaves({ ignoreCache = false } = {}) {
    const summary = { requests: 0, applied: 0, skipped: 0, failed: 0 };
    if (!this.active || !this.cdp) return summary;
    const masterTab = this.activeMasterTab;
    if (!masterTab) return summary;
    const bySlave = this.tabMapping.get(masterTab);
    if (!bySlave || bySlave.size === 0) return summary;

    const pending = [];
    for (const slaveId of this.slaves.keys()) {
      const session = this._getSlaveSession(slaveId);
      if (!session) {
        this._debugStats.reloadSkippedNoMapping += 1;
        summary.skipped += 1;
        continue;
      }
      this._debugStats.reloadRequests += 1;
      summary.requests += 1;
      pending.push(
        this.cdp.reloadSession(slaveId, session.sessionId, { ignoreCache })
          .then((result) => {
            if (result && result.applied) {
              this._debugStats.reloadApplied += 1;
              summary.applied += 1;
            } else {
              this._debugStats.reloadFailed += 1;
              summary.failed += 1;
              logger.warn(
                { slaveId, sessionId: session.sessionId, reason: result && result.reason },
                'Multi-control: mapped reload not applied'
              );
            }
          })
          .catch((err) => {
            this._debugStats.reloadFailed += 1;
            summary.failed += 1;
            logger.error({ slaveId, error: err.message }, 'Multi-control: mapped reload failed');
          })
      );
    }
    await Promise.allSettled(pending);
    this._logDebugStats();
    return summary;
  }

  async onClick(params) {
    // click is generated by browser from mousePressed+mouseReleased pair
    // dispatched by _broadcastMouse via onMousePressed/onMouseReleased — no extra dispatch needed
  }

  async scrollTo(params) {
    if (!this.active || !this.cdp) return;
    this._debugStats.scrollEventsReceived += 1;
    // Authoritative document scroll: master — единственный источник правды.
    // Абсолютное состояние берём из события (window.scrollX/scrollY), а не
    // накапливаем дельты. clientX/clientY не обязательны для document scroll
    // и не являются условием допуска прокрутки.
    const scrollX = params.scrollX;
    const scrollY = params.scrollY;
    if (typeof scrollX !== 'number' || typeof scrollY !== 'number') {
      logger.debug('Multi-control: scroll-событие без числовых scrollX/scrollY пропущено');
      return;
    }
    this.masterScroll = { scrollX, scrollY };

    // Коалесцируем до последнего абсолютного состояния: каждая новая серия
    // инкрементирует generation, pending хранит только последнее состояние.
    // Backlog старых scroll-событий не накапливается, лишних вызовов нет.
    const runPromises = [];
    for (const [id] of this.slaves) {
      if (!this.smoothers.has(id)) continue;
      const st = this._getScrollState(id);
      st.generation += 1;
      st.contextRetries = 0;
      st.pending = { scrollX, scrollY, generation: st.generation };
      runPromises.push(this._runScrollLoop(id));
    }
    await Promise.all(runPromises);
  }

  _getScrollState(slaveId) {
    let st = this._scrollRunners.get(slaveId);
    if (!st) {
      st = {
        running: false,
        promise: null,
        syncTimer: null,
        pending: null,
        generation: 0,
        contextRetries: 0,
      };
      this._scrollRunners.set(slaveId, st);
    }
    return st;
  }

  /**
   * Wheel → browser-native mouseWheel dispatch в mapped slave session.
   *
   * Один wheel event создаёт максимум один mouseWheel dispatch на каждый slave.
   * Используются viewport-координаты (clientX/clientY), не pageX/pageY и не
   * положения окон. Mapped session обязателен: fallback на default/info session
   * запрещён даже при activeMasterTab === null.
   */
  onWheel(params) {
    if (!this.active || !this.cdp) return;
    this._debugStats.wheelEventsReceived += 1;

    const activeTab = this.activeMasterTab;
    if (!activeTab) {
      this._debugStats.wheelDispatchSkippedNoMapping += this.slaves.size;
      this._logDebugStats();
      return;
    }

    const x = Math.max(0, Math.round(typeof params.clientX === 'number' ? params.clientX : 0));
    const y = Math.max(0, Math.round(typeof params.clientY === 'number' ? params.clientY : 0));
    const deltaX = typeof params.deltaX === 'number' && Number.isFinite(params.deltaX) ? params.deltaX : 0;
    const deltaY = typeof params.deltaY === 'number' && Number.isFinite(params.deltaY) ? params.deltaY : 0;

    let modifiers = 0;
    if (params.altKey) modifiers |= 1;
    if (params.ctrlKey) modifiers |= 2;
    if (params.metaKey) modifiers |= 4;
    if (params.shiftKey) modifiers |= 8;

    for (const [slaveId] of this.slaves) {
      const session = this._getSlaveSession(slaveId);
      if (!session) {
        this._debugStats.wheelDispatchSkippedNoMapping += 1;
        continue;
      }
      this.cdp.dispatchMouseEventToSession(slaveId, session.sessionId, 'mouseWheel', {
        x,
        y,
        deltaX,
        deltaY,
        modifiers,
        pointerType: 'mouse',
      });
      this._debugStats.wheelDispatchApplied += 1;
    }
    this._logDebugStats();
  }

  _runScrollLoop(slaveId) {
    const st = this._getScrollState(slaveId);
    if (st.running) return st.promise;
    st.running = true;
    const runPromise = (async () => {
      try {
        while (this.active && this.slaves.has(slaveId)) {
          const pending = st.pending;
          if (!pending) break;
          st.pending = null;
          const status = await this._applyDocumentScroll(slaveId, pending);
          if (status === 'retry') {
            if (st.generation !== pending.generation) continue;
            st.contextRetries += 1;
            if (st.contextRetries >= MAX_SCROLL_CONTEXT_RETRIES) {
              this._debugStats.scrollSyncDiscarded += 1;
              this._logDebugStats();
              st.contextRetries = 0;
              st.pending = null;
              break;
            }
            st.pending = pending;
            await new Promise(r => setTimeout(r, SCROLL_CONTEXT_RETRY_MS));
          }
        }
        if (this.active && this.slaves.has(slaveId) && st.generation > 0) {
          // После стабилизации серии читаем фактический scroll slave;
          // generation защищает от записи результата устаревшей операции.
          const gen = st.generation;
          st.syncTimer = setTimeout(() => this._syncSlaveScroll(slaveId, gen), SCROLL_TICK_MS);
        }
      } finally {
        st.running = false;
        st.promise = null;
      }
    })();
    st.promise = runPromise;
    return runPromise;
  }

  // Применение абсолютного состояния document scroll slave исключительно через
  // CDP Runtime.callFunctionOn(window.scrollTo) в соответствующей сессии slave.
  // mouseWheel для document scroll не используется (wheel — отдельный канал).
  // Возвращает 'applied' | 'discard' | 'retry'.
  async _applyDocumentScroll(slaveId, pending) {
    const st = this._scrollRunners.get(slaveId);
    if (!st || st.generation !== pending.generation) {
      this._debugStats.scrollSyncDiscarded += 1;
      this._logDebugStats();
      return 'discard';
    }
    const session = this._getSlaveSession(slaveId);
    if (!session) {
      this._debugStats.scrollSyncDiscarded += 1;
      this._logDebugStats();
      return 'discard';
    }

    // Ждём готовый default execution context сессии (1000 мс в production).
    if (this.cdp.waitForDefaultExecutionContext) {
      this._debugStats.scrollContextWaits += 1;
      const ctx = await this.cdp.waitForDefaultExecutionContext(slaveId, session.sessionId, { timeoutMs: 1000 });
      // После await повторно проверяем актуальность: controller активен, slave
      // существует, session всё ещё является mapped session active master tab.
      if (!this.active || !this.slaves.has(slaveId)) return 'discard';
      if (st.generation !== pending.generation) return 'discard';
      const currentSession = this._getSlaveSession(slaveId);
      if (!currentSession || currentSession.sessionId !== session.sessionId) return 'discard';
      if (!ctx) {
        this._debugStats.scrollContextTimeouts += 1;
        this._logDebugStats();
        return 'retry';
      }
    }

    let applied = false;
    let reason = null;
    try {
      const result = await this.cdp.scrollToSession(slaveId, session.sessionId, pending.scrollX, pending.scrollY);
      applied = Boolean(result && result.applied);
      reason = result ? result.reason : null;
    } catch (err) {
      logger.debug({ slaveId, error: err.message }, 'Multi-control: ошибка применения document scroll');
    }
    if (!applied && reason === 'context-lost') {
      this._debugStats.scrollContextRetries += 1;
      this._logDebugStats();
      return 'retry';
    }
    if (!applied) {
      this._debugStats.scrollSyncDiscarded += 1;
    } else if (st.generation === pending.generation) {
      // Оптимистичная запись запрошенного состояния; фактическое значение
      // (с учётом clamp) фиксирует _syncSlaveScroll после стабилизации.
      const slaveData = this.slaves.get(slaveId);
      if (slaveData) slaveData.scroll = { scrollX: pending.scrollX, scrollY: pending.scrollY };
    }
    this._logDebugStats();
    return applied ? 'applied' : 'discard';
  }

  async _syncSlaveScroll(slaveId, generation) {
    if (!this.cdp || !this.slaves.has(slaveId)) return;
    const st = this._scrollRunners.get(slaveId);
    if (!st || st.generation !== generation) {
      this._debugStats.scrollSyncDiscarded += 1;
      this._logDebugStats();
      return;
    }
    const session = this._getSlaveSession(slaveId);
    if (!session) {
      this._debugStats.scrollSyncDiscarded += 1;
      this._logDebugStats();
      return;
    }
    try {
      const scroll = await this.cdp.getPageScrollForSession(slaveId, session.sessionId);
      const slaveData = this.slaves.get(slaveId);
      if (slaveData && st.generation === generation) {
        slaveData.scroll = scroll;
        this._debugStats.scrollSyncApplied += 1;
      } else {
        this._debugStats.scrollSyncDiscarded += 1;
      }
    } catch (err) {
      logger.debug({ slaveId, error: err.message }, 'Multi-control: ошибка синхронизации slave scroll');
    }
    this._logDebugStats();
  }

  _cancelScrollTimers(profileId) {
    const ids = profileId ? [profileId] : Array.from(this._scrollRunners.keys());
    for (const id of ids) {
      const st = this._scrollRunners.get(id);
      if (!st) continue;
      if (st.syncTimer) {
        clearTimeout(st.syncTimer);
        st.syncTimer = null;
      }
      st.pending = null;
      st.contextRetries = 0;
    }
  }

  _dispatchSlaveMove(slaveId, x, y) {
    this._debugStats.dispatchCount += 1;
    const session = this._getSlaveSession(slaveId);
    if (session) {
      this.cdp.dispatchMouseEventToSession(slaveId, session.sessionId, 'mouseMoved', { x, y });
      this._debugStats.mouseDispatchApplied += 1;
    } else if (this._shouldUseLegacyFallbackSession()) {
      this.cdp.dispatchMouseEvent(slaveId, 'mouseMoved', { x, y });
      this._debugStats.mouseDispatchApplied += 1;
    } else {
      this._debugStats.mouseDispatchSkippedNoMapping += 1;
    }
    this._logDebugStats();
  }

  async _broadcastMouse(type, params, coords) {
    if (!this.cdp) {
      logger.warn('Multi-control: _broadcastMouse called but cdp is null');
      return;
    }
    for (const [id] of this.slaves) {
      try {
        const session = this._getSlaveSession(id);
        const cdpBtn = this._toCdpButton(params.button);
        const payload = {
          ...coords,
          button: cdpBtn,
          clickCount: params.clickCount,
          deltaX: params.deltaX,
          deltaY: params.deltaY,
        };
        if (session) {
          this.cdp.dispatchMouseEventToSession(id, session.sessionId, type, payload);
          this._debugStats.mouseDispatchApplied += 1;
        } else if (this._shouldUseLegacyFallbackSession()) {
          this.cdp.dispatchMouseEvent(id, type, payload);
          this._debugStats.mouseDispatchApplied += 1;
        } else {
          this._debugStats.mouseDispatchSkippedNoMapping += 1;
        }
      } catch (err) {
        logger.error(`Multi-control: mouse error slave ${id}`, { error: err.message });
      }
    }
    this._logDebugStats();
  }

  _getSlaveSession(slaveId) {
    if (!this.cdp) return null;
    if (!this.cdp.browserConnections) return null;
    const bc = this.cdp.browserConnections.get(slaveId);
    if (!bc) return null;
    if (this.activeMasterTab) {
      const bySlave = this.tabMapping.get(this.activeMasterTab);
      if (bySlave) {
        const slaveTargetId = bySlave.get(slaveId);
        if (slaveTargetId) {
          const mapped = bc.targetSessions.get(slaveTargetId);
          if (mapped) return mapped;
        }
      }
      // Известный master-target без готового mapping (включая новый/discovered
      // и закрытый, ожидающий fallback) не откатывается на первую session —
      // это разрушило бы info-tab вводом. Возвращаем null до восстановления.
      return null;
    }
    const first = bc.targetSessions.values().next().value;
    return first || null;
  }

  /**
   * Разрешён ли legacy-fallback на первую/default session для ввода.
   * Fallback допустим только когда активный master-tab ещё не известен
   * (активация не происходила). Любой известный/новый/закрытый target без
   * готового mapping не должен писать в default/info session.
   */
  _shouldUseLegacyFallbackSession() {
    return this.activeMasterTab === null;
  }

  getStatus() {
    return {
      active: this.active,
      masterId: this.masterId,
      slaveCount: this.slaves.size,
      slaves: Array.from(this.slaves.keys()),
    };
  }
}

const controller = new MultiController();

module.exports = { MultiController, controller };
