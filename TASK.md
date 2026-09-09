# TASK — документационный baseline MultiManager Server и отделение desktop legacy

## 0. Статус и назначение задачи

**Тип задачи:** документация и организация репозитория

**Production-код:** не изменяется

**API/DB/runtime behavior:** не изменяется

**Версия:** не изменяется

**Коммит:** только после отдельного одобрения пользователя

**Главный источник целевой архитектуры:** `TS.md`

Репозиторий MultiManager Server создан клонированием исходного desktop MultiManager. Целевое техническое задание и инструкции агентов уже обновлены под новый серверный продукт, но остальные документы всё ещё описывают desktop-приложение как актуальный продукт: Electron, Windows/macOS, native hooks, Multi-Control, window arranger, desktop packaging и старый локальный API.

Цель задачи — создать однозначный документационный baseline нового репозитория:

1. текущие публичные документы честно описывают новый MultiManager Server и переходное состояние;
2. старые desktop-документы сохранены в отдельном legacy-архиве;
3. Phase 0 и предварительные документы сохранены в history-разделе;
4. ни одно ещё не реализованное серверное поведение не объявлено готовым;
5. будущий разработчик не может принять унаследованный desktop-код или документацию за целевую архитектуру;
6. ссылки и источники истины согласованы.

Эта задача не начинает рефакторинг приложения. После неё репозиторий всё ещё может содержать и запускать унаследованный desktop-код, но документация должна ясно отличать этот факт от цели нового проекта.

## 1. Обязательные документы перед началом

Разработчик обязан полностью прочитать:

- `docs/AGENTS.md`;
- `docs/AGENTS_COMMON.md`;
- `docs/AGENTS_DEVELOPER.md`;
- `TS.md`;
- этот `TASK.md`.

Для понимания происхождения проекта прочитать:

- `docs/MultiManager_Server_TZ.md`;
- `docs/SPIKE_RESULT.md`;
- `docs/SPIKE_RESULT_PHASE0B.md`.

Phase-задания являются историческими входными материалами. Их инструкции не расширяют scope текущей задачи.

## 2. Подтверждённое текущее состояние

### 2.1. Целевая документация уже обновлена

Следующие файлы уже содержат новую архитектурную базу и не должны быть переписаны заново:

- `TS.md`;
- `docs/AGENTS.md`;
- `docs/AGENTS_COMMON.md`;
- `docs/AGENTS_ARCHITECT.md`;
- `docs/AGENTS_DEVELOPER.md`;
- `docs/AGENTS_REVIEWER.md`.

В рамках этой задачи в них разрешены только:

- исправление ссылок после переноса history/legacy документов;
- уточнение расположения источников истины;
- исправление обнаруженной опечатки без изменения требований.

Любое изменение архитектуры, security model, MVP scope, `BrowserRuntime`, lease, auth, API или DB требований выходит за scope.

### 2.2. Унаследованные актуальные пути

Сейчас следующие файлы описывают desktop MultiManager:

- `README.md`;
- `README.en.md`;
- `README.zh.md`;
- `ToDo.md`;
- `CHANGELOG.md`;
- `docs/API.md`;
- `docs/API.en.md`;
- `docs/API.zh.md`;
- `docs/DATABASE.md`;
- `docs/DATABASE.en.md`;
- `docs/DATABASE.zh.md`;
- `docs/DEPLOY.md`;
- `docs/CICD.md`;
- `docs/MULTI-CONTROL.md`;
- `gui/README.md`.

Их нельзя механически отредактировать заменой названия продукта: значительная часть содержания относится только к desktop-версии.

### 2.3. Исторические документы нового проекта

Следующие файлы являются историей исследования и подготовки:

- `docs/MultiManager_Server_TZ.md`;
- `docs/MultiManager_Server_Phase0_Agent_TASK.md`;
- `docs/MultiManager_Server_Phase0b_Agent_TASK.md`;
- `docs/SPIKE_RESULT.md`;
- `docs/SPIKE_RESULT_PHASE0B.md`.

Их содержание не является действующим production contract. Phase 0 принят владельцем проекта как `PASS / GO`.

### 2.4. Рабочее дерево

На момент подготовки задачи уже изменены:

- `TS.md`;
- все `docs/AGENTS*.md`.

Phase/history-файлы могут быть untracked. Это пользовательские материалы новой документационной базы. Их нельзя удалить, потерять или заменить старыми версиями из Git.

Перед началом разработчик обязан выполнить `git status --short` и сохранить все существующие изменения.

## 3. Scope

### 3.1. В scope

- создать архив desktop-документации;
- переместить туда старые документы с сохранением содержания;
- создать текущие документы MultiManager Server на прежних канонических путях;
- организовать Phase 0 и предварительные материалы как history;
- удалить обнаруженные персональные или стендовые credentials/идентификаторы из публикуемых исторических файлов;
- исправить Markdown-ссылки;
- обновить документационные индексы;
- проверить отсутствие ложных заявлений о готовой server implementation;
- добавить запись об этой документационной миграции в новый `CHANGELOG.md`.

### 3.2. Вне scope

Запрещено:

- изменять любые файлы в `src/`, кроме отсутствующей необходимости — такой необходимости в этой задаче нет;
- изменять Vue/Electron source в `gui/src/`;
- удалять Electron, Multi-Control, OS input, window arranger или их tests;
- изменять `package.json`, `package-lock.json`, `gui/package.json`, `gui/package-lock.json`;
- менять name, description или version пакетов;
- устанавливать/удалять dependencies;
- создавать Dockerfile/Compose для продукта;
- переносить spike runtime в основной репозиторий;
- создавать или менять API routes;
- менять DB schema или migrations;
- реализовывать auth, `BrowserRuntime`, lease, stream gateway, executor или scheduler;
- объявлять существующий desktop backend готовым MultiManager Server;
- писать подробные request/response DTO для ещё не реализованного `/api/v1`;
- создавать production deployment instructions;
- создавать commit, tag, branch, PR или release без отдельной команды пользователя;
- переписывать Git history.

## 4. Целевая структура документации

После задачи должна существовать структура:

```text
README.md
README.en.md
README.zh.md
TS.md
TASK.md
ToDo.md
CHANGELOG.md

docs/
├── AGENTS.md
├── AGENTS_COMMON.md
├── AGENTS_ARCHITECT.md
├── AGENTS_DEVELOPER.md
├── AGENTS_REVIEWER.md
├── API.md
├── API.en.md
├── API.zh.md
├── DATABASE.md
├── DATABASE.en.md
├── DATABASE.zh.md
├── DEPLOY.md
├── CICD.md
├── MULTI-CONTROL.md
├── history/
│   ├── README.md
│   ├── preliminary/
│   │   └── MultiManager_Server_TZ.md
│   └── phase0/
│       ├── README.md
│       ├── MultiManager_Server_Phase0_Agent_TASK.md
│       ├── MultiManager_Server_Phase0b_Agent_TASK.md
│       ├── SPIKE_RESULT.md
│       └── SPIKE_RESULT_PHASE0B.md
└── legacy/
    ├── README.md
    └── desktop/
        ├── README.md
        ├── README.en.md
        ├── README.zh.md
        ├── ToDo.md
        ├── CHANGELOG.md
        ├── docs/
        │   ├── API.md
        │   ├── API.en.md
        │   ├── API.zh.md
        │   ├── DATABASE.md
        │   ├── DATABASE.en.md
        │   ├── DATABASE.zh.md
        │   ├── DEPLOY.md
        │   ├── CICD.md
        │   └── MULTI-CONTROL.md
        └── gui/
            └── README.md

gui/
└── README.md
```

Зеркальная структура внутри `docs/legacy/desktop/` выбрана специально, чтобы относительные ссылки старого root README вида `docs/API.md` продолжали указывать на архивные документы.

## 5. Общие правила миграции

### 5.1. Сохранение legacy

Перед заменой текущих документов:

1. создать `docs/legacy/desktop/`;
2. перенести каждый старый документ в соответствующий зеркальный путь;
3. для tracked-файлов использовать `git mv`, где это возможно;
4. не копировать файл так, чтобы остались две независимые старые версии;
5. после переноса создать новый документ на исходном каноническом пути.

Архивные desktop-файлы сохраняются без редакторского переписывания. Допустимы только:

- удаление реальных credentials, персональных адресов и персональных absolute paths;
- исправление ссылки, которая сломалась именно из-за переноса;
- добавление явного предупреждения выполняется через общий `docs/legacy/README.md`, а не массовой вставкой banner в каждый архивный файл.

Не обновлять в архиве версии, функциональность, команды, terminology или статус реализации. Архив должен оставаться историческим снимком.

### 5.2. Текущие документы

Новые текущие документы:

- описывают MultiManager Server;
- используют русский как основной язык;
- отличают целевое состояние от реализованного;
- не содержат команд, которые ещё не работают в новом серверном продукте;
- не перечисляют desktop functionality как актуальную;
- не повторяют подробно `TS.md`;
- не используют значки `✅ реализовано` без подтверждения кодом нового server slice;
- не содержат старый номер версии продукта;
- не обещают обратную совместимость с desktop MultiManager.

### 5.3. History

Предварительное ТЗ и материалы Phase 0 переносятся без изменения технических результатов. Они не превращаются в текущие инструкции.

Известное персональное значение в конце `MultiManager_Server_Phase0_Agent_TASK.md` необходимо удалить или заменить на `[REDACTED]`. Не переносить его в новый файл, отчёт, diff summary или commit message.

Выполнить дополнительный поиск реальных:

- email addresses;
- public IP/host addresses;
- proxy usernames/passwords;
- bearer/API tokens;
- absolute paths с персональным username;
- wallet secrets.

Примерные или loopback-значения (`user@example.com`, `127.0.0.1`, `0.0.0.0`) сами по себе не являются секретами. Не удалять их механически, если они нужны историческому техническому контексту.

### 5.4. Line endings и encoding

- Все новые документы — UTF-8.
- Сохранить принятую Git-конвертацию LF/CRLF; предупреждение Git о будущей замене LF на CRLF само по себе не является ошибкой.
- `git diff --check` не должен сообщать trailing whitespace, conflict markers или лишнюю пустую строку в EOF.

## 6. Подробный план по файлам

### 6.1. Архивный индекс: docs/legacy/README.md

Создать документ:

```markdown
# Legacy documentation

Этот каталог содержит историческую документацию desktop MultiManager,
унаследованную при создании MultiManager Server.

Материалы не являются требованиями, API-контрактом, инструкцией сборки
или описанием текущего продукта. Действующая архитектура находится в
../../TS.md, текущая документация — в корне репозитория и docs/.
```

Дополнительно перечислить категории архива:

- root documentation;
- API;
- database;
- deployment/CI;
- Multi-Control;
- Electron GUI.

Не добавлять обещание поддержки legacy.

### 6.2. Исторический индекс: docs/history/README.md

Создать документ, который объясняет:

- каталог хранит исследования и решения до основной разработки;
- материалы могут содержать spike-only настройки;
- production requirements определяет `TS.md`;
- Phase 0 принят как доказательство жизнеспособности концепта;
- history не является backlog или текущим `TASK.md`.

Добавить ссылки:

- `preliminary/MultiManager_Server_TZ.md`;
- `phase0/README.md`.

### 6.3. Phase 0 index: docs/history/phase0/README.md

Обязательное содержание:

- цель Phase 0;
- итог владельца проекта: `PASS / GO`;
- подтверждены Linux/Xvfb, headful CloakBrowser, noVNC, удалённый доступ, CDP, persistence, proxy и два instance;
- production auth/TLS/resource management относятся к разработке, а не блокируют концепт;
- ссылки на оба задания и оба отчёта;
- предупреждение, что открытые ports, wildcard origins, no-auth VNC и другие spike-only решения нельзя копировать в production.

Не пересказывать все измерения и не исправлять исторические выводы отчётов через этот index.

### 6.4. Предварительное ТЗ

Переместить:

```text
docs/MultiManager_Server_TZ.md
  -> docs/history/preliminary/MultiManager_Server_TZ.md
```

`TS.md` является заменившим его текущим документом. В history index явно написать, что предварительное ТЗ superseded текущим `TS.md`.

Не создавать новый файл на старом пути, если все ссылки обновлены.

### 6.5. Phase 0 материалы

Переместить:

```text
docs/MultiManager_Server_Phase0_Agent_TASK.md
  -> docs/history/phase0/MultiManager_Server_Phase0_Agent_TASK.md

docs/MultiManager_Server_Phase0b_Agent_TASK.md
  -> docs/history/phase0/MultiManager_Server_Phase0b_Agent_TASK.md

docs/SPIKE_RESULT.md
  -> docs/history/phase0/SPIKE_RESULT.md

docs/SPIKE_RESULT_PHASE0B.md
  -> docs/history/phase0/SPIKE_RESULT_PHASE0B.md
```

Перед переносом/после него выполнить sanitization из §5.3. Уже применённые placeholders `[REDACTED_*]` сохранить.

### 6.6. Root README.md

Старый файл переместить:

```text
README.md -> docs/legacy/desktop/README.md
```

Новый `README.md` написать заново. Обязательная структура:

```markdown
# MultiManager Server

## Статус проекта
## Назначение
## Подтверждённый концепт
## Целевая архитектура
## MVP
## Что не входит в продукт
## Состояние репозитория
## Документация
## Порядок разработки
## Безопасность
## Лицензия
```

Требования к содержанию:

#### Статус проекта

- новый самостоятельный проект;
- стадия: архитектура и переход от унаследованного кода;
- production release пока отсутствует;
- Phase 0 завершена с `PASS / GO`;
- наличие source-кода старого приложения не означает готовность сервера.

#### Назначение

Кратко описать удалённое управление CloakBrowser, profiles, interactive stream, automation, runs и scheduler.

#### Подтверждённый концепт

Перечислить только подтверждённые результаты Phase 0:

- Linux/Xvfb;
- headful CloakBrowser;
- noVNC с другой машины;
- CDP + Playwright одновременно;
- extensions;
- proxy;
- persistent profile;
- два изолированных instance.

Сослаться на `docs/history/phase0/README.md`.

#### Целевая архитектура

Дать небольшую схему или 5–8 пунктов. Не дублировать 1500 строк `TS.md`.

Обязательно упомянуть:

- Web UI;
- Server API/WebSocket;
- `BrowserRuntime`;
- `LocalXvfbRuntime`;
- profile lease;
- external trusted automation.

#### MVP

Дать краткий пользовательский scope со ссылкой на `TS.md`.

#### Что не входит

Явно перечислить Electron, Windows/macOS server, Multi-Control, OS hooks, window arranger, WebRTC/Kubernetes/PostgreSQL в MVP.

#### Состояние репозитория

Честно объяснить:

- repository cloned from desktop MultiManager;
- legacy modules пока ещё физически присутствуют;
- текущие `package.json` scripts и GUI могут оставаться desktop-oriented;
- они будут удаляться отдельными задачами;
- server quick start пока отсутствует.

Не помещать старые команды `npm start`, Electron build или API examples в новый README как инструкции нового продукта.

#### Документация

Добавить рабочие ссылки:

- `TS.md`;
- `TASK.md`;
- `docs/AGENTS.md`;
- `docs/API.md`;
- `docs/DATABASE.md`;
- `docs/DEPLOY.md`;
- `docs/history/README.md`;
- `docs/legacy/README.md`;
- `ToDo.md`;
- `CHANGELOG.md`.

#### Порядок разработки

Объяснить, что одна согласованная задача хранится в `TASK.md`, а реализованное поведение обновляет профильные документы.

#### Безопасность

Кратко:

- spike configuration не production-safe;
- CDP/VNC не должны быть публичными;
- noVNC production access требует auth и TLS;
- реальные credentials/secrets не добавляются в repository.

#### Лицензия

Не выдумывать новую лицензию. Если в репозитории нет отдельного подтверждённого LICENSE/решения, написать нейтрально: условия лицензирования будут определены владельцем проекта. Не копировать сомнительное утверждение старого README.

### 6.7. README.en.md и README.zh.md

Старые файлы переместить:

```text
README.en.md -> docs/legacy/desktop/README.en.md
README.zh.md -> docs/legacy/desktop/README.zh.md
```

На исходных путях создать короткие документы соответствующего языка.

Каждый должен содержать:

- название MultiManager Server;
- статус: early development / architecture and migration stage;
- Linux-only target;
- Phase 0 concept validated;
- предупреждение, что desktop code remains temporarily;
- указание, что русский `README.md` и `TS.md` являются текущими primary documents;
- ссылки на `README.md` и `TS.md`;
- отсутствие поддерживаемого production quick start.

Не делать полный перевод `TS.md` в рамках этой задачи. Не оставлять старые версии продукта, Electron build instructions или desktop API examples.

### 6.8. API documentation

Архивировать:

```text
docs/API.md    -> docs/legacy/desktop/docs/API.md
docs/API.en.md -> docs/legacy/desktop/docs/API.en.md
docs/API.zh.md -> docs/legacy/desktop/docs/API.zh.md
```

Создать новый `docs/API.md` со структурой:

```markdown
# API MultiManager Server

## Статус
## Целевые принципы
## Планируемые группы ресурсов
## Правила документирования
## Legacy API
```

Требования:

- явно написать, что стабильный server API ещё не реализован;
- target prefix `/api/v1` взят из `TS.md`;
- перечислить resource groups без выдуманных DTO:
  auth, profiles, browser instances/stream tickets, proxies, extensions,
  cookies, projects, runs/tasks, schedules, logs, health;
- указать общий целевой error envelope ссылкой/кратким примером из `TS.md`;
- сообщить, что точные endpoints появляются в этом файле только одновременно с кодом и tests;
- дать ссылку на архивный desktop API;
- не документировать унаследованный unversioned API как поддерживаемый server contract.

`docs/API.en.md` и `docs/API.zh.md` заменить короткими notices соответствующего языка:

- server API is not stable/implemented yet;
- Russian `API.md` is primary;
- old desktop API archived;
- ссылки на текущий `API.md`, `TS.md` и соответствующий архивный перевод.

### 6.9. Database documentation

Архивировать:

```text
docs/DATABASE.md    -> docs/legacy/desktop/docs/DATABASE.md
docs/DATABASE.en.md -> docs/legacy/desktop/docs/DATABASE.en.md
docs/DATABASE.zh.md -> docs/legacy/desktop/docs/DATABASE.zh.md
```

Создать новый `docs/DATABASE.md`:

```markdown
# База данных MultiManager Server

## Статус
## Целевые требования
## Целевые сущности
## Правила изменения схемы
## Legacy schema
```

Требования:

- указать, что текущая server schema ещё не утверждена реализацией;
- SQLite + WAL + foreign keys — целевая база MVP;
- перечислить сущности из `TS.md`, включая разделение `profiles`,
  `browser_instances` и `profile_leases`;
- не писать конкретные CREATE TABLE, columns или migration numbers до реализации;
- указать обязательность migration versioning, backup, integrity и rollback;
- дать ссылку на старую desktop schema;
- не утверждать, что старая destructive scheduler migration является server migration.

`docs/DATABASE.en.md` и `docs/DATABASE.zh.md` заменить короткими notices с ссылками на русскую версию, `TS.md` и legacy translation.

### 6.10. Deployment documentation

Архивировать:

```text
docs/DEPLOY.md -> docs/legacy/desktop/docs/DEPLOY.md
```

Создать новый `docs/DEPLOY.md`:

```markdown
# Развёртывание MultiManager Server

## Статус
## Целевая платформа
## Подтверждённый spike
## Целевая deployment boundary
## Требования production deployment
## Что будет добавлено реализацией
## Legacy deployment
```

Требования:

- написать, что поддерживаемой production server deployment procedure пока нет;
- Linux-only;
- не копировать команды spike как production quick start;
- дать ссылку на Phase 0 history;
- кратко перечислить persistent roots, reverse proxy/TLS, закрытый CDP/VNC,
  non-root runtime и resource limits со ссылкой на `TS.md`;
- перечислить будущие артефакты без утверждения об их наличии:
  Dockerfile/Compose, `.env.example`, health checks, backup/restore;
- дать ссылку на legacy desktop deployment;
- полностью исключить из текущего документа NSIS, portable, DMG, AppImage и native hooks build.

### 6.11. CI/CD

Архивировать:

```text
docs/CICD.md -> docs/legacy/desktop/docs/CICD.md
```

Создать новый `docs/CICD.md`:

- статус: server pipeline ещё не реализован;
- источник команд — фактические package scripts и будущие задачи;
- обязательные будущие gates: tests, lint/typecheck если настроены,
  image/container build, secret scan, dependency audit, Linux runtime smoke;
- release/deploy не выполняются автоматически до отдельного решения;
- не описывать Electron artifacts или desktop update process;
- дать ссылку на legacy CI/CD.

Документ остаётся кратким. Не проектировать конкретного CI provider или YAML.

### 6.12. Multi-Control

Архивировать:

```text
docs/MULTI-CONTROL.md
  -> docs/legacy/desktop/docs/MULTI-CONTROL.md
```

На исходном пути создать tombstone:

```markdown
# Multi-Control — исключённый desktop-компонент

Multi-Control не входит в MultiManager Server и будет удалён из исходного
кода отдельной задачей. Документ сохранён только в legacy archive:
[desktop Multi-Control](legacy/desktop/docs/MULTI-CONTROL.md).

Наличие старого кода до завершения очистки не делает функцию частью продукта.
```

Не переносить архитектуру Multi-Control в текущие документы.

### 6.13. gui/README.md

Архивировать:

```text
gui/README.md -> docs/legacy/desktop/gui/README.md
```

Создать новый `gui/README.md`:

- `gui/` сейчас содержит унаследованный Electron + Vue код;
- Electron main/preload/build не входят в целевой продукт;
- потенциально переиспользуется только browser-compatible Vue renderer,
  stores/components/utilities после аудита;
- каталог не является готовым Web UI MultiManager Server;
- старые Electron dev/build команды не являются server quick start;
- ссылка на `../TS.md` и legacy GUI README.

Не изменять файлы внутри `gui/src/` и manifests.

### 6.14. ToDo.md

Старый файл переместить:

```text
ToDo.md -> docs/legacy/desktop/ToDo.md
```

Создать новый `ToDo.md` как краткий backlog, не как план текущей задачи.

Обязательная структура:

```markdown
# MultiManager Server — будущие задачи

## Правила списка
## Ближайшие кандидаты после текущей задачи
## Browser runtime
## Web UI
## Automation и scheduler
## Production hardening
## Отложенные архитектурные решения
```

Ближайшие кандидаты:

1. установить зависимости и зафиксировать test baseline унаследованного кода;
2. удалить Multi-Control, OS input и window arranger;
3. отделить browser-compatible Vue renderer от Electron;
4. выделить `BrowserRuntime`;
5. реализовать `LocalXvfbRuntime` vertical slice.

Это кандидаты, а не утверждённый порядок и не разрешение на реализацию.

Не переносить старые задачи про cross-platform window arranger, desktop tray,
portable installer или cloud sync как актуальный roadmap нового MVP.

Future-раздел должен соответствовать §32 `TS.md`: WebRTC, distributed workers,
PostgreSQL/control plane, multi-tenant SaaS, billing, untrusted automation,
autoscaling и legacy import.

### 6.15. CHANGELOG.md

Старый файл переместить:

```text
CHANGELOG.md -> docs/legacy/desktop/CHANGELOG.md
```

Создать новый:

```markdown
# Changelog — MultiManager Server

Все существенные изменения нового проекта документируются в этом файле.
История desktop MultiManager сохранена в
[legacy changelog](docs/legacy/desktop/CHANGELOG.md).

## Unreleased

### Changed

- Проектная и агентская документация переведена на самостоятельную
  архитектуру MultiManager Server; desktop-документация отделена в legacy.
```

Не переносить старые номера версий в новый changelog. Не назначать новую версию.

### 6.16. TS.md и AGENTS

После перемещения history/legacy файлов обновить только ссылки:

- в `TS.md` заменить ссылки на Phase 0 documents их новыми history paths;
- в `docs/AGENTS.md` указать `docs/history/` как источник исторических исследований;
- в `docs/AGENTS.md` явно указать, что `docs/legacy/` не является источником текущих требований;
- при необходимости обновить аналогичную строку в `docs/AGENTS_COMMON.md`.

Не менять остальные формулировки.

## 7. Порядок выполнения

Выполнять последовательно:

1. Прочитать обязательные документы.
2. Снять `git status --short` и список tracked/untracked документов.
3. Зафиксировать контрольный список исходных файлов и их размеры.
4. Выполнить поиск secrets/personal identifiers.
5. Создать каталоги `docs/legacy/desktop/` и `docs/history/`.
6. Перенести legacy root documents в зеркальную структуру.
7. Перенести legacy docs и GUI README.
8. Перенести preliminary/Phase 0 history.
9. Выполнить разрешённую sanitization персональных данных.
10. Создать legacy/history indices.
11. Создать новый root README и translation notices.
12. Создать текущие API/DB/DEPLOY/CICD документы.
13. Создать Multi-Control tombstone и GUI transition README.
14. Создать новый ToDo и CHANGELOG.
15. Обновить ссылки в TS/AGENTS.
16. Проверить все текущие документы ручным чтением.
17. Выполнить проверки §9.
18. Заполнить checklist §11 только фактическими результатами.
19. Передать изменения пользователю без коммита.

Не создавать новые документы путём частичного редактирования старых до того,
как сохранена их архивная версия.

## 8. Требования к ссылкам

### 8.1. Текущие документы

Все relative links из:

- root `README*.md`;
- `TS.md`;
- `ToDo.md`;
- `CHANGELOG.md`;
- `docs/AGENTS*.md`;
- новых `docs/API*.md`, `DATABASE*.md`, `DEPLOY.md`, `CICD.md`,
  `MULTI-CONTROL.md`;
- `docs/history/*.md`;
- `gui/README.md`;

должны разрешаться в существующие файлы или anchors.

### 8.2. Legacy

Относительные ссылки внутри зеркально перенесённых legacy-документов SHOULD
сохраниться за счёт структуры. Если ссылка указывает на файл, который не
архивируется, допускается:

- адресно исправить ссылку на текущий/архивный файл;
- либо оставить текст без ссылки с пометкой, что artifact не сохранён.

Не переписывать весь legacy ради идеальной навигации.

### 8.3. Запрещённые ссылки

Текущие документы не должны ссылаться на legacy API/DB/DEPLOY как на действующий
contract. Ссылка допустима только с явной подписью «legacy», «исторический» или
«унаследованный desktop».

## 9. Проверка

### 9.1. Git

Выполнить:

```powershell
git status --short
git diff --check
git diff --name-status
```

Проверить:

- production source и manifests не изменены;
- все ожидаемые moves/additions видны;
- существующие пользовательские изменения TS/AGENTS сохранены;
- Phase/history материалы не потеряны;
- нет случайных binary/runtime/log/profile файлов.

### 9.2. Структура

Проверить наличие каждого пути из §4. Не ограничиваться визуальным просмотром
директории.

Проверить отсутствие старых документов на неправильных путях, кроме новых
replacement-файлов.

### 9.3. Legacy isolation

В текущей документации вне `docs/legacy/` выполнить поиск:

- `Electron`;
- `electron-builder`;
- `NSIS`;
- `Portable`;
- `DMG`;
- `AppImage`;
- `Multi-Control`;
- `window arranger`;
- `native hooks`;
- `Windows`;
- `macOS`.

Совпадения допустимы только:

- в явных списках исключённого functionality;
- в описании переходного состояния;
- в tombstone;
- в history;
- в `TS.md` как non-goals/legacy transition.

Каждое совпадение просмотреть вручную. Цель не состоит в нулевом числе
совпадений.

### 9.4. Ложные обещания

Проверить текущие документы на команды и утверждения:

- `npm start`;
- `npm run build`;
- `docker compose up`;
- `GET /api`;
- `POST /api`;
- `✅`;
- `implemented`;
- `production-ready`;
- `stable API`.

Каждое совпадение должно либо отсутствовать, либо явно относиться к history,
legacy или будущему требованию. Новый README/API/DEPLOY не должен предлагать
неработающий server quick start.

### 9.5. Персональные данные и secrets

По всему текущему и архивному Markdown выполнить поиск:

- email-like strings;
- IPv4/IPv6 и hostnames;
- `password`, `token`, `secret`, `proxy` рядом с concrete values;
- `C:\\Users\\<name>`;
- `/home/<name>`;
- URI с `user:password@`.

Не удалять безопасные examples и loopback автоматически. Проверить контекст.

Известное персональное значение в историческом Phase 0 task должно отсутствовать.
Ранее отредактированные proxy placeholders в Phase 0b result должны остаться
замаскированными.

### 9.6. Markdown links

Проверить относительные Markdown links программно или отдельным проверяемым
скриптом без добавления новой dependency. Anchor-only и external links можно
проверить отдельно.

Минимум:

- извлечь relative `[text](path)` links;
- URL-decode path;
- разрешить path относительно документа;
- игнорировать `http://`, `https://`, `mailto:` и anchors;
- сообщить каждый отсутствующий target;
- исправить все ошибки в текущих документах;
- legacy broken links перечислить, если их невозможно исправить без изменения
  исторического смысла.

### 9.7. Тесты

Unit/integration tests приложения для этой чисто документационной задачи не
требуются. Не устанавливать dependencies только ради запуска tests.

Если разработчик всё же запускает tests, их результат не заменяет проверки
структуры, ссылок и содержания документации.

## 10. Acceptance criteria

Задача принимается только если:

1. Новый `README.md` однозначно описывает MultiManager Server.
2. README не выдаёт унаследованный desktop-код за готовый server product.
3. README не содержит неработающего server quick start.
4. Русский README ссылается на TS, TASK, AGENTS, API, DB, deployment, history,
   legacy, ToDo и changelog.
5. English/Chinese README не содержат старой desktop документации и честно
   указывают статус перевода.
6. Старые root README сохранены в legacy.
7. Старые API documents сохранены в legacy.
8. Текущий API.md не выдумывает endpoints/DTO и указывает отсутствие stable API.
9. Старые DB documents сохранены в legacy.
10. Текущий DATABASE.md не утверждает наличие ещё не реализованной server schema.
11. Старый desktop deployment сохранён в legacy.
12. Текущий DEPLOY.md не содержит desktop build и не обещает готовый deployment.
13. Текущий CICD.md не описывает Electron release.
14. Полный Multi-Control document находится только в legacy, а текущий путь
    содержит короткий tombstone.
15. Старый GUI README сохранён, новый объясняет переход к web UI.
16. Старый ToDo сохранён, новый соответствует MultiManager Server.
17. Старый changelog сохранён, новый не присваивает server version.
18. Preliminary/Phase 0 documents находятся в `docs/history/`.
19. Phase 0 history index фиксирует принятый итог `PASS / GO`.
20. Персональный email из Phase 0 task удалён/замаскирован.
21. Proxy addresses/credentials в Phase 0b остаются замаскированными.
22. `TS.md` и AGENTS сохраняют согласованное содержание; изменены только ссылки.
23. Все текущие relative Markdown links существуют.
24. Legacy broken links либо исправлены, либо перечислены в отчёте.
25. Production source, tests, manifests, lock-files и version не изменены.
26. `git diff --check` проходит.
27. Изменения переданы пользователю без commit.

## 11. Checklist выполнения

Разработчик отмечает пункты только после фактической проверки:

- [ ] Снят исходный Git status, пользовательские изменения сохранены.
- [ ] Создан зеркальный legacy archive.
- [ ] Архивированы root README и переводы.
- [ ] Архивированы API документы и переводы.
- [ ] Архивированы DB документы и переводы.
- [ ] Архивированы DEPLOY, CICD и MULTI-CONTROL.
- [ ] Архивированы старые ToDo и CHANGELOG.
- [ ] Архивирован старый GUI README.
- [ ] Preliminary и Phase 0 материалы организованы в history.
- [ ] Персональные значения в history проверены и отредактированы.
- [ ] Созданы legacy/history indices.
- [ ] Создан новый root README.
- [ ] Созданы README translation notices.
- [ ] Создан текущий API baseline и translation notices.
- [ ] Создан текущий DATABASE baseline и translation notices.
- [ ] Создан текущий DEPLOY baseline.
- [ ] Создан текущий CICD baseline.
- [ ] Создан Multi-Control tombstone.
- [ ] Создан GUI transition README.
- [ ] Создан новый ToDo.
- [ ] Создан новый CHANGELOG.
- [ ] Обновлены history/legacy ссылки в TS и AGENTS.
- [ ] Проверены текущие Markdown links.
- [ ] Проверены legacy links.
- [ ] Проверены secrets/personal identifiers.
- [ ] Проверены ложные claims и старые quick-start команды.
- [ ] Проверен итоговый diff и scope.
- [ ] `git diff --check` проходит.

## 12. Риски и способы контроля

### 12.1. Потеря старой документации

Риск: старый файл будет перезаписан до архивации.

Контроль:

- сначала move в зеркальный legacy path;
- затем создать replacement;
- сверить список и размеры файлов;
- проверить `git diff --name-status`.

### 12.2. Legacy воспринимается как текущий contract

Контроль:

- отдельный `docs/legacy/README.md`;
- слово legacy в ссылках;
- AGENTS исключает legacy из источников истины;
- текущие API/DB/DEPLOY не ссылаются на архив как на действующий contract.

### 12.3. Ложное описание реализации

Контроль:

- формулировки «цель», «планируется», «ещё не реализовано»;
- отсутствие quick start;
- отсутствие конкретных server DTO/schema до появления кода;
- ручное чтение README/API/DB/DEPLOY.

### 12.4. Повреждение уже согласованного TS

Контроль:

- TS меняется только адресно для ссылок;
- diff TS просматривается отдельно;
- архитектурные разделы не переформулируются.

### 12.5. Персональные данные в архиве

Контроль:

- поиск patterns;
- ручная проверка совпадений;
- placeholders вместо реальных значений;
- не повторять удалённые значения в отчёте.

### 12.6. Broken links после перемещения

Контроль:

- зеркальная desktop structure;
- программная проверка relative links;
- ручная проверка documentation index.

### 12.7. Разрастание scope

Контроль:

- не исправлять код из-за найденного несоответствия;
- найденные технические проблемы добавить только кратким кандидатом в ToDo;
- не менять manifests/version/build;
- не начинать следующую фазу.

## 13. Финальный отчёт разработчика

Финальное сообщение пользователю должно содержать:

1. краткое описание нового documentation baseline;
2. перечень архивированных категорий;
3. перечень созданных текущих документов;
4. подтверждение сохранности TS/AGENTS;
5. результат link check;
6. результат secrets/personal-data check без цитирования удалённых значений;
7. результат `git diff --check`;
8. список файлов вне documentation scope, если они неожиданно изменены;
9. подтверждение, что production code, dependencies, version и DB не менялись;
10. подтверждение отсутствия commit.

Не вставлять большие документы или полный diff в чат.

## 14. Definition of Done

Работа завершена, когда:

- текущая документация однозначно относится к MultiManager Server;
- desktop documentation сохранена и изолирована в legacy;
- preliminary/Phase 0 материалы сохранены в history;
- README/API/DB/DEPLOY не заявляют несуществующую реализацию;
- документационные источники истины согласованы;
- персональные значения проверены и отредактированы;
- все текущие ссылки работают;
- согласованные TS и AGENTS не изменены по смыслу;
- application source, tests, dependencies, schema и version не затронуты;
- все acceptance criteria выполнены;
- checklist заполнен фактическими результатами;
- пользователь получил изменения для проверки без commit.
