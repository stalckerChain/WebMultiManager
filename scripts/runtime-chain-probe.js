'use strict';
/* Sanitized in-container browser-chain probe (test/smoke use only).
 *
 * Why this exists: CloakBrowser rewrites its process titles, so /proc cmdline
 * argv matching is unreliable (a running chain reports chrome=0). This probe
 * never reads cmdline/argv at all. It uses kernel-attested sources only:
 * /proc/PID/comm, /proc/PID/exe, /proc/PID/status (Seccomp/NoNewPrivs),
 * fd socket inodes and /proc/net/tcp{,6} listen state, plus a loopback CDP
 * fetch. Output is booleans/counts; no argv, address, port, token, cookie or
 * credential is ever printed.
 *
 * Usage: docker exec -i <ctr> node - < scripts/runtime-chain-probe.js \
 *          <running|stopped> [portMin] [portMax]
 * Exit 0 when the asserted mode holds, 1 otherwise, 2 on probe misuse.
 */
const fs = require('fs');

const LOOPBACK_V4 = '0100007F';
const LOOPBACK_V6 = '00000000000000000000000001000000';
const LISTEN = '0A';

function pids() {
  const out = [];
  const self = String(process.pid);
  for (const name of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(name) || name === self) continue;
    out.push(name);
  }
  return out;
}

function commOf(pid) {
  try { return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch { return ''; }
}

function exeBaseOf(pid) {
  try { return fs.readlinkSync(`/proc/${pid}/exe`).split('/').pop(); } catch { return ''; }
}

function statusField(pid, field) {
  try {
    const st = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = st.match(new RegExp(`^${field}:\\s+(\\S+)`, 'm'));
    return m ? m[1] : '';
  } catch { return ''; }
}

function socketInodes(pid) {
  const inodes = [];
  let dir;
  try { dir = fs.readdirSync(`/proc/${pid}/fd`); } catch { return inodes; }
  for (const fd of dir) {
    try {
      const t = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      const m = /^socket:\[(\d+)\]$/.exec(t);
      if (m) inodes.push(m[1]);
    } catch { /* fd vanished, ignore */ }
  }
  return inodes;
}

function listenSockets() {
  // inode -> { local, port }
  const out = new Map();
  for (const f of ['tcp', 'tcp6']) {
    let text = '';
    try { text = fs.readFileSync(`/proc/net/${f}`, 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 10 || parts[3] !== LISTEN) continue;
      const [localHex, portHex] = parts[1].split(':');
      out.set(parts[9], { local: localHex.toUpperCase(), port: parseInt(portHex, 16) });
    }
  }
  return out;
}

function loopbackListenOk(pidsOf, listenByInode) {
  // Every LISTEN socket owned by these pids must be loopback-bound, and at
  // least one such socket must exist (proves the component listens locally).
  let found = false;
  for (const pid of pidsOf) {
    for (const inode of socketInodes(pid)) {
      const s = listenByInode.get(inode);
      if (!s) continue;
      found = true;
      if (s.local !== LOOPBACK_V4 && s.local !== LOOPBACK_V6) return { ok: false, found: true };
    }
  }
  return { ok: found, found };
}

async function cdpReady(listenByInode, portMin, portMax) {
  const tried = new Set();
  for (const [, s] of listenByInode) {
    if ((s.local !== LOOPBACK_V4 && s.local !== LOOPBACK_V6) || s.port < portMin || s.port > portMax) continue;
    if (tried.has(s.port)) continue;
    tried.add(s.port);
    try {
      const res = await fetch(`http://127.0.0.1:${s.port}/json/version`);
      if (res.ok) {
        const body = await res.json();
        if (body && typeof body.Browser === 'string') return true;
      }
    } catch { /* not CDP, keep scanning */ }
  }
  return false;
}

async function main() {
  const mode = process.argv[2];
  const portMin = Number(process.argv[3] || 13000);
  const portMax = Number(process.argv[4] || 13999);
  if ((mode !== 'running' && mode !== 'stopped') || !(portMin > 0) || !(portMax >= portMin)) {
    console.log(JSON.stringify({ error: 'usage: probe <running|stopped> [portMin] [portMax]' }));
    process.exit(2);
  }
  const all = pids();
  const byComm = (n) => all.filter((p) => commOf(p) === n);
  const byExe = (n) => all.filter((p) => exeBaseOf(p) === n);
  const xvfb = byComm('Xvfb');
  const chrome = byExe('chrome');
  const x11vnc = byComm('x11vnc');
  let websockify = byComm('websockify');
  if (websockify.length === 0) {
    // Fallback if a build leaves the interpreter comm: python with a
    // loopback listener inside the runtime port range.
    const listenByInode = listenSockets();
    websockify = all.filter((p) => exeBaseOf(p).startsWith('python')
      && socketInodes(p).some((i) => {
        const s = listenByInode.get(i);
        return s && (s.local === LOOPBACK_V4 || s.local === LOOPBACK_V6) && s.port >= portMin && s.port <= portMax;
      }));
  }
  const crashpad = all.filter((p) => commOf(p).startsWith('chrome_crashpad'));
  const out = {
    xvfb: xvfb.length,
    chrome: chrome.length,
    x11vnc: x11vnc.length,
    websockify: websockify.length,
    crashpad: crashpad.length,
  };
  if (mode === 'stopped') {
    console.log(JSON.stringify(out));
    // Crashpad handlers may outlive the browser (no chain resources held);
    // they are reported but never fail the stopped assertion.
    const clean = out.xvfb === 0 && out.chrome === 0 && out.x11vnc === 0 && out.websockify === 0;
    process.exit(clean ? 0 : 1);
  }
  const listenByInode = listenSockets();
  const vnc = loopbackListenOk(x11vnc, listenByInode);
  const ws = loopbackListenOk(websockify, listenByInode);
  out.vnc_loopback = x11vnc.length === 1 && vnc.ok;
  out.ws_loopback = websockify.length === 1 && ws.ok;
  out.sandbox_intact = chrome.length >= 1
    && chrome.every((p) => statusField(p, 'Seccomp') === '2' && statusField(p, 'NoNewPrivs') === '1');
  out.cdp_ready = await cdpReady(listenByInode, portMin, portMax);
  console.log(JSON.stringify(out));
  const ok = out.xvfb === 1 && out.chrome >= 1 && out.x11vnc === 1 && out.websockify === 1
    && out.vnc_loopback && out.ws_loopback && out.sandbox_intact && out.cdp_ready;
  process.exit(ok ? 0 : 1);
}

main().catch(() => process.exit(2));
