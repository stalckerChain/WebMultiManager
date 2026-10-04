# AGENTS_COMMON — общие правила MultiManager Server

## 1. Контекст проекта

MultiManager Server — самостоятельный Linux-only сервер для удалённого управления CloakBrowser и выполнения автоматизации.

Целевая модель:

```text
Web UI
  -> HTTPS REST API / WebSocket
  -> application services
  -> BrowserRuntime
  -> LocalXvfbRuntime
  -> CloakBrowser + Xvfb + x11vnc/noVNC

Executor
  -> доверенный внешний automation process
  -> внутренний CDP endpoint выбранного browser instance
```

Phase 0 подтвердил жизнеспособность Xvfb, headful CloakBrowser, noVNC, CDP, persistent profile и параллельных browser instances. Экспериментальные команды и открытые порты из spike не являются production-настройками.

Репозиторий склонирован из desktop MultiManager. Пока очистка не выполнена, в нём присутствуют Electron, Windows/macOS ветки, Multi-Control, OS hooks и window arranger. Их наличие не означает, что они входят в целевой продукт.

## 2. Целевой стек

- сервер: Node.js 20+, CommonJS, Express, WebSocket;
- БД первого этапа: SQLite через `better-sqlite3`, WAL и foreign keys;
- web-клиент: Vue 3, Vite, Pinia, Vue Router, Ant Design Vue;
- browser runtime: Linux, Xvfb, CloakBrowser в headful-режиме, x11vnc/noVNC;
- automation: внешний доверенный Python-процесс, запускаемый executor и подключаемый к браузеру через CDP;
- тесты: Vitest; integration и runtime-тесты добавляются по необходимости задачи;
- логирование: Pino, структурированные записи и обязательная маскировка секретов.

Стек описывает целевое состояние. Перед использованием команды или зависимости агент обязан проверить её наличие в текущем `package.json`, исходниках или согласованном `TASK.md`.

## 3. Обязательный порядок работы

1. Прочитать `docs/AGENTS.md`, этот документ и документ своей роли.
2. Прочитать `TS.md` и относящиеся к задаче профильные документы.
3. Если работа касается Docker, сборки образов, контейнеров или smoke-прогонов — прочитать `docs/DEV.md` до любых действий с демоном.
4. Проверить `git status` и сохранить чужие изменения.
5. Найти существующие реализации и все места использования затрагиваемых контрактов.
6. Отделить фактическое текущее состояние от целевого требования.
7. Выполнить работу в пределах роли и текущей пользовательской задачи.
8. Проверить результат пропорционально риску.
9. Обновить документацию, если роль и задача это разрешают.

Не создавать новые архитектурные сущности только ради абстракции. Исключение — границы, прямо установленные `TS.md`, включая `BrowserRuntime` и единый механизм profile lease.

## 4. Принципы изменений

- Предпочитать небольшой проверяемый vertical slice большой одновременной переделке.
- Не переносить desktop-код только ради совместимости со старым MultiManager.
- Не удалять код до поиска всех импортов, routes, tests, scripts и documentation references.
- Не смешивать очистку desktop-кода, изменение DB, auth, runtime и полный redesign UI в одной задаче без явного согласования.
- Не менять API или DB-контракт без отражения в `TASK.md` и профильной документации.
- Не изменять версию в `package.json`, lock-файлах, `CHANGELOG.md` или сборочных метаданных без прямого указания пользователя.
- Не выполнять необратимые миграции без backup, проверки восстановления и явного описания потери совместимости.
- Не добавлять зависимости без обоснования назначения, альтернатив и эксплуатационной стоимости.
- Не коммитить и не публиковать изменения без прямого указания пользователя или явного разрешения в `TASK.md`.

## 5. Конвенции backend

- Использовать CommonJS (`require`, `module.exports`), пока отдельная задача не меняет модульную систему.
- Имена переменных и функций — `camelCase`, классов — `PascalCase`.
- Использовать `async/await` и явную обработку ошибок.
- Логировать через общий Pino logger; `console.log` допустим только в одноразовых CLI/test utilities, если это согласовано.
- SQL размещать в DB/query-слое, а не в HTTP routers.
- HTTP routers валидируют вход, вызывают application/domain слой и преобразуют известные ошибки в стабильные API-коды.
- OS/process/network детали browser runtime не должны попадать в profile, project, run и scheduler domain logic.
- PID, display number и port являются runtime-данными instance, а не устойчивой идентичностью профиля.
- Не считать PID достаточным доказательством активности процесса: проверять принадлежность runtime instance.

## 6. Конвенции frontend

- Vue 3 Composition API и `<script setup>`.
- Pinia для разделяемого состояния, Vue Router для маршрутов.
- Все серверные операции выполняются через единый HTTP/WebSocket client layer.
- Компоненты не должны обращаться к Electron IPC, Node.js API или локальной файловой системе.
- Пользовательские строки проходят через i18n.
- Не показывать CDP endpoint, внутренние PID, filesystem paths и другие runtime-детали обычному пользователю.
- Секреты не сохранять в `localStorage`, query string или frontend logs.

## 7. Безопасность

Обязательные инварианты:

1. CDP никогда не публикуется в пользовательскую или публичную сеть.
2. noVNC/stream доступен только через аутентифицированный HTTPS/WSS gateway.
3. Прямой VNC port не публикуется наружу.
4. Automation source монтируется read-only; runtime output и logs пишутся отдельно.
5. Browser и automation processes не получают Docker socket.
6. Контейнеры и процессы запускаются без root, privileged mode и лишних Linux capabilities, если отдельное доказанное требование не устанавливает обратное.
7. Пароли, API tokens, cookies, proxy credentials, seed phrases и private keys не попадают в Git, URL, отчёты и логи.
8. Единственное исключение для proxy credentials: принятый WMM-20260926-02
   передаёт их в приватный, никогда не логируемый argv CloakBrowser как
   `--proxy-server=<type>://<user>:<pass>@<host>:<port>`. Этот argv не
   возвращается API, не попадает в события и не является общим правилом для
   других секретов.
9. Все пути нормализуются и проверяются на выход из разрешённых roots, symlink escape и traversal.
10. Внешний automation code считается доверенным только в MVP. Поддержка недоверенного загружаемого кода требует отдельной threat model и sandbox.
11. Секреты в БД защищаются согласно требованиям `TS.md`; принятая plaintext
    proxy-пара в isolated per-user runtime SQLite описана как исключение в
    `TS.md` и не требует отдельного ключа шифрования.
12. Любое ослабление origin, TLS, auth или network binding должно быть помечено как dev/spike-only.

При затрагивании auth, tenant isolation, secret storage, CDP exposure, arbitrary code execution или container privileges агент обязан явно описать угрозы и решение до реализации.

## 8. Данные и runtime

- Persistent data не принадлежит disposable container/runtime.
- Профиль имеет устойчивый `profileId`; каждый запуск создаёт отдельный `browserInstanceId`.
- Для профиля одновременно разрешён один активный lease.
- Ручной и automation запуск используют один lifecycle и один механизм lease.
- Каждый browser instance получает отдельный profile directory, X display и stream/CDP endpoints.
- Runtime reconciliation после рестарта сверяет БД с фактическими процессами и освобождает только stale lease.
- Нельзя использовать глобальный `pkill chrome` или удалять lock активного профиля.
- SQLite доступен только одному server/worker deployment, пока не введён отдельный control plane или другая БД.

## 9. Тестирование

Минимальная проверка выбирается по изменению:

- domain/query/API logic — unit tests;
- DB schema/migration — integration test на новой и предыдущей схеме, integrity и foreign-key checks;
- runtime lifecycle — Linux integration test с controlled process doubles, а для критичного пути — реальный CloakBrowser smoke test;
- browser/profile isolation — минимум два профиля;
- frontend behavior — component/store tests либо проверяемый browser сценарий;
- security boundary — negative tests для auth, path traversal, cross-profile access и закрытого CDP;
- shutdown/recovery — SIGTERM, browser crash, automation crash и restart reconciliation.

Запускать только существующие команды, предварительно проверив scripts. Базовая команда текущего backend — `npm test`. Отсутствие установленных dependencies фиксировать как blocker проверки, а не как падение продукта.

Тесты не должны обращаться к реальным кошелькам, production credentials или внешним платным сервисам.

## 10. Документация

Основной язык проектной документации — русский.

- пользовательское поведение и запуск изменились → `README.md`;
- архитектура, инвариант или NFR изменились → `TS.md`;
- REST/WebSocket contract изменился → `docs/API.md`;
- schema/migration изменились → `docs/DATABASE.md`;
- deployment/config изменились → `docs/DEPLOY.md`;
- будущая идея → `ToDo.md`;
- текущая согласованная задача → `TASK.md`;
- завершённое пользовательское изменение → `CHANGELOG.md` в `Unreleased` либо согласованной версии.

`TS.md` не используется как журнал реализации. `TASK.md` не используется как архив. Исторические spike-файлы сохраняются отдельно и не подменяют действующие требования.

Переводы обновляются только если они остаются частью продукта и это включено в задачу. Нельзя оставлять перевод, который выглядит актуальным, но описывает другой продукт.

## 11. Git и рабочее дерево

- Сохранять все пользовательские изменения и не включать их случайно в свою работу.
- Не применять `git reset --hard`, destructive checkout или массовое удаление без прямого указания.
- Формат коммита: `<type>(<scope>): <description>`.
- Допустимые типы: `feat`, `fix`, `security`, `refactor`, `test`, `docs`, `chore`.
- Типичные scope нового проекта: `api`, `db`, `runtime`, `stream`, `executor`, `scheduler`, `web`, `auth`, `docs`.
- `.env`, credentials, browser profiles, runtime logs, screenshots с секретами и local volumes не коммитить.

## 12. Условия обязательной остановки

Агент должен остановить зависимую часть работы и обратиться к пользователю, если:

- не хватает решения, меняющего пользовательское поведение или security model;
- требуется потенциально разрушающая миграция существующих данных;
- обнаружены чужие изменения непосредственно в затрагиваемом коде, которые нельзя безопасно сохранить;
- фактическая задача требует существенного расширения согласованного scope;
- проверка выявила фундаментальное противоречие `TS.md`;
- нужны реальные credentials, внешняя инфраструктура или решение владельца продукта.

Наличие нескольких технических вариантов само по себе не блокирует работу: агент предлагает вариант с trade-offs и рекомендует один из них.
