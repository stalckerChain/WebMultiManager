const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { v4: uuidv4 } = require('uuid');
const { getDatabase, createSystemConfigQueries } = require('../db');
const { validate, accountSetupSchema } = require('./validate');
const { badRequest, notFound, conflict } = require('./errors');
const { logger } = require('../logger');

const operations = new Map();
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function runtimePaths() {
  const cfg = createSystemConfigQueries(getDatabase());
  const stAuto0Path = cfg.get('stAuto0_path') || path.join(os.homedir(), 'AI', 'stAuto0');
  const pythonPath = cfg.get('python_path') || path.join(stAuto0Path, 'venv', 'Scripts', 'python.exe');
  const scriptPath = path.join(stAuto0Path, 'scripts', 'setup_accounts.py');
  if (!fs.existsSync(scriptPath) || !fs.existsSync(pythonPath)) throw badRequest('Не найдены настройщик аккаунтов или Python');
  const apiToken = cfg.get('api_token');
  if (!apiToken) throw badRequest('Токен Core не инициализирован');
  return { stAuto0Path, pythonPath, scriptPath, apiToken, port: String(process.env.PORT || 3000) };
}

function publicOperation(operation) {
  const { child, password, ...safe } = operation;
  return safe;
}

function journalPath(stAuto0Path, id, suffix = '.json') {
  if (!OPERATION_ID.test(id)) throw badRequest('Некорректный идентификатор операции');
  return path.join(stAuto0Path, 'config', 'account_setup', `${id}${suffix}`);
}

function loadOperation(id) {
  return operations.get(id);
}

function assertEnabledExtension(extensionId) {
  const extensionPath = path.join(require('./extensions').getExtensionsDir(), extensionId);
  if (!fs.existsSync(extensionPath) || !fs.existsSync(path.join(extensionPath, '.enabled'))) {
    throw badRequest('Выбранное расширение Zerion не включено или не найдено');
  }
}

function spawnOperation(operation, payload, paths) {
  const { stAuto0Path, pythonPath, scriptPath, apiToken, port } = paths;
  const child = spawn(pythonPath, [scriptPath, '--mode', operation.mode], {
    cwd: stAuto0Path,
    // The token is inherited by Python only for its localhost API calls. It is
    // deliberately not put in stdin payload, operation state or MM logs.
    env: { ...process.env, MM_TOKEN: apiToken, MM_PORT: port },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  operation.child = child;
  operation.status = 'running';
  operation.stage = 'queued';
  operations.set(operation.id, operation);
  child.stdin.end(JSON.stringify(payload));
  let pending = '';
  child.stdout.on('data', chunk => {
    pending += chunk.toString();
    const lines = pending.split(/\r?\n/); pending = lines.pop();
    for (const line of lines) {
      try {
        const event = JSON.parse(line);
        if (event && typeof event === 'object' && event.id === operation.id) {
          Object.assign(operation, event);
          const details = { operationId: operation.id, stage: event.stage };
          if (typeof event.account_name === 'string') details.accountName = event.account_name;
          if (typeof event.error === 'string') details.error = event.error;
          logger.info(details, 'Account setup progress');
        }
        // Accept bounded initialization errors without an operation id.
        if (event?.stage === 'failed' && typeof event.error === 'string' && event.error.length <= 300) {
          operation.status = 'failed'; operation.stage = 'failed'; operation.error = event.error;
        }
      } catch { /* Ignore non-protocol output. */ }
    }
  });
  child.stderr.on('data', () => {});
  child.on('error', err => { operation.status = 'failed'; operation.stage = 'failed'; operation.error = err.code || 'spawn_failed'; });
  child.on('exit', code => {
    if (operation.status === 'running') operation.status = code === 0 ? 'completed' : 'failed';
    operation.completed_at = new Date().toISOString();
    delete operation.child;
    // A crashed Python process cannot send DELETE for a held setup slot.
    // Release every slot owned by this operation and close only its browser.
    require('./internal').releaseSetupReservationsForOwner(operation.id, true)
      .catch(err => logger.error({ operationId: operation.id, error: err.message }, 'Failed to release setup reservations after process exit'));
    logger.info({ operationId: operation.id, status: operation.status, code }, 'Account setup process exited');
  });
}

const router = express.Router();

router.get('/', (_req, res) => res.json([...operations.values()].map(publicOperation)));
router.get('/:id', (req, res) => {
  const operation = loadOperation(req.params.id);
  if (!operation) throw notFound('Операция настройки аккаунтов');
  res.json(publicOperation(operation));
});

router.post('/', validate(accountSetupSchema), (req, res) => {
  const id = req.body.id || uuidv4();
  const previous = operations.get(id);
  if (previous) return res.status(202).json(publicOperation(previous));
  const paths = runtimePaths();
  const operation = { id, mode: req.body.mode, status: 'running', stage: 'queued', accounts: [], skipped_emails: [], created_at: new Date().toISOString() };
  if (req.body.mode === 'create') assertEnabledExtension(req.body.extension_id);
  spawnOperation(operation, { ...req.body, id }, paths);
  res.status(202).json(publicOperation(operation));
});

router.post('/:id/stop', (req, res) => {
  const operation = loadOperation(req.params.id);
  if (!operation) throw notFound('Операция настройки аккаунтов');
  if (operation.status !== 'running') throw conflict('Операция уже завершена');
  operation.stop_requested = true;
  operation.stage = 'stop_requested';
  const { stAuto0Path } = runtimePaths();
  fs.mkdirSync(path.dirname(journalPath(stAuto0Path, req.params.id, '.stop')), { recursive: true });
  fs.writeFileSync(journalPath(stAuto0Path, req.params.id, '.stop'), 'stop\n', { encoding: 'utf8', mode: 0o600 });
  res.json(publicOperation(operation));
});

module.exports = router;
module.exports.publicOperation = publicOperation;
