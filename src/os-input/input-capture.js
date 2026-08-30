const EventEmitter = require('events');
const { logger } = require('../logger');

class InputCapture extends EventEmitter {
  constructor() {
    super();
    this.active = false;
  }

  start() {
    if (this.active) return;
    this.active = true;
    logger.info('OS-INPUT: InputCapture started (CDP mode)');
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    logger.info('OS-INPUT: InputCapture stopped');
  }

  injectFromCdp(event) {
    if (!this.active) return;

    switch (event.type) {
      case 'mouseMove':
        this._onMouseMove(event);
        break;
      case 'mouseDown':
        this.emit('mouseDown', { x: event.x, y: event.y, button: event.button });
        break;
      case 'mouseUp':
        this.emit('mouseUp', { x: event.x, y: event.y, button: event.button });
        break;
      case 'click':
        if ((event.button || 0) === 0) {
          this.emit('click', { x: event.x, y: event.y, button: 0, clickCount: event.clickCount || 1 });
        }
        break;
      case 'wheel':
        // Wheel — основной способ пользовательской прокрутки. Нормализует delta
        // ровно один раз и эмитит 'wheel' для controller (mapped mouseWheel
        // dispatch). НЕ превращает wheel в synthetic 'scroll': authoritative
        // document scroll остаётся отдельным каналом коррекции (window.scroll).
        this.emit('wheel', this._normalizeWheel(event));
        break;
      case 'scroll':
        // Сохраняем scrollX/scrollY как есть: document scroll в slave применяется
        // по абсолютному состоянию мастера (Runtime.callFunctionOn window.scrollTo).
        // clientX/clientY сохраняются для будущей поддержки контейнеров, но НЕ
        // являются условием допуска document scroll. Отсутствие числовых
        // scrollX/scrollY → controller безопасно пропускает событие.
        this.emit('scroll', {
          x: event.x,
          y: event.y,
          clientX: event.clientX,
          clientY: event.clientY,
          deltaX: event.deltaX || 0,
          deltaY: event.deltaY || 0,
          scrollX: event.scrollX,
          scrollY: event.scrollY,
        });
        break;
    }
  }

  // Нормализация delta происходит ровно один раз здесь. deltaMode: 0 — пиксели,
  // 1 — строки (×16 CSS px), 2 — страницы (×800 CSS px). Отсутствующий deltaMode
  // считается равным 0. Ненумерические delta и coordinates заменяются на 0.
  // После нормализации дальше передаётся deltaMode: 0.
  _normalizeWheel(event) {
    let deltaMode = event.deltaMode;
    if (typeof deltaMode !== 'number' || !Number.isFinite(deltaMode)) deltaMode = 0;

    let deltaX = typeof event.deltaX === 'number' && Number.isFinite(event.deltaX) ? event.deltaX : 0;
    let deltaY = typeof event.deltaY === 'number' && Number.isFinite(event.deltaY) ? event.deltaY : 0;
    if (deltaMode === 1) {
      deltaX = deltaX * 16;
      deltaY = deltaY * 16;
    } else if (deltaMode === 2) {
      deltaX = deltaX * 800;
      deltaY = deltaY * 800;
    }

    const clientX = typeof event.clientX === 'number' && Number.isFinite(event.clientX) ? event.clientX : 0;
    const clientY = typeof event.clientY === 'number' && Number.isFinite(event.clientY) ? event.clientY : 0;

    return {
      type: 'wheel',
      x: event.x,
      y: event.y,
      clientX,
      clientY,
      deltaX,
      deltaY,
      deltaMode: 0,
      ctrlKey: !!event.ctrlKey,
      altKey: !!event.altKey,
      shiftKey: !!event.shiftKey,
      metaKey: !!event.metaKey,
      scrollX: event.scrollX,
      scrollY: event.scrollY,
    };
  }

  _onMouseMove(data) {
    if (!this.active) return;
    this.emit('mouseMove', { x: data.x, y: data.y });
  }
}

const inputCapture = new InputCapture();

module.exports = { InputCapture, inputCapture };
