#!/usr/bin/env bash
# WMM-20261010-04 slice 2: live setup-reservation + delete-profile evidence
# inside the running runtime container (uses its own API_TOKEN from env —
# never printed).
set -euo pipefail

C=$(docker ps --format '{{.Names}}' | grep '^webmm-runtime-' | head -1)
echo "container: $C"

docker exec "$C" node -e '
const http = require("http");
const { v4: uuidv4 } = require("uuid");

function api(method, path, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: "127.0.0.1", port: 3000, path, method,
      headers: {
        Authorization: "Bearer " + token,
        ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      let buf = "";
      res.on("data", (c) => { buf += c; });
      res.on("end", () => {
        let parsed = null;
        try { parsed = buf ? JSON.parse(buf) : null; } catch { parsed = buf; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

async function main() {
  // docker exec does not inherit container env and the entrypoint narrows
  // /proc/1/environ — read the Bearer from system_config (the same store
  // auth.js resolves it from). Never printed to the log.
  const { initDatabase, getDatabase } = require("/app/src/db");
  initDatabase();
  const tokenRow = getDatabase().prepare("SELECT value FROM system_config WHERE key = ?").get("api_token");
  const token = tokenRow && tokenRow.value ? tokenRow.value : null;
  if (!token) { console.log("FAIL: no api_token in system_config"); process.exit(1); }
  console.log("TOKEN_PRESENT=true");

  // health (no auth)
  const health = await api("GET", "/health");
  console.log("HEALTH=" + health.status);

  // create an isolated test profile (stopped) for the reservation flow
  const db = getDatabase();
  const pid = uuidv4();
  db.prepare(`INSERT INTO profiles (id, number, name, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory, extensions, tags, notes, status)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(pid, 99001, "slice2-smoke-probe", "seed", "linux", "ua", "1280x800", 2, 4, "[]", "[]", "", "stopped");
  console.log("PROFILE_CREATED=" + pid.slice(0, 8));

  // setup-reservation acquire
  const acq = await api("POST", `/api/internal/profiles/${pid}/setup-reservation`, { operation_id: uuidv4() }, token);
  console.log("RESERVATION_ACQUIRE=" + acq.status + (acq.body && acq.body.token ? " (token set)" : ""));
  const resToken = acq.body && acq.body.token;

  // release
  if (resToken) {
    const rel = await api("DELETE", `/api/internal/profiles/${pid}/setup-reservation/${resToken}`, null, token);
    console.log("RESERVATION_RELEASE=" + rel.status);
  }

  // re-acquire after release proves the slot freed (queue drained)
  const acq2 = await api("POST", `/api/internal/profiles/${pid}/setup-reservation`, { operation_id: uuidv4() }, token);
  console.log("RESERVATION_REACQUIRE=" + acq2.status);
  const resToken2 = acq2.body && acq2.body.token;

  // delete profile while holding a reservation (best-effort queue cleanup)
  const del = await api("DELETE", `/api/profiles/${pid}`, null, token);
  console.log("DELETE_WITH_HELD_RESERVATION=" + del.status);

  const gone = db.prepare("SELECT id FROM profiles WHERE id = ?").get(pid);
  console.log("PROFILE_DELETED=" + (!gone));

  // legacy prefixes answer 404 now (slice 2)
  for (const p of ["/api/runs", "/api/projects", "/api/schedules", "/api/matrix", "/api/account-setup", "/api/internal/runs"]) {
    const r = await api("GET", p, null, token);
    console.log(`LEGACY_${p.replace(/\//g, "_").replace(/^_/, "")}=${r.status}`);
  }
  // settings automation reduced (limits only)
  const s = await api("GET", "/api/settings/automation", null, token);
  console.log("SETTINGS_AUTOMATION=" + s.status + " stAuto0Path=" + (s.body && "stAuto0Path" in s.body));

  // legacy tables absent in the live runtime DB
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = ?").all("table").map((r) => r.name);
  const legacy = ["projects", "runs", "run_tasks", "schedules", "scheduled_runs"];
  console.log("LEGACY_TABLES_IN_LIVE_DB=" + JSON.stringify(legacy.filter((t) => tables.includes(t))));

  db.close();
  console.log("SMOKY DONE");
}

main().catch((e) => { console.error("SMOKE ERROR: " + e.message); process.exit(1); });
' 2>&1 | grep -vE '^\{"level"' | grep -v '^\s'
