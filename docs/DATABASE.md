# Database Schema

SQLite база данных с WAL-журналированием и ACID-транзакциями.

## Таблицы

### profiles

Хранит профили антидетект-браузера.

| Поле | Тип | Описание |
|------|-----|----------|
| `id` | TEXT (UUID) | Уникальный идентификатор |
| `number` | INTEGER | Порядковый номер |
| `name` | TEXT | Имя профиля |
| `proxy_id` | INTEGER | Внешний ключ на proxies |
| `fingerprint_seed` | TEXT | Зерно генерации отпечатка |
| `platform` | TEXT | Платформа (windows/mac/linux) |
| `user_agent` | TEXT | User-Agent строка |
| `screen_resolution` | TEXT | Разрешение экрана |
| `hardware_cores` | INTEGER | Количество ядер |
| `hardware_memory` | INTEGER | Объем ОЗУ (ГБ) |
| `extensions` | TEXT | JSON массив расширений |
| `tags` | TEXT | JSON массив тегов |
| `notes` | TEXT | Заметки |
| `status` | TEXT | Статус (stopped/starting/running) |
| `pid` | INTEGER | PID процесса браузера |
| `timezone` | TEXT | Часовой пояс (default 'Asia/Bishkek') |
| `email` | TEXT | Email |
| `email_password` | TEXT | Пароль от email |
| `twitter_username` | TEXT | X/Twitter username |
| `twitter_password` | TEXT | Пароль X/Twitter |
| `twitter_auth_token` | TEXT | X/Twitter auth token |
| `twitter_email` | TEXT | Email X/Twitter |
| `discord_username` | TEXT | Discord username |
| `discord_password` | TEXT | Пароль Discord |
| `discord_token` | TEXT | Discord токен |
| `discord_email` | TEXT | Email Discord |
| `wallet_evm_address` | TEXT | EVM-адрес кошелька |
| `wallet_sol_address` | TEXT | Solana-адрес кошелька |
| `wallet_password` | TEXT | Пароль кошелька (может быть пустым/NULL) |
| `profile_path` | TEXT | Абсолютный путь к user-data-dir внешнего браузерного профиля (NULL = стандартный путь MM) |
| `created_at` | DATETIME | Дата создания |
| `updated_at` | DATETIME | Дата обновления |

**Индексы:**
- `idx_profiles_status` — быстрый поиск по статусу
- `idx_profiles_proxy_id` — поиск по прокси

**Триггеры:**
- `update_profiles_timestamp` — автообновление `updated_at`

**Миграция (v1.0.0 → v1.1.0):**
При инициализации БД выполняется `migrateTables()`: проверка наличия новых колонок через `PRAGMA table_info` и добавление недостающих через `ALTER TABLE ADD COLUMN`. Список мигрируемых колонок: `timezone`, `email`, `email_password`, `twitter_username`, `twitter_password`, `twitter_auth_token`, `twitter_email`, `discord_username`, `discord_password`, `discord_token`, `discord_email`, `wallet_evm_address`, `wallet_sol_address`, `wallet_password`, `profile_path`.

**Хранение секретов:** Поля профилей (`email_password`, `twitter_password`, `twitter_auth_token`, `discord_password`, `discord_token`, `wallet_password`) и прокси (`username`, `password`) хранятся и читаются как обычные `TEXT`-значения без шифрования. Значения, ранее сохранённые в формате `aes-256-gcm:...`, автоматически не мигрируются и не преобразуются — query-слой отдаёт их как есть до внешнего восстановления.

**Email-инвариант:** новые непустые `email` нормализуются (`trim().toLowerCase()`)
и проверяются на уникальность в query-слое. Исторические дубли не мигрируются и
не исправляются автоматически; безопасное назначение доступно только пустому
полю через `POST /api/profiles/:id/assign-email`.

---

### proxies

Хранит прокси-серверы.

| Поле | Тип | Описание |
|------|-----|----------|
| `id` | INTEGER | Автоинкрементный ID |
| `type` | TEXT | Тип (http/https/socks5) |
| `host` | TEXT | Хост |
| `port` | INTEGER | Порт |
| `username` | TEXT | Имя пользователя (шифруется AES-256-GCM, v1.4.0) |
| `password` | TEXT | Пароль (шифруется AES-256-GCM, v1.4.0) |
| `proxy_rotation_url` | TEXT | URL ротации IP |
| `last_ip` | TEXT | Последний проверенный IP |
| `last_checked_at` | DATETIME | Время последней проверки |
| `is_active` | INTEGER | Активен ли прокси (0/1) |
| `location` | TEXT | Локация прокси, формат `DE(Germany)` (определяется при check) |
| `created_at` | DATETIME | Дата создания |
| `updated_at` | DATETIME | Дата обновления |

**Индексы:**
- `idx_proxies_host_port` — поиск по host:port (обычный индекс поиска; уникальность пары `host:port` обеспечивается прикладной проверкой на уровне API, а не этим индексом)

**Триггеры:**
- `update_proxies_timestamp` — автообновление `updated_at`

---

### cookies

Очередь одноразового импорта куки. Записи применяются в браузер после запуска
профиля через CDP `Network.setCookies`; после подтверждения применения через
`Network.getAllCookies` (по ключу `(domain, path, name)`) подтверждённые записи
удаляются. При ошибке CDP-инъекции записи сохраняются для повторной попытки.
Уже применённые куки в этой таблице не хранятся.

| Поле | Тип | Описание |
|------|-----|----------|
| `id` | INTEGER | Автоинкрементный ID |
| `profile_id` | TEXT | Внешний ключ на profiles |
| `name` | TEXT | Имя куки |
| `value` | TEXT | Значение |
| `domain` | TEXT | Домен |
| `path` | TEXT | Путь (по умолчанию /) |
| `expires` | INTEGER | Время истечения |
| `http_only` | INTEGER | HTTP-only флаг (0/1) |
| `secure` | INTEGER | Secure флаг (0/1) |
| `same_site` | TEXT | SameSite (Lax/Strict/None) |
| `created_at` | DATETIME | Дата создания |

**Индексы:**
- `idx_cookies_profile_id` — поиск по профилю

**Каскадное удаление:** При удалении профиля удаляются все его куки.

---

### profile_logs

Хранит логи профилей.

| Поле | Тип | Описание |
|------|-----|----------|
| `id` | INTEGER | Автоинкрементный ID |
| `profile_id` | TEXT | Внешний ключ на profiles |
| `level` | TEXT | Уровень (info/warn/error/debug) |
| `message` | TEXT | Сообщение |
| `metadata` | TEXT | JSON с дополнительными данными |
| `created_at` | DATETIME | Дата создания |

**Индексы:**
- `idx_profile_logs_profile_id` — поиск по профилю
- `idx_profile_logs_created_at` — сортировка по времени

---

### system_config

Хранит системные настройки.

| Поле | Тип | Описание |
|------|-----|----------|
| `key` | TEXT | Ключ настройки |
| `value` | TEXT | Значение |
| `updated_at` | DATETIME | Дата обновления |

**Триггеры:**
- `update_system_config_timestamp` — автообновление `updated_at`

---

### projects

Хранит проекты/скрипты автоматизации из stAuto0.

| Поле | Тип | Описание |
|------|-----|----------|
| `name` | TEXT PK | Имя проекта (example_project, another_project...) |
| `display_name` | TEXT | Человеческое название |
| `module_path` | TEXT | Путь модуля для импорта |
| `class_name` | TEXT | Имя класса Python |
| `is_active` | INTEGER | 1/0 — включён ли проект |
| `default_config` | TEXT | JSON конфигурация по умолчанию |
| `created_at` | DATETIME | Дата создания |
| `updated_at` | DATETIME | Дата обновления |

**Индексы:**
- Нет (PK по `name`)

**Триггеры:**
- `update_projects_timestamp` — автообновление `updated_at`

---

### project_profile_config

Матрица отметок Проекты×Профили (чекбоксы).

| Поле | Тип | Описание |
|------|-----|----------|
| `project_name` | TEXT | FK → projects(name) |
| `profile_id` | TEXT | FK → profiles(id) |
| `is_enabled` | INTEGER | 0/1 — чекбокс в матрице |
| `config_override` | TEXT | JSON переопределение параметров |

**Составной PK:** `(project_name, profile_id)`

**Индексы:**
- `idx_project_profile_config_project` — поиск по проекту
- `idx_project_profile_config_profile` — поиск по профилю

**Каскадное удаление:** При удалении проекта или профиля запись удаляется.

---

### runs

Групповая задача (batch запуск).

| Поле | Тип | Описание |
|------|-----|----------|
| `id` | TEXT PK | UUIDv4 |
| `name` | TEXT | Имя запуска |
| `status` | TEXT | `pending` / `running` / `completed` / `partial` / `cancelled` / `template` (template — неизменяемый снимок для scheduler) |
| `parallel_limit` | INTEGER | Максимум одновременных profile-group (для template хранит лимит расписания) |
| `total_tasks` | INTEGER | Всего клеток |
| `completed_tasks` | INTEGER | Выполнено |
| `success_tasks` | INTEGER | Успешно |
| `failed_tasks` | INTEGER | С ошибками |
| `started_at` | DATETIME | Время начала |
| `completed_at` | DATETIME | Время завершения |
| `created_at` | DATETIME | Дата создания |

**Индексы:**
- `idx_runs_status` — поиск по статусу (включая `template`)
- `idx_runs_created_at` — сортировка по времени

---

### run_tasks

Каждая клетка матрицы в рамках конкретного run.

| Поле | Тип | Описание |
|------|-----|----------|
| `id` | INTEGER PK | Автоинкремент |
| `run_id` | TEXT | FK → runs(id) |
| `project_name` | TEXT | FK → projects(name) |
| `profile_id` | TEXT | FK → profiles(id) |
| `status` | TEXT | `pending` / `running` / `success` / `failed` / `queued` (`queued` — ожидает профиль) |
| `exit_code` | INTEGER | Код выхода Python |
| `log_file_path` | TEXT | Путь к логу |
| `attempts` | INTEGER | Количество попыток |
| `error_message` | TEXT | Текст ошибки |
| `started_at` | DATETIME | Время начала |
| `completed_at` | DATETIME | Время завершения |

**Индексы:**
- `idx_run_tasks_run_id` — поиск по run
- `idx_run_tasks_profile_id` — поиск по профилю
- `idx_run_tasks_status` — фильтр по статусу

**Каскадное удаление:** При удалении run, проекта или профиля — каскад.

---

## Связи

```
profiles ──┬── proxies (proxy_id)
           ├── cookies (profile_id) [CASCADE DELETE]
           ├── profile_logs (profile_id) [CASCADE DELETE]
           └── project_profile_config (profile_id) [CASCADE DELETE]
projects ──┬── project_profile_config (project_name) [CASCADE DELETE]
           └── run_tasks (project_name) [CASCADE DELETE]
runs ──────┬── run_tasks (run_id) [CASCADE DELETE]
           └── schedules (template_run_id) [CASCADE DELETE]
schedules ─└── scheduled_runs (schedule_id) [CASCADE DELETE]
scheduled_runs ─── runs (actual_run_id) [SET NULL]
```

## Режим WAL

База данных работает в режиме Write-Ahead Logging для повышения производительности параллельных чтений и записи.

### schedules

Расписания (шаблоны) v1.6.0.

| Поле | Тип | Описание |
|------|-----|----------|
| `id` | TEXT PK | UUID |
| `name` | TEXT NOT NULL | Имя расписания |
| `template_run_id` | TEXT FK runs(id) ON DELETE CASCADE UNIQUE | Связанный template run |
| `time_of_day` | TEXT NOT NULL | `HH:MM` локальное, `00:00` ок, `24:00` запрещено |
| `days_of_week` | TEXT NOT NULL | JSON массив уникальных `0..6` (0=вс), пустой запрещён |
| `is_active` | INTEGER | `1`/`0` |
| `created_at` | DATETIME | |
| `updated_at` | DATETIME | |

**Индексы:** `idx_schedules_is_active`, `idx_schedules_template_run_id`. **Триггер:** `update_schedules_timestamp`.

---

### scheduled_runs

Экземпляры запусков по расписанию v1.6.0.

| Поле | Тип | Описание |
|------|-----|----------|
| `id` | TEXT PK | UUID |
| `schedule_id` | TEXT FK schedules(id) ON DELETE CASCADE | |
| `planned_start_at` | TEXT NOT NULL | UTC ISO `2026-08-25T07:00:00.000Z` |
| `status` | TEXT NOT NULL | `scheduled` / `processing` / `executed` / `missed` / `dismissed` / `failed` |
| `actual_run_id` | TEXT FK runs(id) ON DELETE SET NULL | Созданный обычный run |
| `attempt_count` | INTEGER DEFAULT 0 | Попытки (0..3) |
| `last_error` | TEXT | |
| `last_error_at` | DATETIME | |
| `next_retry_at` | DATETIME | |
| `claimed_at` | DATETIME | |
| `created_at` | DATETIME | |

**Индексы:** `idx_scheduled_runs_schedule_id`, `idx_scheduled_runs_status`, `idx_scheduled_runs_planned_start_at`, `idx_scheduled_runs_next_retry_at`, `UNIQUE(schedule_id, planned_start_at)`.

**State machine:** `scheduled→processing` (atomic claim), `processing→executed` (run создан), `processing→scheduled` (retry 1/5/15), `processing→failed` (исчерпан лимит или `template has no valid tasks`), `processing→missed` (restart), `scheduled→missed` (startup overdue), `missed→processing` (ручной «Запустить сейчас»), `missed→dismissed` (ручной «Отметить как прочитанное»), `executed/dismissed/failed` — конечные.

---

## Миграция v1.5.1 → v1.6.0 (destructive)

Старые `runs`/`run_tasks` не критичны: перед удалением создаётся backup `backups/app_YYYYMMDD_HHMMSS_<ms>.db` (проверка `PRAGMA integrity_check` на backup и на рабочей БД после), `PRAGMA foreign_keys=OFF`, удаление `run_tasks`→`runs`, создание новых таблиц с `template`/`queued`, создание `schedules`/`scheduled_runs`, удаление `logs/runs` (не `profile_logs`), проверка `UNIQUE` и индексов. При ошибке backup — abort, при ошибке рабочей БД — rollback, backup сохраняется.
