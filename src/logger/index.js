const pino = require('pino');
const path = require('path');
const fs = require('fs');
const { getDataDir } = require('../core/data-dir');

function getAppDir() {
  return getDataDir();
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

const appDir = getAppDir();
ensureDir(appDir);
ensureDir(path.join(appDir, 'logs'));
ensureDir(path.join(appDir, 'logs', 'runs'));

let coreTarget;
try {
  require.resolve('pino-roll');
  coreTarget = {
    target: 'pino-roll',
    level: 'info',
    options: {
      file: path.join(appDir, 'logs', 'core.log'),
      size: '10m',
      limit: { count: 5 },
      mkdir: true,
    },
  };
} catch {
  coreTarget = {
    target: 'pino/file',
    level: 'info',
    options: { destination: path.join(appDir, 'logs', 'core.log'), mkdir: true },
  };
}

const targets = [coreTarget];

if (process.env.NODE_ENV !== 'production') {
  try {
    require.resolve('pino-pretty');
    targets.push({
      target: 'pino-pretty',
      level: 'info',
      options: {},
    });
  } catch { /* pino-pretty not available */ }
} else {
  targets.push({
    target: 'pino/file',
    options: { destination: 1 },
    level: 'info',
  });
}

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  transport: { targets },
});

function createProfileLogger(profileId) {
  const logsDir = path.join(appDir, 'logs');
  ensureDir(logsDir);

  const logFile = path.join(logsDir, `profile_${profileId}.log`);
  const dest = pino.destination({ dest: logFile, sync: true });

  return pino({
    level: 'debug',
  }, dest);
}

// --- Run-логи automation ---

const RUN_NAME_LIMIT = 100;

function getLogRoot() {
  return path.join(getAppDir(), 'logs');
}

function getRunLogsDir() {
  return path.join(getLogRoot(), 'runs');
}

// WMM-20261216-02 (TS §23.4): retention — mutable application config в KV
// (не env). Ключи читает каждый тик лупа и каждый ручной запуск; дефолты
// равны старым константам, поведение не меняется до первого PUT.
const LOG_RETENTION_DAYS_KEY = 'log_retention_days';
const LOG_RETENTION_MAX_BYTES_KEY = 'log_retention_max_bytes';
const LOG_CLEANUP_LAST_KEY = 'log_cleanup_last';
const LOG_RETENTION_DAYS_DEFAULT = 30;
const LOG_RETENTION_MAX_BYTES_DEFAULT = 1024 * 1024 * 1024;
const LOG_RETENTION_DAYS_MIN = 1;
const LOG_RETENTION_DAYS_MAX = 3650;
const LOG_RETENTION_MAX_BYTES_MIN = 10 * 1024 * 1024;
const LOG_RETENTION_MAX_BYTES_MAX = 1024 * 1024 * 1024 * 1024;
// Интервал лупа — константа, не конфиг (D3).
const LOG_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
// Не-терминальные статусы automation_runs_v1 —1:1 с
// src/api/automation-runtime.js:236; profiles — из CHECK schema.js:120.
const ACTIVE_RUN_LOG_STATUSES = ['queued', 'running', 'cancelling', 'waiting_lease', 'starting_browser'];
const ACTIVE_PROFILE_LOG_STATUSES = ['starting', 'running'];

// single-flight: boot, луп и ручной POST делят один runner — параллельный
// запуск отклоняется CLEANUP_IN_PROGRESS (409 на API).
let cleanupInFlight = false;

function isLogCleanupInProgress() {
  return cleanupInFlight;
}

/**
 * Безопасное имя файла: только символы, допустимые в имени файла на всех
 * платформах. Убирает хвостовые точки/пробелы и ограничивает длину.
 */
function sanitizeLogName(raw, fallback) {
  const cleaned = String(raw == null ? '' : raw)
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/[.\s]+$/g, '')
    .slice(0, RUN_NAME_LIMIT);
  return cleaned || fallback || 'profile';
}

/**
 * Единый путь run-лога: logs/runs/<run_id>/<safe_profile_name>.log.
 * Не выполняет файловых операций — только вычисляет пути.
 */
function resolveRunLogPath(runId, profileName, profileId) {
  const safeRun = sanitizeLogName(runId, 'run');
  const fallback = profileId ? `profile_${profileId}` : 'profile';
  const safeProfile = sanitizeLogName(profileName, fallback);
  const dir = path.join(getRunLogsDir(), safeRun);
  const filePath = path.join(dir, `${safeProfile}.log`);
  return { dir, filePath, safeProfile };
}

/**
 * Структурированная строка этапа run-лога в формате JSON.
 * Ошибки записи не роняют вызывающий код (логируется в основной logger).
 */
function appendRunStage(logPath, stage, data = {}) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    stage,
    ...data,
  });
  try {
    fs.appendFileSync(logPath, line + '\n', 'utf8');
  } catch (err) {
    logger.error({ logPath, stage, err: err.message }, 'Failed to append run stage');
  }
}

/**
 * Чтение retention-конфига из KV. Мусор/вне-диапазон → дефолт (старые
 * константы): битый KV никогда не блокирует очистку и не меняет поведение.
 */
function readLogRetention(configQueries) {
  let days = LOG_RETENTION_DAYS_DEFAULT;
  let maxBytes = LOG_RETENTION_MAX_BYTES_DEFAULT;
  if (configQueries) {
    const d = Number(configQueries.get(LOG_RETENTION_DAYS_KEY));
    if (Number.isFinite(d) && d >= LOG_RETENTION_DAYS_MIN && d <= LOG_RETENTION_DAYS_MAX) {
      days = Math.floor(d);
    }
    const m = Number(configQueries.get(LOG_RETENTION_MAX_BYTES_KEY));
    if (Number.isFinite(m) && m >= LOG_RETENTION_MAX_BYTES_MIN && m <= LOG_RETENTION_MAX_BYTES_MAX) {
      maxBytes = Math.floor(m);
    }
  }
  return { days, maxBytes };
}

/**
 * Активные владельцы логов ИЗ БД (D2): non-terminal run'ы и живые
 * профили. `extraActiveRunId` — тестовый/явный оверрайд. Падение запроса
 * БД — исключение наверх: runLogCleanup залогирует, тик лупа не упадёт,
 * а очистка будет повторена следующим запуском (никаких «вслепую»).
 */
function activeLogOwners(db, extraActiveRunId) {
  const runIds = new Set();
  const profileIds = new Set();
  if (extraActiveRunId != null) runIds.add(String(extraActiveRunId));
  if (!db) return { runIds, profileIds };
  const runPlaceholders = ACTIVE_RUN_LOG_STATUSES.map(() => '?').join(',');
  for (const row of db.prepare(
    `SELECT id FROM automation_runs_v1 WHERE status IN (${runPlaceholders})`,
  ).all(...ACTIVE_RUN_LOG_STATUSES)) {
    runIds.add(String(row.id));
  }
  const profPlaceholders = ACTIVE_PROFILE_LOG_STATUSES.map(() => '?').join(',');
  for (const row of db.prepare(
    `SELECT id FROM profiles WHERE status IN (${profPlaceholders})`,
  ).all(...ACTIVE_PROFILE_LOG_STATUSES)) {
    profileIds.add(String(row.id));
  }
  return { runIds, profileIds };
}

function dirSizeBytes(dirPath) {
  let size = 0;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        size += dirSizeBytes(full);
      } else if (entry.isFile()) {
        size += fs.statSync(full).size;
      }
    }
  } catch { /* ignore */ }
  return size;
}

/**
 * Сбор кандидатов ВСЕГО log root (FR1): каталоги в runs/ (единица удаления
 * — каталог run'а, как в прежнем cleanupRunLogs) + файлы profile_*.log
 * верхнего уровня. core.log* / profiles/ не кандидаты (ротация pino-roll —
 * вне скоупа). Symlink-записи не читаются и не линкуются дальше (D6).
 */
function collectLogCandidates(logRoot) {
  const out = [];
  const push = (full, stat, meta) => out.push({ path: full, size: stat.size, mtime: stat.mtimeMs, ...meta });

  let runsEntries = [];
  try { runsEntries = fs.readdirSync(path.join(logRoot, 'runs'), { withFileTypes: true }); } catch { /* no runs dir */ }
  for (const entry of runsEntries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const dirPath = path.join(logRoot, 'runs', entry.name);
    try {
      const stat = fs.statSync(dirPath);
      push(dirPath, { size: dirSizeBytes(dirPath), mtimeMs: stat.mtimeMs }, { kind: 'run', runId: entry.name });
    } catch { /* raced */ }
  }

  let topEntries = [];
  try { topEntries = fs.readdirSync(logRoot, { withFileTypes: true }); } catch { return out; }
  for (const entry of topEntries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    if (!/^profile_[^/]+\.log$/.test(entry.name)) continue;
    const profileId = entry.name.slice('profile_'.length, -'.log'.length);
    const full = path.join(logRoot, entry.name);
    try { push(full, fs.statSync(full), { kind: 'profile', profileId }); } catch { /* raced */ }
  }
  return out;
}

/**
 * Realpath-барьер (D6, паттерн backup/export.js): удаление только если
 * реальный путь кандидата лежит внутри реального log root. Symlink-своп
 * между lstat и rm закрыт повторной проверкой.
 */
function isInsideRealLogRoot(realRoot, target) {
  return target === realRoot || target.startsWith(realRoot + path.sep);
}

/**
 * Движок очистки log root (FR1): возрастной проход, затем size-cap
 * (самые старые вперёд), активные исключения из БД, realpath-containment,
 * freed_bytes по stat ДО rm, KV-стамп log_cleanup_last.
 *
 * @returns {{removed: number, freed_bytes: number, skipped_active: number}}
 */
function cleanupLogs(opts = {}) {
  const { db, days, maxBytes, logger: log, configQueries, activeRunId } = opts;
  const logRoot = getLogRoot();
  const result = { removed: 0, freed_bytes: 0, skipped_active: 0 };

  let realRoot = null;
  try { realRoot = fs.realpathSync(logRoot); } catch { return result; }

  const active = activeLogOwners(db, activeRunId);
  const all = collectLogCandidates(logRoot);
  const now = Date.now();
  const ageMs = days * 24 * 60 * 60 * 1000;

  const isActive = (c) => (c.kind === 'run' ? active.runIds.has(c.runId) : active.profileIds.has(c.profileId));

  const removeOne = (c) => {
    // Барьеры строго ПЕРЕД удалением: symlink → skip; realpath → containment.
    let st;
    try { st = fs.lstatSync(c.path); } catch { return false; }
    if (st.isSymbolicLink()) return false;
    let real;
    try { real = fs.realpathSync(c.path); } catch { return false; }
    if (!isInsideRealLogRoot(realRoot, real)) {
      log && log.warn({ path: c.path }, 'Log cleanup: candidate outside log root — skipped');
      return false;
    }
    // freed_bytes = размер ДО удаления (D6): у каталога run'а это
    // рекурсивная сумма (lstat-размер каталога — лишь метаданные).
    const freed = c.kind === 'run' ? dirSizeBytes(c.path) : st.size;
    try {
      fs.rmSync(c.path, { recursive: true, force: true });
      result.removed++;
      result.freed_bytes += freed;
      return true;
    } catch { return false; }
  };

  // 1. Возрастной проход.
  for (const c of all) {
    if (isActive(c)) { result.skipped_active++; continue; }
    if (now - c.mtime <= ageMs) continue;
    removeOne(c);
  }

  // 2. Size-cap: суммарный объём остатка > maxBytes → самые старые вперёд.
  let remaining = all.filter((c) => !isActive(c) && !isRemoved(c.path));
  let total = remaining.reduce((s, c) => s + c.size, 0);
  if (total > maxBytes) {
    remaining.sort((a, b) => a.mtime - b.mtime);
    for (const c of remaining) {
      if (total <= maxBytes) break;
      const sizeBefore = c.size;
      if (removeOne(c)) total -= sizeBefore;
    }
  }

  if (configQueries) {
    try {
      configQueries.set(LOG_CLEANUP_LAST_KEY, JSON.stringify({
        at: new Date().toISOString(),
        removed: result.removed,
        freed_bytes: result.freed_bytes,
      }));
    } catch { /* stamp best-effort */ }
  }
  // FR1(7): итог — info при removed > 0 (сам вызов best-effort).
  if (result.removed > 0) {
    try {
      (log || logger).info({ removed: result.removed, freed_bytes: result.freed_bytes, skipped_active: result.skipped_active }, 'Log cleanup finished');
    } catch { /* ignore */ }
  }
  return result;
}

function isRemoved(p) {
  try { fs.lstatSync(p); return false; } catch { return true; }
}

/**
 * Single-flight runner: boot, луп и ручной POST шарят один guarded запуск.
 * Параллельный вызов бросает { code: 'CLEANUP_IN_PROGRESS' } → 409 на API.
 * `days`/`maxBytes` из opts (getConf тика) имеют приоритет над KV-чтением.
 */
function runLogCleanup(opts = {}) {
  if (cleanupInFlight) {
    throw Object.assign(new Error('Log cleanup already running'), { code: 'CLEANUP_IN_PROGRESS' });
  }
  cleanupInFlight = true;
  try {
    const conf = Number.isFinite(opts.days) && Number.isFinite(opts.maxBytes)
      ? { days: opts.days, maxBytes: opts.maxBytes }
      : readLogRetention(opts.configQueries);
    return cleanupLogs({ ...opts, days: conf.days, maxBytes: conf.maxBytes });
  } finally {
    cleanupInFlight = false;
  }
}

/**
 * Периодический запуск (FR4): интервал 24ч — константа; `getConf()`
 * читает KV на КАЖДОМ тике (свежий PUT применяется без рестарта). unref —
 * таймер не держит процесс; best-effort: сбой тика логируется, луп живёт.
 */
function startLogCleanupLoop(opts = {}) {
  const { intervalMs = LOG_CLEANUP_INTERVAL_MS, logger: log, getConf } = opts;
  const timer = setInterval(() => {
    try {
      const conf = typeof getConf === 'function'
        ? (getConf() || {})
        : readLogRetention(opts.configQueries);
      runLogCleanup({ ...opts, days: conf.days, maxBytes: conf.maxBytes });
    } catch (err) {
      (log || logger).warn({ err: err.message }, 'Log cleanup tick failed');
    }
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return {
    stop() { clearInterval(timer); },
  };
}

module.exports = {
  logger,
  createProfileLogger,
  getAppDir,
  getLogRoot,
  getRunLogsDir,
  sanitizeLogName,
  resolveRunLogPath,
  appendRunStage,
  cleanupLogs,
  runLogCleanup,
  isLogCleanupInProgress,
  startLogCleanupLoop,
  readLogRetention,
  LOG_RETENTION_DAYS_KEY,
  LOG_RETENTION_MAX_BYTES_KEY,
  LOG_CLEANUP_LAST_KEY,
  LOG_RETENTION_DAYS_DEFAULT,
  LOG_RETENTION_MAX_BYTES_DEFAULT,
  LOG_RETENTION_DAYS_MIN,
  LOG_RETENTION_DAYS_MAX,
  LOG_RETENTION_MAX_BYTES_MIN,
  LOG_RETENTION_MAX_BYTES_MAX,
  LOG_CLEANUP_INTERVAL_MS,
};