# Phase 0 — Browser Streaming Spike

## Цель

Phase 0 выполнялся как технический spike до начала основной разработки.
Цель — подтвердить жизнеспособность архитектуры:

```text
Linux/Docker
    -> Xvfb
    -> CloakBrowser (headful)
    -> x11vnc/noVNC
    -> удалённый пользователь

CloakBrowser
    -> CDP
    -> Playwright/stAuto0
```

## Итог владельца проекта

**PASS / GO** — концепт подтверждён, переход к разработке обоснован.

## Подтверждённые результаты

- **Linux/Xvfb** — CloakBrowser запускается на виртуальном X-дисплее
- **Headful CloakBrowser** — реальный браузер, а не headless-режим
- **noVNC с другой машины** — удалённый интерактивный доступ работает
- **CDP + Playwright одновременно** — automation подключается к запущенному браузеру
- **Extensions** — расширения загружаются и работают
- **Proxy** — прокси-конфигурация функционирует
- **Persistent profile** — состояние переживает пересоздание контейнера
- **Два изолированных instance** — независимые профили работают параллельно

## Production boundary

Результаты Phase 0 разрешают переход к разработке, но **не являются
production-решением**. Production auth, TLS, resource management,
network isolation и tenant isolation относятся к разработке серверного
продукта.

Открытые ports, wildcard origins, no-auth VNC и другие spike-only
решения **нельзя копировать в production** — они применимы только в
доверенной среде разработки/тестирования.

## Материалы

### Задания

- [MultiManager_Server_Phase0_Agent_TASK.md](MultiManager_Server_Phase0_Agent_TASK.md) —
  spike CloakBrowser on Linux/Xvfb with noVNC, CDP и persistent profile
- [MultiManager_Server_Phase0b_Agent_TASK.md](MultiManager_Server_Phase0b_Agent_TASK.md) —
  закрытие пробелов: proxy, clipboard, persistence, два instance, метрики

### Отчёты

- [SPIKE_RESULT.md](SPIKE_RESULT.md) — результат Phase 0
- [SPIKE_RESULT_PHASE0B.md](SPIKE_RESULT_PHASE0B.md) — результат Phase 0b

## Preliminary materials

Предварительное ТЗ, предшествующее текущему [TS.md](../../../TS.md):
[MultiManager_Server_TZ.md](../preliminary/MultiManager_Server_TZ.md)
