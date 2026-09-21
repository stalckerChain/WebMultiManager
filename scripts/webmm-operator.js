'use strict';

/**
 * Repository-owned operator CLI (WMM-20260921-01 §4.1 item 7).
 *
 * Narrow operator path protected by the same deployment boundary: it operates
 * directly on the control-plane DB file on the host (operator shell access),
 * never through a browser client. Supports bootstrap + create/disable users.
 *
 * Usage:
 *   node scripts/webmm-operator.js bootstrap
 *   node scripts/webmm-operator.js create --login <login> --password <pw> [--role user|admin]
 *   node scripts/webmm-operator.js disable --login <login>
 *   node scripts/webmm-operator.js remove-runtime --login <login>
 *   node scripts/webmm-operator.js list
 *
 * `remove-runtime` is the production trusted cleanup path: it confirms the
 * registry record first and only then asks the provisioner (over its private
 * Unix socket, WEBMM_PROVISIONER_SOCKET/_TOKEN) to delete that user's exact
 * labelled resources. Label ownership is re-verified by the provisioner.
 *
 * Passwords are passed via env (WEBMM_OP_PASSWORD) or prompt-safe argv in
 * smoke only; they are never logged. No Docker parameters here.
 */

const { initControlPlaneDb, closeControlPlaneDb } = require('../src/control-plane/db');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq >= 0) out[a.slice(2, eq)] = a.slice(eq + 1);
      else out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : '1';
    } else {
      out._.push(a);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  const database = initControlPlaneDb();
  const users = require('../src/control-plane/users');
  try {
    if (command === 'bootstrap') {
      const result = users.ensureBootstrapAdmin(database, process.env);
      if (result.created) {
        process.stdout.write(`bootstrap: admin created login=${result.user.login}\n`);
      } else {
        process.stdout.write('bootstrap: users already exist, nothing changed\n');
      }
    } else if (command === 'create') {
      const login = args.login;
      const password = args.password || process.env.WEBMM_OP_PASSWORD;
      const role = args.role || 'user';
      if (!login || !password) {
        process.stderr.write('create requires --login and --password (or WEBMM_OP_PASSWORD)\n');
        process.exitCode = 2;
        return;
      }
      const created = users.createUser(database, { login, password, role });
      process.stdout.write(`created: login=${created.login} role=${created.role}\n`);
    } else if (command === 'disable') {
      const login = args.login;
      if (!login) {
        process.stderr.write('disable requires --login\n');
        process.exitCode = 2;
        return;
      }
      const disabled = users.disableUser(database, { login });
      process.stdout.write(`disabled: login=${disabled.login}\n`);
    } else if (command === 'remove-runtime') {
      const login = args.login;
      if (!login) {
        process.stderr.write('remove-runtime requires --login\n');
        process.exitCode = 2;
        return;
      }
      const { removeUserRuntime } = require('../src/control-plane/runtime-remove');
      const removed = await removeUserRuntime({ database, login });
      process.stdout.write(`runtime removed: login=${login} state=${removed.state}\n`);
    } else if (command === 'list') {
      const rows = database.prepare('SELECT user_id, login_display, role, created_at, disabled_at FROM cp_users ORDER BY created_at').all();
      for (const r of rows) {
        process.stdout.write(`${r.login_display} role=${r.role} disabled=${r.disabled_at ? 'yes' : 'no'}\n`);
      }
    } else {
      process.stderr.write('Usage: webmm-operator.js bootstrap|create|disable|remove-runtime|list\n');
      process.exitCode = 2;
    }
  } catch (err) {
    process.stderr.write(`operator failed: ${err.code || 'ERROR'}\n`);
    process.exitCode = 1;
  } finally {
    closeControlPlaneDb();
  }
}

if (require.main === module) {
  main();
}

module.exports = { main };
