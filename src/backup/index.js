const path = require('path');
const fs = require('fs');
const { logger, getAppDir } = require('../logger');

const BACKUP_DIR = 'backups';
const DEFAULT_RETENTION_DAYS = 7;
const BACKUP_PREFIX = 'app_';
// In-process scheduler (WMM-20261014-05): one verified backup per container
// every 24 h. Backup is best-effort — it must never take down the server.
const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000;

function getBackupDir() {
  return path.join(getAppDir(), BACKUP_DIR);
}

/**
 * Временная метка вида YYYYMMDD_HHMMSS (локальное время контейнера).
 * Достаточно для одного бэкапа в сутки; коллизия в ту же секунду при
 * нескольких `--db` в одном прогоне разрешается суффиксом -N.
 */
function stamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return now.getFullYear().toString() + pad(now.getMonth() + 1) + pad(now.getDate()) + '_' +
    pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
}

function readAppVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    return pkg.version || null;
  } catch {
    return null;
  }
}

/**
 * `PRAGMA integrity_check` файла бэкапа. Readonly-коннект, поэтому
 * безопасен для любого файла (в том числе лежащего рядом с живым writer).
 * Возвращает 'ok' либо текст проблемы.
 */
function checkBackupIntegrity(backupPath) {
  const Database = require('better-sqlite3');
  if (!fs.existsSync(backupPath)) return 'backup file missing';
  let bdb = null;
  try {
    bdb = new Database(backupPath, { readonly: true });
    const result = bdb.prepare('PRAGMA integrity_check').pluck().get();
    return result;
  } catch (err) {
    return err.message;
  } finally {
    if (bdb) try { bdb.close(); } catch { /* ignore */ }
  }
}

function sidecarPathFor(backupPath) {
  return backupPath.replace(/\.db$/, '') + '.sidecar.json';
}

function writeSidecar(backupPath, { source, integrity }) {
  const sidecar = {
    created_at: new Date().toISOString(),
    source: path.basename(source),
    version: readAppVersion(),
    integrity,
  };
  fs.writeFileSync(sidecarPathFor(backupPath), JSON.stringify(sidecar, null, 2) + '\n', { mode: 0o600 });
  return sidecar;
}

/**
 * Бэкап одного подключения `db` в `backupDir` + verify + sidecar.
 * Возвращает { backupPath, integrity, sidecarPath }. Бросает при любой
 * ошибке (в loop это перехватывается и превращается в warn).
 */
async function performBackup(db, backupDir) {
  const dir = backupDir || getBackupDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  let backupPath = path.join(dir, `${BACKUP_PREFIX}${stamp()}.db`);
  // Один процесс может бэкапить несколько БД (runtime app.db + CP db) —
  // защита от коллизии имён в одну секунду.
  for (let i = 2; fs.existsSync(backupPath); i++) {
    backupPath = path.join(dir, `${BACKUP_PREFIX}${stamp()}-${i}.db`);
  }

  try {
    await db.backup(backupPath);
    logger.info(`Hot backup создан: ${backupPath}`);

    const integrity = checkBackupIntegrity(backupPath);
    if (integrity !== 'ok') {
      // Битый бэкап удаляем: старые живут до retention, мусор не должен
      // маскироваться под рабочий снимок.
      try { fs.unlinkSync(backupPath); } catch { /* ignore */ }
      throw new Error(`integrity_check бэкапа: ${integrity}`);
    }
    writeSidecar(backupPath, { source: backupPath, integrity });
    return { backupPath, integrity, sidecarPath: sidecarPathFor(backupPath) };
  } catch (err) {
    logger.error(`Ошибка hot backup: ${err.message}`);
    throw err;
  }
}

/**
 * Retention-чистка: пары `app_*.db` + sidecar старше `retentionDays`
 * удаляются. Чужие файлы (в том числе бэкапы без sidecar — исторические)
 * не трогаются.
 */
function cleanupOldBackups(backupDir, retentionDays = DEFAULT_RETENTION_DAYS) {
  if (!fs.existsSync(backupDir)) return;
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  let deleted = 0;
  for (const file of fs.readdirSync(backupDir)) {
    if (!file.startsWith(BACKUP_PREFIX) || !file.endsWith('.db')) continue;
    const filePath = path.join(backupDir, file);
    try {
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs > cutoff) continue;
      fs.unlinkSync(filePath);
      const sidecar = sidecarPathFor(filePath);
      if (fs.existsSync(sidecar)) fs.unlinkSync(sidecar);
      deleted++;
    } catch (err) {
      logger.warn(`Ошибка удаления ${file}: ${err.message}`);
    }
  }
  if (deleted > 0) logger.info(`Удалено старых бэкапов: ${deleted}`);
}

/**
 * In-process планировщик бэкапов (WMM-20261014-05, rev.2): бэкапы остаются
 * внутри контейнера. Первый прогон делает существующий boot-вызов — loop
 * только доливает периодические. Каждый тик: performBackup+verify+sidecar
 * + retention, всё в try/catch — ошибка логируется warn'ом и цикл живёт.
 * Перекрытие: если предыдущий прогон ещё идёт — тик скипается (очереди нет).
 *
 * @param {{db, getBackupDir?: () => string, intervalMs?: number,
 *          retentionDays?: number, logger?: object}} opts
 * @returns {{stop: () => void}}
 */
function startBackupLoop(opts) {
  const {
    db,
    getBackupDir: getDir = getBackupDir,
    intervalMs = DEFAULT_INTERVAL_MS,
    retentionDays = DEFAULT_RETENTION_DAYS,
  } = opts || {};
  const log = (opts && opts.logger) || logger;
  if (!db) throw new Error('startBackupLoop: db обязателен');

  let inFlight = false;
  let stopped = false;

  const runOnce = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const dir = getDir();
      await performBackup(db, dir);
      cleanupOldBackups(dir, retentionDays);
    } catch (err) {
      log.warn(`Периодический бэкап пропущен (некритично): ${err.message}`);
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(runOnce, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

module.exports = {
  performBackup,
  cleanupOldBackups,
  getBackupDir,
  checkBackupIntegrity,
  writeSidecar,
  sidecarPathFor,
  startBackupLoop,
  BACKUP_PREFIX,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_INTERVAL_MS,
};
