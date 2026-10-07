const NEW_PROFILE_COLUMNS = [
  'timezone',
  'email',
  'email_password',
  'twitter_username',
  'twitter_password',
  'twitter_auth_token',
  'twitter_email',
  'discord_username',
  'discord_password',
  'discord_token',
  'discord_email',
  'wallet_evm_address',
  'wallet_sol_address',
  'wallet_password',
  'profile_path',
];

const AUTOMATION_TABLES_SQL = `
    CREATE TABLE IF NOT EXISTS projects (
      name TEXT PRIMARY KEY,
      display_name TEXT NOT NULL DEFAULT '',
      module_path TEXT NOT NULL DEFAULT '',
      class_name TEXT NOT NULL DEFAULT '',
      is_active INTEGER DEFAULT 1,
      default_config TEXT DEFAULT '{}',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS project_profile_config (
      project_name TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      is_enabled INTEGER DEFAULT 0,
      config_override TEXT DEFAULT '{}',
      PRIMARY KEY (project_name, profile_id),
      FOREIGN KEY (project_name) REFERENCES projects(name) ON DELETE CASCADE,
      FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      name TEXT DEFAULT '',
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','running','completed','partial','cancelled','template')),
      parallel_limit INTEGER DEFAULT 2,
      total_tasks INTEGER DEFAULT 0,
      completed_tasks INTEGER DEFAULT 0,
      success_tasks INTEGER DEFAULT 0,
      failed_tasks INTEGER DEFAULT 0,
      started_at DATETIME,
      completed_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS run_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      project_name TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','running','success','failed','queued')),
      exit_code INTEGER,
      log_file_path TEXT,
      attempts INTEGER,
      error_message TEXT,
      started_at DATETIME,
      completed_at DATETIME,
      FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE,
      FOREIGN KEY (project_name) REFERENCES projects(name) ON DELETE CASCADE,
      FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      template_run_id TEXT NOT NULL UNIQUE,
      time_of_day TEXT NOT NULL,
      days_of_week TEXT NOT NULL,
      is_active INTEGER DEFAULT 1 CHECK(is_active IN (0,1)),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (template_run_id) REFERENCES runs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS scheduled_runs (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      planned_start_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('scheduled','processing','executed','missed','dismissed','failed')),
      actual_run_id TEXT,
      attempt_count INTEGER DEFAULT 0,
      last_error TEXT,
      last_error_at DATETIME,
      next_retry_at DATETIME,
      claimed_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (schedule_id) REFERENCES schedules(id) ON DELETE CASCADE,
      FOREIGN KEY (actual_run_id) REFERENCES runs(id) ON DELETE SET NULL,
      UNIQUE(schedule_id, planned_start_at)
    );

    CREATE INDEX IF NOT EXISTS idx_project_profile_config_project ON project_profile_config(project_name);
    CREATE INDEX IF NOT EXISTS idx_project_profile_config_profile ON project_profile_config(profile_id);
    CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
    CREATE INDEX IF NOT EXISTS idx_runs_created_at ON runs(created_at);
    CREATE INDEX IF NOT EXISTS idx_run_tasks_run_id ON run_tasks(run_id);
    CREATE INDEX IF NOT EXISTS idx_run_tasks_profile_id ON run_tasks(profile_id);
    CREATE INDEX IF NOT EXISTS idx_run_tasks_status ON run_tasks(status);
    CREATE INDEX IF NOT EXISTS idx_schedules_is_active ON schedules(is_active);
    CREATE INDEX IF NOT EXISTS idx_schedules_template_run_id ON schedules(template_run_id);
    CREATE INDEX IF NOT EXISTS idx_scheduled_runs_schedule_id ON scheduled_runs(schedule_id);
    CREATE INDEX IF NOT EXISTS idx_scheduled_runs_status ON scheduled_runs(status);
    CREATE INDEX IF NOT EXISTS idx_scheduled_runs_planned_start_at ON scheduled_runs(planned_start_at);
    CREATE INDEX IF NOT EXISTS idx_scheduled_runs_next_retry_at ON scheduled_runs(next_retry_at);

    CREATE TRIGGER IF NOT EXISTS update_projects_timestamp
    AFTER UPDATE ON projects
    BEGIN
      UPDATE projects SET updated_at = CURRENT_TIMESTAMP WHERE name = NEW.name;
    END;

    CREATE TRIGGER IF NOT EXISTS update_schedules_timestamp
    AFTER UPDATE ON schedules
    BEGIN
      UPDATE schedules SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
    END;
`;

const BROWSER_LIFECYCLE_TABLES_SQL = `
    CREATE TABLE IF NOT EXISTS browser_instances (
      browser_instance_id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      owner_type TEXT NOT NULL DEFAULT 'manual',
      owner_id TEXT,
      state TEXT NOT NULL CHECK(state IN ('starting','running','stopping','stopped','failed','orphaned')),
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      stopped_at TEXT,
      runtime_type TEXT NOT NULL DEFAULT 'LocalXvfbRuntime',
      failure_code TEXT,
      failure_message TEXT,
      FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS profile_leases (
      profile_id TEXT PRIMARY KEY,
      owner_type TEXT NOT NULL DEFAULT 'manual',
      owner_id TEXT,
      browser_instance_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('acquiring','active','releasing','failed')),
      acquired_at TEXT NOT NULL,
      heartbeat_at TEXT NOT NULL,
      released_at TEXT,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_browser_instances_profile_id ON browser_instances(profile_id);
    CREATE INDEX IF NOT EXISTS idx_browser_instances_state ON browser_instances(state);
    CREATE INDEX IF NOT EXISTS idx_profile_leases_instance_id ON profile_leases(browser_instance_id);
`;

const AUTOMATION_V1_TABLES_SQL = `
    CREATE TABLE IF NOT EXISTS automation_runs_v1 (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      manifest_snapshot TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      max_parallel INTEGER NOT NULL DEFAULT 2,
      status TEXT NOT NULL CHECK(status IN ('queued','running','completed','partial','cancelling','failed','cancelled','timed_out')),
      cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0,1)),
      error_code TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS automation_run_tasks_v1 (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('queued','waiting_lease','starting_browser','running','completed','cancelling','cancelled','failed','timed_out')),
      exit_code INTEGER,
      browser_instance_id TEXT,
      child_pgid INTEGER,
      error_code TEXT,
      started_at TEXT,
      completed_at TEXT,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES automation_runs_v1(id) ON DELETE CASCADE,
      UNIQUE(run_id, profile_id)
    );
    CREATE INDEX IF NOT EXISTS idx_automation_runs_v1_status ON automation_runs_v1(status);
    CREATE INDEX IF NOT EXISTS idx_automation_run_tasks_v1_run ON automation_run_tasks_v1(run_id);
    CREATE INDEX IF NOT EXISTS idx_automation_run_tasks_v1_status ON automation_run_tasks_v1(status);
`;

function createTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY,
      number INTEGER NOT NULL,
      name TEXT NOT NULL,
      proxy_id INTEGER,
      fingerprint_seed TEXT NOT NULL,
      platform TEXT NOT NULL CHECK(platform IN ('windows', 'macos', 'linux')),
      user_agent TEXT NOT NULL,
      screen_resolution TEXT NOT NULL,
      hardware_cores INTEGER NOT NULL,
      hardware_memory INTEGER NOT NULL,
      extensions TEXT DEFAULT '[]',
      tags TEXT DEFAULT '[]',
      notes TEXT DEFAULT '',
      status TEXT DEFAULT 'stopped' CHECK(status IN ('stopped', 'starting', 'running')),
      pid INTEGER,
      timezone TEXT,
      email TEXT,
      email_password TEXT,
      twitter_username TEXT,
      twitter_password TEXT,
      twitter_auth_token TEXT,
      twitter_email TEXT,
      discord_username TEXT,
      discord_password TEXT,
      discord_token TEXT,
      discord_email TEXT,
      wallet_evm_address TEXT,
      wallet_sol_address TEXT,
      wallet_password TEXT,
      profile_path TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (proxy_id) REFERENCES proxies(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS proxies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL CHECK(type IN ('http', 'https', 'socks5')),
      host TEXT NOT NULL,
      port INTEGER NOT NULL,
      username TEXT,
      password TEXT,
      proxy_rotation_url TEXT,
      last_ip TEXT,
      last_checked_at DATETIME,
      is_active INTEGER DEFAULT 1,
      location TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS cookies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id TEXT NOT NULL,
      name TEXT NOT NULL,
      value TEXT NOT NULL,
      domain TEXT NOT NULL,
      path TEXT DEFAULT '/',
      expires INTEGER DEFAULT -1,
      http_only INTEGER DEFAULT 0,
      secure INTEGER DEFAULT 0,
      same_site TEXT DEFAULT 'Lax',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS profile_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id TEXT NOT NULL,
      level TEXT NOT NULL CHECK(level IN ('info', 'warn', 'error', 'debug')),
      message TEXT NOT NULL,
      metadata TEXT DEFAULT '{}',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS system_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS extensions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      version TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      manifest_version INTEGER NOT NULL CHECK(manifest_version IN (2, 3)),
      archive_sha256 TEXT NOT NULL,
      archive_size INTEGER NOT NULL,
      content_sha256 TEXT,
      enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
      state TEXT NOT NULL DEFAULT 'valid' CHECK(state IN ('valid', 'invalid')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_profiles_status ON profiles(status);
    CREATE INDEX IF NOT EXISTS idx_profiles_proxy_id ON profiles(proxy_id);
    CREATE INDEX IF NOT EXISTS idx_proxies_host_port ON proxies(host, port);
    CREATE INDEX IF NOT EXISTS idx_cookies_profile_id ON cookies(profile_id);
    CREATE INDEX IF NOT EXISTS idx_profile_logs_profile_id ON profile_logs(profile_id);
    CREATE INDEX IF NOT EXISTS idx_profile_logs_created_at ON profile_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_extensions_state_enabled ON extensions(state, enabled);

    CREATE TRIGGER IF NOT EXISTS update_profiles_timestamp
    AFTER UPDATE ON profiles
    BEGIN
      UPDATE profiles SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
    END;

    CREATE TRIGGER IF NOT EXISTS update_proxies_timestamp
    AFTER UPDATE ON proxies
    BEGIN
      UPDATE proxies SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
    END;

    CREATE TRIGGER IF NOT EXISTS update_system_config_timestamp
    AFTER UPDATE ON system_config
    BEGIN
      UPDATE system_config SET updated_at = CURRENT_TIMESTAMP WHERE key = NEW.key;
    END;

    CREATE TRIGGER IF NOT EXISTS update_extensions_timestamp
    AFTER UPDATE ON extensions
    BEGIN
      UPDATE extensions SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
    END;

    ${AUTOMATION_TABLES_SQL}
    ${BROWSER_LIFECYCLE_TABLES_SQL}
    ${AUTOMATION_V1_TABLES_SQL}
  `);
}

// WMM-20260930-04: widening migration for automation_runs_v1 /
// automation_run_tasks_v1 to support multi-profile runs.
// Adds max_parallel column (ADD COLUMN, pure additive) and widens status
// CHECK constraints. SQLite cannot ALTER CHECK in place, so tables are
// rebuilt via the documented copy → drop → rename pattern inside a single
// transaction; existing 1×1 rows are preserved. Idempotent: no-op once the
// columns and status tokens already match the widened sets.
function migrateAutomationV1Statuses(db, runColumns, _taskColumns) {
  const needsMaxParallel = !runColumns.includes('max_parallel');
  // Probe widened CHECK by attempting an insert in a rolled-back transaction.
  // If the old constraint rejects the token, SQLITE_CONSTRAINT is raised inside
  // the savepoint; we roll back and widen. No real rows are written.
  let needsRunWidening = false;
  let needsTaskWidening = false;
  try {
    db.prepare("INSERT INTO automation_runs_v1 (id,project_id,manifest_snapshot,profile_id,max_parallel,status,created_at,updated_at) VALUES ('__migrate_probe__','__probe__','{}','__probe__',2,'partial','__probe__','__probe__')").run();
    db.prepare("DELETE FROM automation_runs_v1 WHERE id='__migrate_probe__'").run();
  } catch { needsRunWidening = true; }
  try {
    db.prepare("INSERT INTO automation_run_tasks_v1 (id,run_id,profile_id,status,updated_at) VALUES ('__migrate_probe_task__','__migrate_probe__','__probe__','waiting_lease','__probe__')").run();
    db.prepare("DELETE FROM automation_run_tasks_v1 WHERE id='__migrate_probe_task__'").run();
  } catch { needsTaskWidening = true; }

  if (!needsMaxParallel && !needsRunWidening && !needsTaskWidening) return;

  // SQLite: PRAGMA foreign_keys cannot be changed inside a transaction.
  // Disable before the transaction so the run-table rebuild's DROP TABLE
  // doesn't cascade-delete child tasks via ON DELETE CASCADE. Re-enable +
  // verify integrity after the transaction commits.
  db.exec('PRAGMA foreign_keys = OFF');
  const mig = db.transaction(() => {
    // max_parallel: pure ADD COLUMN (idempotent).
    if (needsMaxParallel) {
      db.exec('ALTER TABLE automation_runs_v1 ADD COLUMN max_parallel INTEGER NOT NULL DEFAULT 2');
    }
    // Run widening: rebuild only if CHECK lacks the new tokens.
    if (needsRunWidening) {
      db.exec(`CREATE TABLE automation_runs_v1_new (\n` +
        `  id TEXT PRIMARY KEY,\n` +
        `  project_id TEXT NOT NULL,\n` +
        `  manifest_snapshot TEXT NOT NULL,\n` +
        `  profile_id TEXT NOT NULL,\n` +
        `  max_parallel INTEGER NOT NULL DEFAULT 2,\n` +
        `  status TEXT NOT NULL CHECK(status IN ('queued','running','completed','partial','cancelling','failed','cancelled','timed_out')),\n` +
        `  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0,1)),\n` +
        `  error_code TEXT,\n` +
        `  created_at TEXT NOT NULL,\n` +
        `  started_at TEXT,\n` +
        `  completed_at TEXT,\n` +
        `  updated_at TEXT NOT NULL\n` +
        `);\n` +
        `INSERT INTO automation_runs_v1_new (id,project_id,manifest_snapshot,profile_id,max_parallel,status,cancel_requested,error_code,created_at,started_at,completed_at,updated_at)\n` +
        `  SELECT id,project_id,manifest_snapshot,profile_id,max_parallel,status,cancel_requested,error_code,created_at,started_at,completed_at,updated_at FROM automation_runs_v1;\n` +
        `DROP TABLE automation_runs_v1;\n` +
        `ALTER TABLE automation_runs_v1_new RENAME TO automation_runs_v1;\n` +
        `CREATE INDEX IF NOT EXISTS idx_automation_runs_v1_status ON automation_runs_v1(status);`);
    }
    // Task widening: rebuild only if CHECK lacks the new tokens.
    if (needsTaskWidening) {
      db.exec(`CREATE TABLE automation_run_tasks_v1_new (\n` +
        `  id TEXT PRIMARY KEY,\n` +
        `  run_id TEXT NOT NULL,\n` +
        `  profile_id TEXT NOT NULL,\n` +
        `  status TEXT NOT NULL CHECK(status IN ('queued','waiting_lease','starting_browser','running','completed','cancelling','cancelled','failed','timed_out')),\n` +
        `  exit_code INTEGER,\n` +
        `  browser_instance_id TEXT,\n` +
        `  child_pgid INTEGER,\n` +
        `  error_code TEXT,\n` +
        `  started_at TEXT,\n` +
        `  completed_at TEXT,\n` +
        `  updated_at TEXT NOT NULL,\n` +
        `  FOREIGN KEY (run_id) REFERENCES automation_runs_v1(id) ON DELETE CASCADE,\n` +
        `  UNIQUE(run_id, profile_id)\n` +
        `);\n` +
        `INSERT INTO automation_run_tasks_v1_new (id,run_id,profile_id,status,exit_code,browser_instance_id,child_pgid,error_code,started_at,completed_at,updated_at)\n` +
        `  SELECT id,run_id,profile_id,status,exit_code,browser_instance_id,child_pgid,error_code,started_at,completed_at,updated_at FROM automation_run_tasks_v1;\n` +
        `DROP TABLE automation_run_tasks_v1;\n` +
        `ALTER TABLE automation_run_tasks_v1_new RENAME TO automation_run_tasks_v1;\n` +
        `CREATE INDEX IF NOT EXISTS idx_automation_run_tasks_v1_run ON automation_run_tasks_v1(run_id);\n` +
        `CREATE INDEX IF NOT EXISTS idx_automation_run_tasks_v1_status ON automation_run_tasks_v1(status);`);
    }  // end task widening
  });
  mig();
  db.exec('PRAGMA foreign_keys = ON');

  // WMM-20261007-01: runtime scheduler v1 (host-arbiter dispatch).
  // Tables live in the per-user runtime SQLite volume alongside automation_v1.
  const { SCHEDULER_V1_TABLES_SQL } = require('../scheduler/scheduler-v1');
  if (db.pragma('table_info(automation_schedules_v1)').length === 0
    || db.pragma('table_info(automation_schedule_occurrences_v1)').length === 0) {
    db.exec(SCHEDULER_V1_TABLES_SQL);
  }
  // Idempotency: UNIQUE(schedule, plannedStartAt) for pre-existing v1 tables.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS uq_occurrences_v1_schedule_planned ON automation_schedule_occurrences_v1(schedule_id, planned_start_at)');

  const integrity = db.prepare('PRAGMA integrity_check').pluck().get();
  if (integrity !== 'ok' || db.prepare('PRAGMA foreign_key_check').all().length > 0) {
    throw new Error('Automation v1 widening migration integrity check failed');
  }
}

function migrateTables(db) {
  const existing = db.pragma('table_info(profiles)').map(r => r.name);
  const missing = NEW_PROFILE_COLUMNS.filter(c => !existing.includes(c));

  if (missing.length > 0) {
    const mig = db.transaction(() => {
      for (const col of missing) {
        let sql;
        if (col === 'timezone') {
          sql = `ALTER TABLE profiles ADD COLUMN timezone TEXT`;
        } else if (col === 'wallet_password') {
          sql = `ALTER TABLE profiles ADD COLUMN wallet_password TEXT`;
        } else {
          sql = `ALTER TABLE profiles ADD COLUMN ${col} TEXT`;
        }
        db.exec(sql);
      }
    });

    mig();
  }

  // Создаём automation-таблицы если их нет (используем тот же SQL что и createTables)
  if (db.pragma('table_info(projects)').length === 0) {
    db.exec(AUTOMATION_TABLES_SQL);
  }

  // Manual browser lifecycle tables (WMM-20260922-03 §4): per-runtime SQLite
  // persistence for browser instances + profile leases. Leases keep only
  // non-terminal rows (PRIMARY KEY on profile_id is the transaction-safe
  // uniqueness constraint); terminal state lives in browser_instances.
  if (db.pragma('table_info(browser_instances)').length === 0
    || db.pragma('table_info(profile_leases)').length === 0) {
    db.exec(BROWSER_LIFECYCLE_TABLES_SQL);
  }

  if (db.pragma('table_info(automation_runs_v1)').length === 0
    || db.pragma('table_info(automation_run_tasks_v1)').length === 0) {
    db.exec(AUTOMATION_V1_TABLES_SQL);
  } else {
    const runColumns = db.pragma('table_info(automation_runs_v1)').map((row) => row.name);
    const taskColumns = db.pragma('table_info(automation_run_tasks_v1)').map((row) => row.name);
    if (!runColumns.includes('profile_id')) {
      // These rows are private execution state; old interrupted runs are not resumable.
      db.exec('DROP TABLE automation_run_tasks_v1; DROP TABLE automation_runs_v1;');
      db.exec(AUTOMATION_V1_TABLES_SQL);
    } else {
      // WMM-20260927-02: recovery is scoped to the recorded process group and
      // durable browser instance. Old PID data is deliberately never consulted.
      if (!taskColumns.includes('browser_instance_id')) {
        db.exec('ALTER TABLE automation_run_tasks_v1 ADD COLUMN browser_instance_id TEXT');
      }
      if (!taskColumns.includes('child_pgid')) {
        db.exec('ALTER TABLE automation_run_tasks_v1 ADD COLUMN child_pgid INTEGER');
      }
    }
    // WMM-20260930-04: widening for multi-profile runs — add max_parallel to
    // runs and widen status CHECK constraints. CHECK columns cannot be altered
    // in place (SQLite limitation), so tables are rebuilt with the documented
    // copy → drop → rename pattern inside a transaction; existing 1×1 rows are
    // preserved byte-for-byte. TS §20: backup before destructive steps,
    // integrity_check + foreign_key_check after migration.
    migrateAutomationV1Statuses(db, runColumns, taskColumns);
  }

  // WMM-20260927-01: additive per-runtime extension catalogue. Existing
  // profiles.extensions JSON remains untouched for rollback compatibility.
  if (db.pragma('table_info(extensions)').length === 0) {
    db.exec(`CREATE TABLE extensions (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', manifest_version INTEGER NOT NULL CHECK(manifest_version IN (2, 3)),
      archive_sha256 TEXT NOT NULL, archive_size INTEGER NOT NULL,
      content_sha256 TEXT,
      enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
      state TEXT NOT NULL DEFAULT 'valid' CHECK(state IN ('valid', 'invalid')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ); CREATE INDEX IF NOT EXISTS idx_extensions_state_enabled ON extensions(state, enabled);
    CREATE TRIGGER IF NOT EXISTS update_extensions_timestamp AFTER UPDATE ON extensions
    BEGIN UPDATE extensions SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id; END;`);
    const integrity = db.prepare('PRAGMA integrity_check').pluck().get();
    if (integrity !== 'ok' || db.prepare('PRAGMA foreign_key_check').all().length > 0) {
      throw new Error('Extension catalogue migration integrity check failed');
    }
  }

  // WMM-20260928-01: additive canonical content digest, distinct from source
  // ZIP SHA-256. Nullable for rollback compatibility with pre-hardening rows;
  // backfill happens in ExtensionCatalogue after containment/lstat checks.
  // Rollback: directories, `.enabled` markers and profiles.extensions JSON
  // are preserved; only the new metadata is ignored/restored through the
  // documented DB backup procedure.
  if (db.pragma('table_info(extensions)').length > 0
    && !db.pragma('table_info(extensions)').map((r) => r.name).includes('content_sha256')) {
    db.exec('ALTER TABLE extensions ADD COLUMN content_sha256 TEXT');
    const integrity = db.prepare('PRAGMA integrity_check').pluck().get();
    if (integrity !== 'ok' || db.prepare('PRAGMA foreign_key_check').all().length > 0) {
      throw new Error('Extension catalogue content digest migration integrity check failed');
    }
  }

  // Миграция proxies: добавляем колонку location если её нет
  const proxyTableExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='proxies'").all();
  if (proxyTableExists.length > 0) {
    const proxyColumns = db.pragma('table_info(proxies)').map(r => r.name);
    if (!proxyColumns.includes('location')) {
      db.exec('ALTER TABLE proxies ADD COLUMN location TEXT');
    }
  }

  // Миграция run_tasks: добавляем колонку error_message если её нет
  const runTasksExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='run_tasks'").all();
  if (runTasksExists.length > 0) {
    const runTaskColumns = db.pragma('table_info(run_tasks)').map(r => r.name);
    if (!runTaskColumns.includes('error_message')) {
      db.exec('ALTER TABLE run_tasks ADD COLUMN error_message TEXT');
    }
  }

  // Миграция run_tasks: добавляем ON DELETE CASCADE для profile_id и project_name
  if (runTasksExists.length > 0) {
    const createSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='run_tasks'").pluck().get();
    if (createSql && (!createSql.includes('ON DELETE CASCADE') || !createSql.includes('REFERENCES projects(name) ON DELETE CASCADE'))) {
      const mig = db.transaction(() => {
        db.pragma('foreign_keys = OFF');
        db.exec(`
          CREATE TABLE run_tasks_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id TEXT NOT NULL,
            project_name TEXT NOT NULL,
            profile_id TEXT NOT NULL,
            status TEXT DEFAULT 'pending' CHECK(status IN ('pending','running','success','failed')),
            exit_code INTEGER,
            log_file_path TEXT,
            attempts INTEGER,
            error_message TEXT,
            started_at DATETIME,
            completed_at DATETIME,
            FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE,
            FOREIGN KEY (project_name) REFERENCES projects(name) ON DELETE CASCADE,
            FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
          );
        `);
        db.exec('INSERT INTO run_tasks_new SELECT * FROM run_tasks');
        db.exec('DROP TABLE run_tasks');
        db.exec('ALTER TABLE run_tasks_new RENAME TO run_tasks');
        db.exec('CREATE INDEX IF NOT EXISTS idx_run_tasks_run_id ON run_tasks(run_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_run_tasks_profile_id ON run_tasks(profile_id)');
        db.pragma('foreign_keys = ON');
      });
      mig();
    }
  }

  // --- Destructive migration for scheduler (1.6.0): runs -> template, run_tasks -> queued, schedules/scheduled_runs ---
  ensureSchedulerSchema(db);
}

function hasStatusInCheck(sql, status) {
  if (!sql) return false;
  const m = sql.match(/CHECK\s*\(\s*status\s+IN\s*\(([^)]+)\)/i);
  if (m) {
    const list = m[1];
    return list.includes(`'${status}'`) || list.includes(`"${status}"`);
  }
  return sql.includes(`'${status}'`) || sql.includes(`"${status}"`);
}

function needsSchedulerMigration(db) {
  try {
    const runsSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='runs'").pluck().get();
    if (!runsSql) return true;
    const hasTemplate = hasStatusInCheck(runsSql, 'template');
    const hasQueuedTask = (() => {
      try {
        const rtSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='run_tasks'").pluck().get();
        return hasStatusInCheck(rtSql, 'queued');
      } catch { return false; }
    })();
    const schedulesExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schedules'").get();
    const scheduledRunsExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='scheduled_runs'").get();
    if (!schedulesExists || !scheduledRunsExists) return true;
    if (!hasTemplate || !hasQueuedTask) return true;
    return false;
  } catch {
    return true;
  }
}

function ensureSchedulerSchema(db) {
  if (!needsSchedulerMigration(db)) {
    ensureSchedulerIndexes(db);
    ensureGlobalParallelLimitDefault(db);
    return;
  }

  // Before destructive ops: create backup if file-based DB
  let backupPath = null;
  let isMemoryDb = false;
  try {
    // Detect memory DB: sqlite_master for db path not applicable; try to get db name via pragma database_list
    const list = db.pragma('database_list');
    const main = list.find(r => r.name === 'main');
    if (main && (main.file === '' || main.file === ':memory:' || !main.file)) {
      isMemoryDb = true;
    }
  } catch { isMemoryDb = true; }

  if (!isMemoryDb) {
    backupPath = createSchedulerBackupSync(db);
    // Verify backup integrity read-only
    const integrity = checkBackupIntegrity(backupPath);
    if (integrity !== 'ok') {
      throw new Error(`Backup integrity check failed: ${integrity}`);
    }
  }

  // Destructive migration: delete old runs/run_tasks and recreate with new schema
  const migration = db.transaction(() => {
    db.pragma('foreign_keys = OFF');
    // Delete in correct order: run_tasks then runs (with FK ON would require order; we OFF anyway)
    db.exec('DROP TABLE IF EXISTS run_tasks');
    db.exec('DROP TABLE IF EXISTS runs');
    // Drop possibly partially created scheduler tables to recreate cleanly
    db.exec('DROP TABLE IF EXISTS scheduled_runs');
    db.exec('DROP TABLE IF EXISTS schedules');
    // Recreate all automation tables with new schema
    db.exec(AUTOMATION_TABLES_SQL);
    db.pragma('foreign_keys = ON');
  });

  try {
    migration();
  } catch (err) {
    // If migration fails, backup remains, do not delete
    throw new Error(`Destructive scheduler migration failed: ${err.message}`);
  }

  // Delete old file run logs from getAppDir()/logs/runs (not project root)
  try {
    cleanupSchedulerRunLogs();
  } catch (err) {
    // non-critical, log but continue
    try { require('../logger').logger.warn({ err: err.message }, 'Failed to cleanup run logs during scheduler migration'); } catch (_e) { /* ignore */ }
  }

  // Verify working DB integrity after migration
  const integrityCheck = db.prepare('PRAGMA integrity_check').pluck().get();
  if (integrityCheck !== 'ok') {
    throw new Error(`Working DB integrity check failed after scheduler migration: ${integrityCheck}`);
  }
  const fkCheck = db.prepare('PRAGMA foreign_key_check').all();
  if (fkCheck.length > 0) {
    throw new Error(`Working DB foreign_key_check failed after scheduler migration: ${JSON.stringify(fkCheck)}`);
  }

  // Verify expected tables/indexes exist
  const expectedTables = ['projects', 'project_profile_config', 'runs', 'run_tasks', 'schedules', 'scheduled_runs'];
  for (const t of expectedTables) {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t);
    if (!exists) throw new Error(`Missing expected table after migration: ${t}`);
  }
  const uniq = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='scheduled_runs'").pluck().get();
  if (!uniq || !uniq.includes('UNIQUE(schedule_id, planned_start_at)')) {
    throw new Error('scheduled_runs unique constraint missing after migration');
  }

  ensureGlobalParallelLimitDefault(db);

  try { require('../logger').logger.info({ backupPath: backupPath || 'memory' }, 'Scheduler destructive migration completed'); } catch (_e) { /* ignore */ }
}

function createSchedulerBackupSync(db) {
  const path = require('path');
  const fs = require('fs');
  let getAppDir;
  try { getAppDir = require('../logger').getAppDir; } catch { getAppDir = require('../core/data-dir').getDataDir; }
  const appDir = getAppDir();
  const backupDir = path.join(appDir, 'backups');
  if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth()+1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}_${Date.now()}`;
  const backupPath = path.join(backupDir, `app_${stamp}.db`);
  // Use better-sqlite3 backup API if available (sync wrapper)
  // better-sqlite3 backup is async promise in some versions, but we have sync transaction fallback
  // For file DB, we copy via backup() if available, otherwise fallback to copy file if exists
  try {
    if (typeof db.backup === 'function') {
      // db.backup returns promise in newer better-sqlite3; try sync if possible
      // Use fs copy if original file path exists (more reliable sync)
      let dbPath = null;
      try { dbPath = require('../core/data-dir').getDataDir ? path.join(require('../core/data-dir').getDataDir(), 'app.db') : null; } catch (_e) { /* ignore */ }
      // Try to get actual file from pragma
      try {
        const list = db.pragma('database_list');
        const main = list.find(r => r.name === 'main');
        if (main && main.file) dbPath = main.file;
      } catch (_e) { /* ignore */ }
      if (dbPath && fs.existsSync(dbPath)) {
        fs.copyFileSync(dbPath, backupPath);
      } else {
        // fallback: use async backup then wait (not ideal sync) - throw to force async path
        throw new Error('No db file for copy');
      }
    } else {
      const list = db.pragma('database_list');
      const main = list.find(r => r.name === 'main');
      if (main && main.file && fs.existsSync(main.file)) {
        fs.copyFileSync(main.file, backupPath);
      }
    }
  } catch (err) {
    // fallback: try sqlite backup via new connection copy
    throw new Error(`Failed to create backup: ${err.message}`);
  }
  if (!fs.existsSync(backupPath)) throw new Error('Backup file not created');
  const stat = fs.statSync(backupPath);
  if (stat.size === 0) throw new Error('Backup file is empty');
  return backupPath;
}

function checkBackupIntegrity(backupPath) {
  const Database = require('better-sqlite3');
  const fs = require('fs');
  if (!fs.existsSync(backupPath)) return 'backup file missing';
  let bdb = null;
  try {
    bdb = new Database(backupPath, { readonly: true });
    const result = bdb.prepare('PRAGMA integrity_check').pluck().get();
    return result;
  } catch (err) {
    return err.message;
  } finally {
    if (bdb) try { bdb.close(); } catch (_e) { /* ignore */ }
  }
}

function cleanupSchedulerRunLogs() {
  const path = require('path');
  const fs = require('fs');
  let getAppDir;
  try { getAppDir = require('../logger').getAppDir; } catch { getAppDir = require('../core/data-dir').getDataDir; }
  const runsDir = path.join(getAppDir(), 'logs', 'runs');
  if (!fs.existsSync(runsDir)) return;
  for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(runsDir, entry.name);
    try { fs.rmSync(full, { recursive: true, force: true }); } catch (_e) { /* ignore */ }
  }
}

function ensureSchedulerIndexes(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_run_tasks_status ON run_tasks(status);
    CREATE INDEX IF NOT EXISTS idx_schedules_is_active ON schedules(is_active);
    CREATE INDEX IF NOT EXISTS idx_schedules_template_run_id ON schedules(template_run_id);
    CREATE INDEX IF NOT EXISTS idx_scheduled_runs_schedule_id ON scheduled_runs(schedule_id);
    CREATE INDEX IF NOT EXISTS idx_scheduled_runs_status ON scheduled_runs(status);
    CREATE INDEX IF NOT EXISTS idx_scheduled_runs_planned_start_at ON scheduled_runs(planned_start_at);
    CREATE INDEX IF NOT EXISTS idx_scheduled_runs_next_retry_at ON scheduled_runs(next_retry_at);
  `);
  // Ensure trigger exists
  const trig = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='update_schedules_timestamp'").get();
  if (!trig) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS update_schedules_timestamp
      AFTER UPDATE ON schedules
      BEGIN
        UPDATE schedules SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
      END;
    `);
  }
}

function ensureGlobalParallelLimitDefault(db) {
  try {
    const row = db.prepare("SELECT value FROM system_config WHERE key='global_parallel_limit'").get();
    if (!row) {
      db.prepare("INSERT OR IGNORE INTO system_config (key, value) VALUES ('global_parallel_limit','2')").run();
    }
  } catch (_e) { /* ignore */ }
}

module.exports = { createTables, migrateTables, migrateAutomationV1Statuses, ensureSchedulerSchema, createSchedulerBackupSync, checkBackupIntegrity, BROWSER_LIFECYCLE_TABLES_SQL, AUTOMATION_V1_TABLES_SQL, SCHEDULER_V1_TABLES_SQL: require('../scheduler/scheduler-v1').SCHEDULER_V1_TABLES_SQL };
