'use strict';

/**
 * Backup restore mechanics (WMM-20261014-07 §1/§4).
 *
 * The reverse road of the backup export slice: the user downloads a backup
 * (WMM-20261014-06), stages it through the API and the process applies it
 * on the next boot — before initDatabase, when no writer holds the live
 * database. Live replacement without a restart is forbidden by
 * construction (the writer handle only exists after init), so staging +
 * boot-apply is the only mechanism: upload stages, stop/start applies.
 *
 * The module is pure filesystem mechanics + SQLite verify:
 *   stageUploadedBackup — validate + store one staged file + marker
 *   readRestoreMarker   — marker presence (drives restore_pending)
 *   consumeRestoreMarker — marker deleted after a decided boot
 *   verifyStagedBackup  — integrity + app-table check of a staged file
 *   applyPendingRestore — boot hook: pre-restore copy + replace + verify
 *   sweepRestoreDir     — retention of staged garbage (7 days)
 *
 * Invariants (TASK §4/§6):
 *   - staged filenames are server-generated (`staged-<stamp>.db`), the
 *     client name is never used anywhere, not even for display;
 *   - validation (integrity + application tables) runs BEFORE the file
 *     is stored — a broken staged file never exists on disk;
 *   - the marker is always consumed on a decided boot (ok or verify-fail)
 *     so a broken staged cannot retry on every boot — the staged file is
 *     kept for inspection, the boot continues on the live database;
 *   - the live file is only replaced when the staged verify passed;
 *     a failed verify of the REPLACED live file logs loudly and the boot
 *     continues (migration fails loudly — observability over zombie boot);
 *   - the pre-restore copy is an ordinary `app_<stamp>.db` backup
 *     (listable/downloadable) so an operator can roll back manually.
 */

const fs = require('fs');
const path = require('path');
const { logger } = require('../logger');
const { checkBackupIntegrity, writeSidecar } = require('./index');

const RESTORE_DIR = 'restore';
const MARKER_FILE = 'restore.json';
const STAGED_PREFIX = 'staged-';
const PRE_RESTORE_PREFIX = 'pre-restore-';
const RESTORE_RETENTION_DAYS = 7;

// Application tables required inside a restored database: the runtime
// database must carry `profiles`, the control-plane database `cp_users`.
// A valid SQLite file of a foreign schema fails validation (§5 п.3).
const RUNTIME_APP_TABLES = ['profiles'];
const CP_APP_TABLES = ['cp_users'];

function getRestoreDir(backupDir) {
  return path.join(backupDir, RESTORE_DIR);
}

function markerPath(restoreDir) {
  return path.join(restoreDir, MARKER_FILE);
}

/**
 * Временная метка вида YYYYMMDD_HHMMSS (локальное время контейнера) —
 * та же, что в src/backup/index.js; коллизия в ту же секунду (перезаливка
 * в одном процессе) разрешается суффиксом -N.
 */
function stamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return now.getFullYear().toString() + pad(now.getMonth() + 1) + pad(now.getDate()) + '_' +
    pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
}

/**
 * Таблицы приложения в staged-файле. Readonly-коннект, integrity
 * проверили до. Возвращает { integrity, tables } либо { error }.
 */
function inspectStaged(filePath) {
  const Database = require('better-sqlite3');
  if (!fs.existsSync(filePath)) return { error: 'staged file missing' };
  let bdb = null;
  try {
    bdb = new Database(filePath, { readonly: true });
    const integrity = bdb.prepare('PRAGMA integrity_check').pluck().get();
    if (integrity !== 'ok') return { error: `integrity_check: ${integrity}` };
    const tables = bdb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
    return { integrity, tables };
  } catch (err) {
    return { error: err.message };
  } finally {
    if (bdb) try { bdb.close(); } catch { /* ignore */ }
  }
}

/**
 * Проверка staged-файла для применения: integrity ok + обязательные
 * таблицы приложения присутствуют. `appTables` — список обязательных
 * таблиц (RUNTIME_APP_TABLES или CP_APP_TABLES).
 */
function verifyStagedBackup(filePath, appTables = RUNTIME_APP_TABLES) {
  const info = inspectStaged(filePath);
  if (info.error) return { ok: false, reason: info.error };
  const missing = appTables.filter((t) => !info.tables.includes(t));
  if (missing.length > 0) {
    return { ok: false, reason: `missing application tables: ${missing.join(', ')}` };
  }
  return { ok: true };
}

/**
 * Стадия загруженного бэкапа: валидация ДО сохранения, серверное имя,
 * маркер. Буфер уже bounded (express.raw + gateway), здесь — только
 * бизнес-валидация.
 *
 * @param {object} opts
 * @param {string} opts.backupDir      каталог бэкапов (restore/ внутри)
 * @param {Buffer} opts.buffer         тело запроса
 * @param {string[]} [opts.appTables]  обязательные таблицы приложения
 * @returns {{staged: string, restore_pending: true, size: number}}
 * @throws {Error & {code: 'INVALID_RESTORE_INPUT'}} при любой неудаче
 *        валидации (файл не сохраняется, tmp удаляется)
 */
function stageUploadedBackup({ backupDir, buffer, appTables = RUNTIME_APP_TABLES }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw invalidRestoreInput('Empty backup body');
  }
  if (!backupDir || typeof backupDir !== 'string') {
    throw invalidRestoreInput('Backup directory is not available');
  }

  const restoreDir = getRestoreDir(backupDir);
  fs.mkdirSync(restoreDir, { recursive: true, mode: 0o700 });

  // Валидация через tmp-файл: битый/чужой файл ни секунды не лежит под
  // «легитимным» staged-именем. tmp всегда удаляется.
  const tmpPath = path.join(restoreDir, `tmp-${stamp()}-${process.pid}.db`);
  try {
    fs.writeFileSync(tmpPath, buffer, { mode: 0o600 });
    const verify = verifyStagedBackup(tmpPath, appTables);
    if (!verify.ok) {
      throw invalidRestoreInput(`Backup validation failed: ${verify.reason}`);
    }
    // Перезаливка заменяет: старый staged + маркер удаляются перед
    // записью новых — на диске всегда ровно один staged и один маркер.
    let stagedName = `${STAGED_PREFIX}${stamp()}.db`;
    let stagedPath = path.join(restoreDir, stagedName);
    for (let i = 2; fs.existsSync(stagedPath); i++) {
      stagedName = `${STAGED_PREFIX}${stamp()}-${i}.db`;
      stagedPath = path.join(restoreDir, stagedName);
    }
    removeStagedFiles(restoreDir);
    fs.renameSync(tmpPath, stagedPath);
    const marker = {
      filename: stagedName,
      requested_at: new Date().toISOString(),
      size: buffer.length,
    };
    fs.writeFileSync(markerPath(restoreDir), JSON.stringify(marker, null, 2) + '\n', { mode: 0o600 });
    logger.info({ staged: stagedName, size: buffer.length }, 'Backup restore staged');
    return { staged: stagedName, restore_pending: true, size: buffer.length };
  } finally {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
  }
}

function removeStagedFiles(restoreDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(restoreDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.startsWith(STAGED_PREFIX) && entry.endsWith('.db')) {
      try { fs.unlinkSync(path.join(restoreDir, entry)); } catch { /* ignore */ }
    }
  }
  try { if (fs.existsSync(markerPath(restoreDir))) fs.unlinkSync(markerPath(restoreDir)); } catch { /* ignore */ }
}

function invalidRestoreInput(message) {
  const err = new Error(message || 'Invalid restore input');
  err.code = 'INVALID_RESTORE_INPUT';
  return err;
}

/**
 * Маркер restore: { filename, requested_at } либо null. Битый/пустой
 * маркер = «маркера нет» (boot не делает ничего) — parse-ошибка не
 * отличается поведением.
 */
function readRestoreMarker(backupDir) {
  try {
    const raw = fs.readFileSync(markerPath(getRestoreDir(backupDir)), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && typeof parsed.filename === 'string' && parsed.filename !== '') {
      return { filename: parsed.filename, requested_at: typeof parsed.requested_at === 'string' ? parsed.requested_at : null };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Маркер удалён — решение на boot принято. Идемпотентно.
 */
function consumeRestoreMarker(backupDir) {
  try {
    const p = markerPath(getRestoreDir(backupDir));
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch { /* ignore */ }
}

/**
 * Boot-хук применения staged-восстановления (TASK §4):
 *   маркера нет          -> ноль поведения
 *   staged verify fail   -> съесть маркер, staged оставить, boot live
 *   verify ok            -> pre-restore копия -> замена -> verify live
 *                           ok  -> съесть маркер + удалить staged
 *                           fail-> громкий error-лог (pre-restore на месте),
 *                                 маркер съеден, staged удалён (файл уже
 *                                 переехал как live) — boot ПРОДОЛЖАЕТСЯ
 *
 * @param {object} opts
 * @param {string} opts.backupDir    каталог бэкапов
 * @param {string} opts.liveDbPath   путь к живой БД (app.db / cp db)
 * @param {string[]} [opts.appTables]
 * @param {object} [opts.logger]     инжектируемый логгер (тесты)
 * @param {Function} [opts.copyFn]   (livePath, targetPath) -> Promise —
 *                                  инжектируемая копия живого файла
 * @returns {{applied: boolean, reason: string|null}}
 */
async function applyPendingRestore({
  backupDir,
  liveDbPath,
  appTables = RUNTIME_APP_TABLES,
  logger: log = logger,
  copyFn = null,
}) {
  const marker = readRestoreMarker(backupDir);
  if (!marker) return { applied: false, reason: null };

  const restoreDir = getRestoreDir(backupDir);
  const stagedPath = path.join(restoreDir, marker.filename);
  const verify = verifyStagedBackup(stagedPath, appTables);
  if (!verify.ok) {
    // Битый staged никогда не ломает старт: съедаем маркер (не ретраить
    // каждую загрузку), staged оставляем для разбора, живём на живой БД.
    consumeRestoreMarker(backupDir);
    log.error({ staged: marker.filename, reason: verify.reason }, 'Restore staged backup failed verification — marker consumed, booting live database');
    return { applied: false, reason: verify.reason };
  }

  // Pre-restore страховка: копия живого файла (лучшее усилие — копирование
  // не критично для замены; при сбое копирования заменяем без страховки,
  // но это fail-closed логом: оператор предупреждён).
  const copyLive = copyFn || defaultCopyLive;
  const preRestorePath = path.join(backupDir, `${PRE_RESTORE_PREFIX}${stamp()}.db`);
  try {
    await copyLive(liveDbPath, preRestorePath);
    // Аудируемость страховочной копии (WMM-20261014-07 review D):
    // sidecar + integrity_check, как у обычного бэкапа — иначе копия
    // неотличима от непроверенного файла.
    const integrity = checkBackupIntegrity(preRestorePath);
    writeSidecar(preRestorePath, { source: path.basename(liveDbPath), integrity });
    log.info({ pre_restore: path.basename(preRestorePath), integrity }, 'Pre-restore copy of live database created');
  } catch (err) {
    log.error({ err: err.message }, 'Pre-restore copy failed — replacing live database without safety copy');
  }

  // Замена staged -> live (файловые операции, writer'а нет по построению).
  try {
    // Живая БД в WAL-режиме имеет -wal/-shm рядом: копия staged их не
    // содержит, поэтому чистим sidecar-файлы у цели, чтобы SQLite не
    // подхватил чужой WAL к новому файлу.
    for (const suffix of ['-wal', '-shm']) {
      try { if (fs.existsSync(liveDbPath + suffix)) fs.unlinkSync(liveDbPath + suffix); } catch { /* ignore */ }
    }
    fs.renameSync(stagedPath, liveDbPath);
  } catch (err) {
    // Замена не удалась (например, live занят): маркер съеден, staged
    // на месте (rename не сработал), boot продолжается на живой БД.
    consumeRestoreMarker(backupDir);
    log.error({ err: err.message }, 'Restore replace failed — marker consumed, booting live database');
    return { applied: false, reason: err.message };
  }

  // Verify цели: живой файл уже заменён. Не маскируем — громкий лог,
  // наблюдаемость важнее зомби-бута (migrate упадёт громко).
  const liveVerify = verifyStagedBackup(liveDbPath, appTables);
  consumeRestoreMarker(backupDir);
  try { fs.unlinkSync(stagedPath); } catch { /* ignore */ } // файл уже переехал как live
  if (!liveVerify.ok) {
    log.error({ reason: liveVerify.reason }, 'Restore target failed integrity after replace — pre-restore copy is in place, fix manually per DEPLOY.md');
    return { applied: true, reason: liveVerify.reason };
  }
  log.info({ staged: marker.filename }, 'Restore applied — booting restored database');
  return { applied: true, reason: null };
}

async function defaultCopyLive(liveDbPath, targetPath) {
  await fs.promises.copyFile(liveDbPath, targetPath);
}

/**
 * Retention-проход каталога restore/: staged без маркера и всё старше
 * 7 дней — мусор. Маркер со свежим staged трогается только по возрасту
 * его самого файла. Возвращает число удалённых файлов.
 */
function sweepRestoreDir(backupDir, retentionDays = RESTORE_RETENTION_DAYS) {
  const restoreDir = getRestoreDir(backupDir);
  if (!fs.existsSync(restoreDir)) return 0;
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  let deleted = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(restoreDir);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const isStaged = entry.startsWith(STAGED_PREFIX) && entry.endsWith('.db');
    const isMarker = entry === MARKER_FILE;
    const isTmp = entry.startsWith('tmp-');
    if (!isStaged && !isMarker && !isTmp) continue;
    const filePath = path.join(restoreDir, entry);
    try {
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs > cutoff) continue;
      fs.unlinkSync(filePath);
      deleted += 1;
    } catch (err) {
      logger.warn(`Ошибка удаления ${entry} при retention restore: ${err.message}`);
    }
  }
  if (deleted > 0) logger.info(`Удалено устаревших restore-файлов: ${deleted}`);
  return deleted;
}

module.exports = {
  RESTORE_DIR,
  MARKER_FILE,
  STAGED_PREFIX,
  PRE_RESTORE_PREFIX,
  RESTORE_RETENTION_DAYS,
  RUNTIME_APP_TABLES,
  CP_APP_TABLES,
  getRestoreDir,
  markerPath,
  stamp,
  inspectStaged,
  verifyStagedBackup,
  stageUploadedBackup,
  readRestoreMarker,
  consumeRestoreMarker,
  applyPendingRestore,
  sweepRestoreDir,
  invalidRestoreInput,
};
