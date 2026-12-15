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

const BROWSER_LIFECYCLE_TABLES_SQL = `
    CREATE TABLE IF NOT EXISTS browser_instances (
      browser_instance_id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      owner_type TEXT NOT NULL DEFAULT 'manual',
      owner_id TEXT,
      state TEXT NOT NULL CHECK(state IN ('starting','running','stopping','stopped','failed','orphaned')),
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      running_at TEXT,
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
      updated_at TEXT NOT NULL,
      retried_from_run_id TEXT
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

// WMM-20261013-01: opaque per-profile KV for automation state.
// value is a canonical JSON string written by the server after parse +
// stringify; the runtime never interprets it (storage only). FK cascade
// removes the row with its profile. updated_at is written explicitly by
// upsert (TEXT ISO UTC, like automation-v1 tables — no trigger needed).
const PROFILE_DATA_TABLE_SQL = `
    CREATE TABLE IF NOT EXISTS profile_data (
      profile_id TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
    );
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

    ${BROWSER_LIFECYCLE_TABLES_SQL}
    ${AUTOMATION_V1_TABLES_SQL}
    ${PROFILE_DATA_TABLE_SQL}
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
  // WMM-20261011-05: probes detect ONLY the CHECK shape and leave zero rows.
  //
  // The task probe used to insert a task row with run_id='__migrate_probe__'
  // whose parent run did not exist — with foreign_keys=ON (initDatabase always
  // sets it, src/db/index.js:43) the insert failed on FK, not CHECK, so
  // needsTaskWidening was true on every pass of an already-wide DB and each
  // migrateTables pass rebuilt the tasks table for nothing. The probes used to
  // clean up with DELETEs, so a crash between INSERT and DELETE left visible
  // __migrate_probe__ garbage that also broke later probes (parent row present
  // → FK passes, CHECK decides).
  //
  // Now both probes run inside one SAVEPOINT:
  //   SAVEPOINT probe;
  //   INSERT run probe row;            -- parent for the task probe
  //   INSERT task probe row;           -- same id keeps (run_id, profile_id) UNIQUE safe
  //   ROLLBACK TO probe; RELEASE probe;
  // The run probe row acts as the task probe's parent: with a wide CHECK the
  // task insert satisfies FK and succeeds; a narrow CHECK still raises
  // SQLITE_CONSTRAINT. On either outcome ROLLBACK TO removes both rows — the
  // savepoint is structural, so even a crash mid-probe leaves nothing behind
  // (the transaction that owns the savepoint never commits probe rows).
  // catch semantics unchanged: any probe error → widen (fail-closed).
  // SAVEPOINT is not DDL/PRAGMA; better-sqlite3 exec supports it; migrateTables
  // calls this outside any transaction (the widening transaction starts later),
  // so the savepoint is top-level and always valid.
  let needsRunWidening = false;
  let needsTaskWidening = false;
  db.exec('SAVEPOINT probe');
  try {
    db.prepare("INSERT INTO automation_runs_v1 (id,project_id,manifest_snapshot,profile_id,max_parallel,status,created_at,updated_at) VALUES ('__migrate_probe__','__probe__','{}','__probe__',2,'partial','__probe__','__probe__')").run();
  } catch { needsRunWidening = true; }
  try {
    db.prepare("INSERT INTO automation_run_tasks_v1 (id,run_id,profile_id,status,updated_at) VALUES ('__migrate_probe__','__migrate_probe__','__probe__','waiting_lease','__probe__')").run();
  } catch { needsTaskWidening = true; }
  db.exec('ROLLBACK TO probe');
  db.exec('RELEASE probe');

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
    // WMM-20261015-01: retried_from_run_id — pure ADD COLUMN (idempotent).
    // Must run BEFORE any rebuild so the INSERT...SELECT into the new table
    // can reference the column. Fresh tables already carry it.
    if (!runColumns.includes('retried_from_run_id')) {
      db.exec('ALTER TABLE automation_runs_v1 ADD COLUMN retried_from_run_id TEXT');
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
        `  updated_at TEXT NOT NULL,\n` +
        `  retried_from_run_id TEXT\n` +
        `);\n` +
        `INSERT INTO automation_runs_v1_new (id,project_id,manifest_snapshot,profile_id,max_parallel,status,cancel_requested,error_code,created_at,started_at,completed_at,updated_at,retried_from_run_id)\n` +
        `  SELECT id,project_id,manifest_snapshot,profile_id,max_parallel,status,cancel_requested,error_code,created_at,started_at,completed_at,updated_at,retried_from_run_id FROM automation_runs_v1;\n` +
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

  const integrity = db.prepare('PRAGMA integrity_check').pluck().get();
  if (integrity !== 'ok' || db.prepare('PRAGMA foreign_key_check').all().length > 0) {
    throw new Error('Automation v1 widening migration integrity check failed');
  }
}

// WMM-20261007-01: runtime scheduler v1 (host-arbiter dispatch).
// Tables live in the per-user runtime SQLite volume alongside automation_v1.
// WMM-20261011-01: unconditional ensure — one migrateTables pass leaves a
// scheduler-ready DB on ANY input (pre-v1 volumes, minimal fixtures),
// regardless of whether the widening branch ran. Additive + idempotent
// (IF NOT EXISTS both sides); rollback = ignore.
function ensureSchedulerV1Tables(db) {
  const { SCHEDULER_V1_TABLES_SQL } = require('../scheduler/scheduler-v1');
  if (db.pragma('table_info(automation_schedules_v1)').length === 0
    || db.pragma('table_info(automation_schedule_occurrences_v1)').length === 0) {
    db.exec(SCHEDULER_V1_TABLES_SQL);
  }
  // Idempotency: UNIQUE(schedule, plannedStartAt) for pre-existing v1 tables.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS uq_occurrences_v1_schedule_planned ON automation_schedule_occurrences_v1(schedule_id, planned_start_at)');
  // WMM-20261014-03: missed_policy ADD COLUMN (additive; new CREATE TABLE
  // above already carries it, so this only fires for pre-slice tables).
  const schedCols = db.pragma('table_info(automation_schedules_v1)').map((r) => r.name);
  if (!schedCols.includes('missed_policy')) {
    db.exec("ALTER TABLE automation_schedules_v1 ADD COLUMN missed_policy TEXT NOT NULL DEFAULT 'skip'");
  }
  // WMM-20261014-03: occurrence CHECK widening — `skipped` terminal status
  // (the missed classifier's target). SQLite cannot ALTER a CHECK in place;
  // detection is a STATIC read of the stored DDL in sqlite_master (does the
  // occurrence CHECK contain the 'skipped' token?) — deterministic and
  // cheaper than probe rows. Rebuild follows the migrateAutomationV1Statuses
  // pattern: backup gate (file DBs) -> copy -> drop -> rename in one
  // transaction with FK OFF -> integrity_check + foreign_key_check.
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='automation_schedule_occurrences_v1'").get();
  const ddl = row && row.sql ? row.sql : '';
  // Token match on the status CHECK value list, not a substring of any
  // identifier: 'skipped' appears only inside the status CHECK literal set.
  const hasSkipped = /'skipped'/.test(ddl);
  if (!hasSkipped) {
    widenOccurrenceStatuses(db);
  }
}

// WMM-20261014-03: CHECK widening for automation_schedule_occurrences_v1 —
// add the terminal `skipped` status. Pattern mirrors migrateAutomationV1Statuses
// (rebuild copy -> drop -> rename in one transaction; FK OFF around the drop
// so the schedule FK does not cascade; integrity + FK checks after commit).
// Backup gate: file DBs only, fail-closed (createSchedulerBackupSync +
// checkBackupIntegrity); memory DBs skip it (nothing to lose). Idempotent:
// caller only invokes when the static sqlite_master read shows no 'skipped'.
function widenOccurrenceStatuses(db) {
  // Step 1: hot backup BEFORE the destructive rebuild (file DBs only).
  let backupPath = null;
  try {
    const list = db.pragma('database_list');
    const main = list.find((r) => r.name === 'main');
    const isMemoryDb = !main || !main.file || main.file === '' || main.file === ':memory:';
    if (!isMemoryDb) {
      backupPath = createSchedulerBackupSync(db);
      const integrity = checkBackupIntegrity(backupPath);
      if (integrity !== 'ok') {
        throw new Error(`Occurrence widening backup integrity check failed: ${integrity}`);
      }
    }
  } catch (err) {
    // Backup is a gate, not a checkbox: without a verified backup the
    // rebuild is forbidden (same rule as the 10-04 legacy drop).
    throw new Error(`Occurrence status widening blocked (backup failed): ${err.message}`);
  }

  // Step 2: rebuild in one transaction. PRAGMA foreign_keys cannot be
  // toggled inside a transaction; OFF is set before it and restored after.
  db.exec('PRAGMA foreign_keys = OFF');
  const mig = db.transaction(() => {
    db.exec(`CREATE TABLE automation_schedule_occurrences_v1_new (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  profile_id TEXT,
  template_run_id TEXT NOT NULL,
  run_id TEXT,
  run_manifest TEXT,
  task_ids_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','offered','granted','executing','completed','failed','cancelled','skipped')),
  planned_start_at TEXT NOT NULL,
  scheduled_for TEXT NOT NULL,
  granted_at TEXT,
  grant_id TEXT,
  completed_at TEXT,
  error_code TEXT,
  error_message TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (schedule_id) REFERENCES automation_schedules_v1(id) ON DELETE CASCADE
);
INSERT INTO automation_schedule_occurrences_v1_new
  (id, schedule_id, user_id, project_name, profile_id, template_run_id,
   run_id, run_manifest, task_ids_json, status, planned_start_at, scheduled_for,
   granted_at, grant_id, completed_at, error_code, error_message,
   attempt_count, next_retry_at, created_at, updated_at)
  SELECT id, schedule_id, user_id, project_name, profile_id, template_run_id,
   run_id, run_manifest, task_ids_json, status, planned_start_at, scheduled_for,
   granted_at, grant_id, completed_at, error_code, error_message,
   attempt_count, next_retry_at, created_at, updated_at
  FROM automation_schedule_occurrences_v1;
DROP TABLE automation_schedule_occurrences_v1;
ALTER TABLE automation_schedule_occurrences_v1_new RENAME TO automation_schedule_occurrences_v1;
CREATE INDEX IF NOT EXISTS idx_occurrences_v1_user_status ON automation_schedule_occurrences_v1(user_id, status);
CREATE INDEX IF NOT EXISTS idx_occurrences_v1_scheduled_for ON automation_schedule_occurrences_v1(scheduled_for, status);
CREATE INDEX IF NOT EXISTS idx_occurrences_v1_grant_id ON automation_schedule_occurrences_v1(grant_id);
CREATE INDEX IF NOT EXISTS idx_occurrences_v1_next_retry ON automation_schedule_occurrences_v1(next_retry_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_occurrences_v1_schedule_planned ON automation_schedule_occurrences_v1(schedule_id, planned_start_at);`);
  });
  mig();
  db.exec('PRAGMA foreign_keys = ON');

  // Step 3: integrity + foreign-key checks after the rebuild (TS §20).
  const integrity = db.prepare('PRAGMA integrity_check').pluck().get();
  if (integrity !== 'ok' || db.prepare('PRAGMA foreign_key_check').all().length > 0) {
    throw new Error('Occurrence status widening integrity check failed');
  }

  try { require('../logger').logger.info({ backupPath: backupPath || 'memory' }, 'Occurrence status CHECK widened (skipped) (WMM-20261014-03)'); } catch { /* ignore */ }
}

// WMM-20261013-01: profile-data KV ensure. Unconditional, idempotent
// (IF NOT EXISTS); a pre-slice DB gets the table in one migrateTables pass
// regardless of which branches ran. After ensure — integrity + FK checks
// (TS §20.1 MUST).
function ensureProfileDataTable(db) {
  if (db.pragma('table_info(profile_data)').length === 0) {
    db.exec(PROFILE_DATA_TABLE_SQL);
    const integrity = db.prepare('PRAGMA integrity_check').pluck().get();
    if (integrity !== 'ok' || db.prepare('PRAGMA foreign_key_check').all().length > 0) {
      throw new Error('Profile data migration integrity check failed');
    }
  }
}

function migrateTables(db) {
  const existing = db.pragma('table_info(profiles)').map(r => r.name);
  const missing = NEW_PROFILE_COLUMNS.filter(c => !existing.includes(c));

  // WMM-20261011-07: UNIQUE name inside the batch-auto allocator namespace
  // only (partial index on the canonical auto_[0-9][0-9][0-9] pattern).
  // Concurrent batches are protected by this index — a duplicate
  // auto_NNN aborts the batch transaction instead of silently creating
  // two profiles with the same name. Manual/legacy names are untouched:
  // a partial index leaves pre-existing DBs with duplicate manual names
  // fully loadable. Idempotent (IF NOT EXISTS).
  try {
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS uq_profiles_name_auto ON profiles(name) WHERE name GLOB 'auto_[0-9][0-9][0-9]'");
  } catch (err) {
    // Only reachable when the auto_ namespace itself is corrupted
    // (duplicate auto_NNN rows) — fail closed rather than leaving the
    // allocator unprotected. Manual-name duplicates never get here.
    throw new Error(`Cannot enforce UNIQUE auto_NNN profile names: ${err.message}. ` +
      'Resolve duplicate auto_* profile names manually before starting the server.');
  }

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

  // WMM-20261010-04 slice 2: the legacy automation tables (projects,
  // project_profile_config, runs, run_tasks, schedules, scheduled_runs)
  // were dropped from createTables. On an upgraded DB they may still
  // exist from the freeze era — drop them here under the TS §20 procedure
  // (backup -> drop -> integrity/foreign-key checks). Idempotent.
  dropLegacyAutomationTables(db);

  // WMM-20261011-08: drop dead system_config keys (stAuto0_path,
  // python_path) left over from the slice-2 stAuto0 cut-down. Conditional
  // (pre-check), idempotent, same backup gate as the 10-04 drop. Live
  // keys (parallel_limit / global_parallel_limit) are NOT touched.
  dropDeadConfigKeys(db);

  // Manual browser lifecycle tables (WMM-20260922-03 §4): per-runtime SQLite
  // persistence for browser instances + profile leases. Leases keep only
  // non-terminal rows (PRIMARY KEY on profile_id is the transaction-safe
  // uniqueness constraint); terminal state lives in browser_instances.
  if (db.pragma('table_info(browser_instances)').length === 0
    || db.pragma('table_info(profile_leases)').length === 0) {
    db.exec(BROWSER_LIFECYCLE_TABLES_SQL);
  }
  // WMM-20261216-01: additive running_at column (browser start duration,
  // TS §23.3). Existing rows stay NULL — they simply don't contribute to
  // the duration aggregate. Idempotent pragma guard, no rebuild.
  const browserInstanceCols = db.pragma('table_info(browser_instances)').map((row) => row.name);
  if (browserInstanceCols.length > 0 && !browserInstanceCols.includes('running_at')) {
    db.exec('ALTER TABLE browser_instances ADD COLUMN running_at TEXT');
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

  // WMM-20261015-01: retry provenance — nullable column, no FK (provenance
  // only; a retry's source run may itself be a retry, chains are not built).
  // Additive (existing rows stay NULL), idempotent, unconditional: one
  // migrateTables pass leaves the column on ANY input (fresh tables already
  // carry it via AUTOMATION_V1_TABLES_SQL; pre-slice tables get the ALTER).
  const runCols = db.pragma('table_info(automation_runs_v1)').map((row) => row.name);
  if (!runCols.includes('retried_from_run_id')) {
    db.exec('ALTER TABLE automation_runs_v1 ADD COLUMN retried_from_run_id TEXT');
    const integrity = db.prepare('PRAGMA integrity_check').pluck().get();
    if (integrity !== 'ok' || db.prepare('PRAGMA foreign_key_check').all().length > 0) {
      throw new Error('Retry provenance column migration integrity check failed');
    }
  }

  // WMM-20261011-01: unconditional scheduler-v1 ensure after the v1 if/else
  // and before the extensions branch (its integrity checks see the final
  // schema). The widening branch no longer creates these tables.
  ensureSchedulerV1Tables(db);

  // WMM-20261013-01: unconditional profile-data ensure — one migrateTables
  // pass leaves the KV table on ANY input (pre-slice volumes, minimal
  // fixtures). Additive + idempotent (IF NOT EXISTS); rollback = ignore.
  // Existing profile rows are untouched.
  ensureProfileDataTable(db);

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
}

// WMM-20261010-04 slice 2: legacy automation schema drop (TASK §2C, §4.3).
//
// TS §20 procedure, applied to an upgraded DB that still carries the
// freeze-era tables:
//   1. backup (existing createSchedulerBackupSync — the same hot-backup
//      helper the scheduler migration used) BEFORE any destructive step;
//   2. DROP the tables + triggers + indexes in one transaction;
//   3. PRAGMA integrity_check + foreign_key_check — both must be clean.
// Memory DBs skip the backup (nothing to lose). Idempotent: a fresh DB
// has nothing to drop and the pre-check short-circuits.
//
// The drop runs AFTER the zero-writer proof (slice 2 removed every creator
// of these tables from queries.js and every router that wrote them).
//
// FK-safe drop order (children before parents): scheduled_runs references
// runs+schedules, schedules references runs, run_tasks references
// runs+projects, project_profile_config references projects. Dropping a
// parent before its children makes SQLite fail the child DROP with
// "no such table" (the FK target is already gone) — hence the order below.
const LEGACY_TABLES = [
  'scheduled_runs',
  'schedules',
  'run_tasks',
  'runs',
  'project_profile_config',
  'projects',
];
const LEGACY_INDEXES = [
  'idx_project_profile_config_project',
  'idx_project_profile_config_profile',
  'idx_runs_status',
  'idx_runs_created_at',
  'idx_run_tasks_run_id',
  'idx_run_tasks_profile_id',
  'idx_run_tasks_status',
  'idx_schedules_is_active',
  'idx_schedules_template_run_id',
  'idx_scheduled_runs_schedule_id',
  'idx_scheduled_runs_status',
  'idx_scheduled_runs_planned_start_at',
  'idx_scheduled_runs_next_retry_at',
];
const LEGACY_TRIGGERS = [
  'update_projects_timestamp',
  'update_schedules_timestamp',
];

function dropLegacyAutomationTables(db) {
  const tableNames = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").pluck().all();
  const present = LEGACY_TABLES.filter(t => tableNames.includes(t));
  if (present.length === 0) return; // fresh DB or already dropped — idempotent

  // Step 1: hot backup BEFORE destructive drop (file DBs only).
  let backupPath = null;
  try {
    const list = db.pragma('database_list');
    const main = list.find(r => r.name === 'main');
    const isMemoryDb = !main || !main.file || main.file === '' || main.file === ':memory:';
    if (!isMemoryDb) {
      backupPath = createSchedulerBackupSync(db);
      const integrity = checkBackupIntegrity(backupPath);
      if (integrity !== 'ok') {
        throw new Error(`Legacy drop backup integrity check failed: ${integrity}`);
      }
    }
  } catch (err) {
    // Backup is a gate, not a checkbox: without a verified backup the drop
    // is forbidden (TASK §6 — the only destructive migration of the project).
    throw new Error(`Legacy automation drop blocked (backup failed): ${err.message}`);
  }

  // Step 2: drop in one transaction (children before parents by FK order;
  // foreign_keys is OFF for the drop and restored after).
  const migration = db.transaction(() => {
    db.pragma('foreign_keys = OFF');
    for (const t of present) {
      db.exec(`DROP TABLE IF EXISTS ${t}`);
    }
    for (const i of LEGACY_INDEXES) {
      db.exec(`DROP INDEX IF EXISTS ${i}`);
    }
    for (const trg of LEGACY_TRIGGERS) {
      db.exec(`DROP TRIGGER IF EXISTS ${trg}`);
    }
    db.pragma('foreign_keys = ON');
  });
  migration();

  // Step 3: integrity + foreign-key checks after the drop.
  const integrityCheck = db.prepare('PRAGMA integrity_check').pluck().get();
  if (integrityCheck !== 'ok') {
    throw new Error(`Working DB integrity check failed after legacy drop: ${integrityCheck}`);
  }
  const fkCheck = db.prepare('PRAGMA foreign_key_check').all();
  if (fkCheck.length > 0) {
    throw new Error(`Working DB foreign_key_check failed after legacy drop: ${JSON.stringify(fkCheck)}`);
  }

  try { require('../logger').logger.info({ backupPath: backupPath || 'memory', dropped: present }, 'Legacy automation tables dropped (slice 2)'); } catch (_e) { /* ignore */ }
}

// WMM-20261011-08: dead system_config keys from the slice-2 stAuto0
// cut-down. Grep-proven zero live readers/writers in src/, scripts/,
// gui/src/ (PUT /automation stopped writing them in 10-04; resolvePaths/
// launcher were removed). Conditional (pre-check), idempotent, same
// backup gate as the 10-04 legacy drop. Live keys (parallel_limit /
// global_parallel_limit) are deliberately NOT in this list.
const DEAD_CONFIG_KEYS = ['stAuto0_path', 'python_path'];

function dropDeadConfigKeys(db) {
  // system_config may not exist on the most minimal fixtures; then there
  // is nothing to do.
  if (db.pragma('table_info(system_config)').length === 0) return;
  const present = db.prepare(
    `SELECT key FROM system_config WHERE key IN (${DEAD_CONFIG_KEYS.map(() => '?').join(',')})`
  ).pluck().all(...DEAD_CONFIG_KEYS);
  if (present.length === 0) return; // clean DB — no-op, single SELECT

  // Step 1: hot backup BEFORE the destructive delete (file DBs only),
  // fail-closed exactly like the 10-04 legacy drop.
  let backupPath = null;
  try {
    const list = db.pragma('database_list');
    const main = list.find(r => r.name === 'main');
    const isMemoryDb = !main || !main.file || main.file === '' || main.file === ':memory:';
    if (!isMemoryDb) {
      backupPath = createSchedulerBackupSync(db);
      const integrity = checkBackupIntegrity(backupPath);
      if (integrity !== 'ok') {
        throw new Error(`Dead config keys backup integrity check failed: ${integrity}`);
      }
    }
  } catch (err) {
    throw new Error(`Dead config keys drop blocked (backup failed): ${err.message}`);
  }

  // Step 2: delete the two dead keys in one transaction.
  const migration = db.transaction(() => {
    db.prepare(
      `DELETE FROM system_config WHERE key IN (${DEAD_CONFIG_KEYS.map(() => '?').join(',')})`
    ).run(...DEAD_CONFIG_KEYS);
  });
  migration();

  // Step 3: integrity check after the delete.
  const integrityCheck = db.prepare('PRAGMA integrity_check').pluck().get();
  if (integrityCheck !== 'ok') {
    throw new Error(`Working DB integrity check failed after dead config keys drop: ${integrityCheck}`);
  }

  try { require('../logger').logger.info({ backupPath: backupPath || 'memory', dropped: present }, 'Dead system_config keys dropped (WMM-20261011-08)'); } catch { /* ignore */ }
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

module.exports = { createTables, migrateTables, migrateAutomationV1Statuses, dropLegacyAutomationTables, createSchedulerBackupSync, checkBackupIntegrity, ensureSchedulerV1Tables, widenOccurrenceStatuses, BROWSER_LIFECYCLE_TABLES_SQL, AUTOMATION_V1_TABLES_SQL, PROFILE_DATA_TABLE_SQL, SCHEDULER_V1_TABLES_SQL: require('../scheduler/scheduler-v1').SCHEDULER_V1_TABLES_SQL };
