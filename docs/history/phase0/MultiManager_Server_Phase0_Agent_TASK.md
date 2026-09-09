# TASK: Phase 0 Spike — CloakBrowser on Linux/Xvfb with noVNC, CDP and persistent profile

## 0. Purpose

This task is a **technical spike / proof of concept** for the future MultiManager Server project.

The goal is **not** to build the server application, web UI, scheduler, billing, multi-user system, or production architecture.

The goal is to answer one practical question:

> Can CloakBrowser run reliably on Linux inside an isolated runtime using Xvfb, be controlled interactively through noVNC, expose CDP for Playwright/stAuto0 at the same time, keep browser profile state across restarts, and remain usable enough to justify building the server product around this model?

Do not expand the task beyond this scope.

---

# 1. Final expected result

At the end of the task, the following chain must work:

```text
persistent host directory
        |
        v
Docker / Linux runtime
        |
        v
Xvfb
        |
        v
CloakBrowser (headful, not Chromium headless)
        |
        +---- CDP -> Playwright test
        |
        v
x11vnc
        |
        v
noVNC
        |
        v
remote browser on another machine
```

A person must be able to:

1. start the environment with one documented command;
2. open a noVNC URL from another machine;
3. see and interact with CloakBrowser;
4. open ordinary websites;
5. use keyboard, mouse, scrolling and tabs;
6. access an installed browser extension;
7. simultaneously connect to the same browser via CDP;
8. restart the browser/container;
9. confirm that the same browser profile still contains its previous state.

---

# 2. Constraints

## 2.1 Platform

Target platform:

```text
Linux x86_64
```

Prefer a current Ubuntu/Debian-compatible environment unless CloakBrowser explicitly requires another supported distribution.

The host OS may be Omarchy or another Linux distribution. Docker/container implementation should minimize dependence on the exact host distribution.

## 2.2 Runtime

Use Docker or Docker Compose unless a hard blocker makes it impossible.

Do not use Kubernetes.

Do not introduce a multi-container orchestration platform unless required for the minimal experiment.

## 2.3 Browser mode

CloakBrowser must run:

```text
headless = false
```

The point is to run a real headful browser on a virtual display.

Do not replace the task with Chromium `--headless`, Playwright headless mode, or screenshots.

## 2.4 Streaming

Use the simplest viable stack first:

```text
Xvfb -> x11vnc -> noVNC
```

Do not implement WebRTC in this task.

## 2.5 Persistence

Browser user data must live outside the ephemeral container filesystem.

A destroyed and recreated container must be able to reopen the same browser profile.

## 2.6 Security for the spike

This is a development spike, not production.

Still:

- do not expose CDP publicly to the internet;
- bind CDP to localhost/private interface where practical;
- do not hardcode real secrets into the repository;
- do not commit wallet seeds/private keys/passwords;
- do not use production wallets for extension testing;
- if authentication is added to noVNC/VNC, document it;
- if authentication is omitted for local testing, explicitly document that this is spike-only.

---

# 3. Repository / working directory

Create a dedicated working directory/repository for the spike, for example:

```text
mm-server-spike/
```

Expected rough structure:

```text
mm-server-spike/
├── Dockerfile
├── docker-compose.yml
├── .env.example
├── .gitignore
├── README.md
├── SPIKE_RESULT.md
├── scripts/
│   ├── entrypoint.sh
│   ├── start-xvfb.sh
│   ├── start-vnc.sh
│   ├── start-browser.sh
│   ├── healthcheck.sh
│   └── cleanup.sh
├── tests/
│   ├── cdp_smoke.py
│   └── persistence_check.md
└── data/
    └── .gitkeep
```

This structure is a recommendation, not a hard requirement.

The final result must however be easy to understand and reproducible.

---

# 4. Step 1 — verify prerequisites

Before implementing anything, inspect the machine and record:

```text
Linux distribution
kernel version
CPU architecture
Docker version
Docker Compose version
available RAM
available disk
```

Confirm:

```bash
docker run --rm hello-world
```

works.

If Docker is not installed, install and configure it.

If the current user needs permission for Docker, configure this appropriately.

Record all system changes in `SPIKE_RESULT.md`.

---

# 5. Step 2 — install / obtain CloakBrowser

Determine the correct supported installation method for CloakBrowser.

Prefer the official supported installation path, for example if applicable:

```bash
npx cloakbrowser install
```

or the current equivalent.

Do not guess paths or binaries if the official installer exposes a supported way.

After installation:

1. locate the actual executable;
2. record its path;
3. record the installed version/build;
4. verify that it can start on Linux;
5. note required shared libraries.

If required Linux dependencies are missing, install them in the Docker image.

Document all required packages.

---

# 6. Step 3 — build minimal Xvfb environment

Create a minimal virtual display environment.

Initial recommended display:

```text
DISPLAY=:99
resolution: 1920x1080
color depth: 24
```

Example conceptual command:

```bash
Xvfb :99 -screen 0 1920x1080x24
```

Do not treat the example as mandatory if the environment requires a different invocation.

Acceptance check:

```bash
xdpyinfo -display :99
```

must succeed.

Capture the actual command used.

---

# 7. Step 4 — launch CloakBrowser on Xvfb

Launch CloakBrowser with:

```text
DISPLAY=:99
headless=false
persistent user-data-dir
remote debugging/CDP enabled
```

Use a dedicated mounted directory, for example:

```text
/data/profiles/test-profile
```

The exact CloakBrowser arguments must come from its supported launch mechanism.

Important:

- do not accidentally launch ordinary system Chromium instead of CloakBrowser;
- verify the actual process command line;
- verify the actual binary path;
- record the process PID;
- record the user-data-dir;
- preserve all required fingerprint/engine startup arguments if CloakBrowser needs them.

Initial test page can be:

```text
about:blank
```

then a normal public webpage.

---

# 8. Step 5 — expose CDP

The running browser must expose a CDP endpoint.

Verify at minimum:

```text
/json/version
/json/list
```

or the supported equivalent.

Record:

```text
CDP host
CDP port
webSocketDebuggerUrl
```

Do not expose the CDP port to the public internet.

If Docker is used, map it only as needed for testing.

Example acceptable development setup:

```text
127.0.0.1:<host_port> -> container:<cdp_port>
```

---

# 9. Step 6 — configure x11vnc

Start `x11vnc` against the same Xvfb display.

Conceptually:

```text
x11vnc -> DISPLAY=:99
```

Verify:

- it connects to the correct display;
- it remains running while CloakBrowser runs;
- mouse and keyboard input reaches the browser;
- screen updates are visible.

Do not use a separate desktop session unrelated to the browser display.

---

# 10. Step 7 — configure noVNC

Expose the VNC session through noVNC/websockify.

Expected result:

```text
http://<server>:<novnc_port>/
```

or equivalent.

From **another machine**, open the noVNC URL in Chrome/Firefox.

Do not mark this step PASS if only tested from inside the same container.

Record:

```text
URL
port
browser used for client test
client OS
```

If networking/firewall rules must be changed, document exactly what was changed.

---

# 11. Step 8 — manual interaction test

Using only the noVNC client from another machine, verify all of the following.

Create a result table in `SPIKE_RESULT.md`.

## Mandatory checks

### Mouse

- move pointer;
- left click;
- right click;
- double click if supported normally;
- drag;
- interact with browser toolbar.

### Keyboard

- type text into a webpage;
- Backspace;
- Enter;
- Tab;
- Ctrl+L;
- Ctrl+T;
- Ctrl+W;
- Ctrl+R.

If clipboard shortcuts behave differently, note it.

### Scrolling

- mouse wheel;
- page scroll;
- scroll an inner scrollable element if easy to test.

### Tabs

- create tab;
- switch tab;
- close tab.

### Navigation

- open a normal HTTPS website;
- follow a link;
- reload.

### Browser chrome

Confirm the actual headful browser UI is visible and usable.

---

# 12. Step 9 — browser extension test

Install or use a simple Chromium extension.

Preferred test:

- a browser wallet extension already intended for the future system, if safe and available;
- otherwise a harmless extension that exposes popup/options UI.

The test must confirm:

1. extension is installed in the persistent profile;
2. extension icon/UI is reachable;
3. popup or extension page opens;
4. controls can be clicked through noVNC;
5. extension remains installed after restart.

If testing a wallet:

- use a throwaway/test wallet only;
- do not use production seed phrases;
- do not record secrets in logs or screenshots;
- do not commit wallet state.

If wallet setup requires secrets, create disposable test credentials solely for this spike.

---

# 13. Step 10 — Playwright/CDP smoke test

Create:

```text
tests/cdp_smoke.py
```

Use Python + Playwright.

The script must connect to the **already running CloakBrowser** using CDP.

It must not launch a second browser.

Minimum actions:

1. connect via CDP;
2. enumerate contexts/pages;
3. print current page URLs/titles;
4. open or reuse a page;
5. navigate to a harmless test webpage;
6. read the title;
7. perform one simple DOM interaction;
8. leave the browser running after disconnect if possible.

The test should demonstrate that:

```text
human via noVNC
```

and

```text
automation via CDP
```

can access the same browser runtime.

Document exact command to run:

```bash
python tests/cdp_smoke.py
```

or equivalent.

---

# 14. Step 11 — simultaneous manual + CDP test

This test is important.

While the browser is open through noVNC:

1. connect with Playwright via CDP;
2. navigate/open a page through automation;
3. verify that the change appears in noVNC;
4. manually interact with the browser afterward;
5. verify the browser remains usable.

Do not test destructive simultaneous input races.

The purpose is only to prove both access paths work against the same instance.

Mark:

```text
PASS / FAIL / PARTIAL
```

and describe any UI lag or focus problems.

---

# 15. Step 12 — persistence test

Use a clearly observable state.

Examples:

```text
browser cookie
localStorage value
open session
installed extension
extension state
browser preference
```

Perform:

### Test A — browser restart

1. create state;
2. stop CloakBrowser cleanly;
3. leave Xvfb/container running;
4. launch CloakBrowser again with the same user-data-dir;
5. verify state remains.

### Test B — container restart

1. create state;
2. stop container;
3. start same container configuration again;
4. verify state remains.

### Test C — container recreate

1. stop and delete the container;
2. create a new container using the same mounted host volume;
3. launch profile;
4. verify state remains.

Test C is mandatory.

The core requirement:

```text
container is disposable
profile data is not
```

Record exactly where persistent data lives on the host.

---

# 16. Step 13 — crash/orphan sanity check

Perform at least one abnormal termination test.

For example:

```bash
docker kill ...
```

or kill the browser process.

Then verify:

- stale Xvfb/x11vnc/browser processes are not left indefinitely;
- the environment can be started again;
- persistent profile is not corrupted;
- ports are reusable.

If cleanup is currently manual, document it.

A perfect supervisor is not required for the spike, but failure mode must be understood.

---

# 17. Step 14 — proxy test

If a test proxy is available, launch the profile through it and verify externally visible IP.

If no safe proxy credentials are available, do not invent or purchase a proxy solely for the task.

In that case mark:

```text
NOT TESTED — no proxy credentials supplied
```

and verify only that the launch configuration supports passing the intended proxy option.

Never put real proxy credentials into Git.

Use `.env` or an ignored local config.

---

# 18. Step 15 — clipboard test

Verify:

```text
host/client -> browser
browser -> client
```

if supported by the chosen noVNC setup.

Record actual behavior.

Clipboard support is useful but not a hard blocker for the entire spike.

Classify result as:

```text
PASS
PARTIAL
FAIL
```

---

# 19. Step 16 — basic resource measurements

Measure at least these states.

## A. Runtime idle

Environment up, browser open on `about:blank`.

Record:

```text
browser RSS
total container RAM
CPU %
Xvfb RAM
x11vnc/noVNC RAM
```

## B. Normal browsing

Open a normal modern website.

Record approximate:

```text
RAM
CPU
```

## C. Active interaction

Scroll/type/navigate through noVNC.

Record approximate CPU.

## D. CDP automation

Run `cdp_smoke.py`.

Record approximate CPU/RAM impact.

Use standard tools such as:

```bash
docker stats
ps
top
htop
pidstat
```

Exact scientific benchmarking is not required.

The purpose is capacity estimation.

---

# 20. Step 17 — noVNC quality measurements

Record:

```text
configured resolution
VNC/noVNC settings
approximate perceived input latency
screen update quality
visible compression artifacts
CPU cost while interacting
```

If possible, record network traffic over a short manual browsing session.

Approximate numbers are acceptable.

Do not claim exact latency unless actually measured.

Use categories such as:

```text
excellent
usable
annoying
unusable
```

with a short explanation.

---

# 21. Step 18 — reproducible startup

The completed spike must be startable from a clean state with a simple documented workflow.

Preferred:

```bash
docker compose up -d --build
```

Then:

```text
open noVNC URL
run CDP smoke test
```

Stopping:

```bash
docker compose down
```

Deleting the container must not delete persistent profile data unless the user explicitly removes the mounted data directory/volume.

Avoid manual commands that must be retyped in a special order unless they are encapsulated into scripts.

---

# 22. Required generated files

The agent must generate and leave behind at least the following files.

## 22.1 `Dockerfile`

Must contain all dependencies necessary to run:

- Xvfb;
- x11vnc;
- noVNC/websockify;
- CloakBrowser dependencies;
- any launcher scripts.

## 22.2 `docker-compose.yml`

Must define:

- build;
- persistent profile/data mount;
- required ports;
- environment variables;
- startup command;
- optional healthcheck if practical.

Do not put secrets directly in this file.

## 22.3 `.env.example`

Only example/non-secret values.

Example categories:

```text
DISPLAY
SCREEN_WIDTH
SCREEN_HEIGHT
SCREEN_DEPTH
NOVNC_PORT
CDP_PORT
PROFILE_PATH
```

Real credentials must remain in ignored `.env`.

## 22.4 `.gitignore`

Must exclude:

```text
.env
real profile data
logs
wallet/private test data
temporary files
Python cache
node_modules if present
```

## 22.5 startup scripts

At minimum enough scripts to make process startup obvious/reproducible.

Recommended:

```text
scripts/entrypoint.sh
scripts/start-xvfb.sh
scripts/start-vnc.sh
scripts/start-browser.sh
scripts/cleanup.sh
```

Combining them is acceptable if simpler.

## 22.6 `tests/cdp_smoke.py`

Must perform the CDP test described above.

## 22.7 `README.md`

Must explain:

- purpose of the spike;
- prerequisites;
- installation;
- build;
- start;
- stop;
- noVNC URL;
- CDP test;
- location of persistent data;
- how to reset test data;
- troubleshooting;
- known limitations.

A new developer should be able to reproduce the setup using this README.

## 22.8 `SPIKE_RESULT.md`

This is the primary deliverable.

See required format below.

---

# 23. Required `SPIKE_RESULT.md` structure

Use this exact high-level structure.

```markdown
# MultiManager Server Phase 0 Spike Result

## 1. Executive Summary

Overall result:

PASS / PARTIAL / FAIL

Recommendation:

GO / GO WITH CONDITIONS / NO-GO

Short explanation.

## 2. Test Environment

- OS:
- Kernel:
- CPU:
- RAM:
- Docker:
- Docker Compose:
- CloakBrowser:
- Client machine/browser:

## 3. Final Architecture Used

Diagram + actual ports/processes.

## 4. Startup Procedure

Exact commands.

## 5. Acceptance Results

| # | Check | Result | Notes |
|---|---|---|---|
| 1 | CloakBrowser starts on Xvfb | PASS | ... |
| 2 | noVNC remote access | PASS | ... |
| ... | ... | ... | ... |

## 6. Manual Interaction

Mouse:
Keyboard:
Scroll:
Tabs:
Navigation:
Browser chrome:

## 7. Extension Test

What extension:
Result:
Persistence result:
Problems:

## 8. CDP / Playwright Test

Endpoint:
Command:
Result:
Observed behavior:

## 9. Simultaneous noVNC + CDP

Result:
Problems:

## 10. Persistence Tests

Browser restart:
Container restart:
Container recreate:

Persistent host path:

## 11. Crash Recovery

Test performed:
Result:
Orphan processes:
Recovery steps:

## 12. Proxy Test

PASS / FAIL / NOT TESTED

## 13. Clipboard

PASS / PARTIAL / FAIL

## 14. Resource Measurements

Table with idle / browsing / interaction / CDP.

## 15. noVNC UX Assessment

Latency:
Image quality:
CPU cost:
Overall usability:

## 16. Problems / Blockers Found

Detailed list.

## 17. Workarounds Used

Detailed list.

## 18. Security Notes

Ports, authentication, secrets, unsafe spike-only settings.

## 19. Reproducibility

Was clean rebuild tested:
Command:
Result:

## 20. Recommendation for MultiManager Server

GO / GO WITH CONDITIONS / NO-GO

Explain what should be done next.
```

---

# 24. Acceptance criteria

The spike is considered successful only if the following critical criteria pass.

## Critical — must pass

### C1

CloakBrowser runs on Linux/Xvfb in headful mode.

### C2

CloakBrowser is visible and usable remotely through noVNC.

### C3

Basic mouse and keyboard interaction works.

### C4

Browser tabs/navigation work.

### C5

At least one extension can be opened and interacted with.

### C6

CDP endpoint is accessible.

### C7

Python Playwright can attach to the already running browser.

### C8

noVNC and CDP can operate against the same browser instance.

### C9

User-data-dir persists across complete container recreation.

### C10

The complete setup can be reproduced from generated files and documentation.

---

# 25. Non-critical but important criteria

These may be PARTIAL without automatically causing NO-GO:

```text
clipboard
proxy test when credentials are unavailable
perfect crash cleanup
performance optimization
noVNC authentication
precise bandwidth measurement
wallet-specific extension test if safe test credentials are unavailable
```

Any failure must still be documented.

---

# 26. GO / NO-GO rules

## GO

Use `GO` if:

- all critical criteria pass;
- interactive latency is reasonably usable;
- persistence is reliable;
- no architectural blocker is discovered.

## GO WITH CONDITIONS

Use if the core architecture works but there are fixable issues such as:

- clipboard limitations;
- moderate noVNC latency;
- awkward extension popup behavior;
- manual cleanup after crash;
- missing proxy test;
- dependency quirks.

List exact conditions.

## NO-GO

Use if one of the fundamental assumptions fails, for example:

- CloakBrowser cannot run correctly on Xvfb;
- extensions fundamentally do not work;
- remote input is unusable;
- CDP cannot coexist with the displayed browser;
- persistent profile is corrupted or cannot survive runtime recreation;
- noVNC interaction is practically unusable and no simple alternative is apparent.

Do not hide a NO-GO result by changing the scope.

---

# 27. Rules for the agent

1. Work autonomously.
2. Do not ask for confirmation for ordinary package installation/configuration decisions.
3. Prefer the simplest implementation that proves or disproves the concept.
4. Do not build unrelated product features.
5. Do not rewrite MultiManager.
6. Do not build a production SaaS.
7. Do not implement WebRTC.
8. Do not introduce Kubernetes.
9. Do not introduce PostgreSQL.
10. Do not implement Multi-Control.
11. Do not implement billing/auth/user management beyond what is needed to safely run the spike.
12. Do not use real wallet secrets.
13. Never commit secrets.
14. Keep persistent state outside disposable container storage.
15. Record every meaningful deviation from this TASK.
16. If something fails, investigate and try reasonable fixes.
17. Do not silently replace CloakBrowser with ordinary Chromium.
18. Do not report PASS without actually testing the criterion.
19. Prefer automated/reproducible checks where practical.
20. Leave the machine in a usable state after the task.

---

# 28. Evidence requirements

For each important PASS, provide evidence in `SPIKE_RESULT.md`.

Acceptable evidence:

```text
command output
process list
curl output from CDP
Playwright output
docker stats
file path
test result
short log excerpt
manual observation
```

Do not paste huge logs into the report.

Put large logs in:

```text
logs/
```

and reference them.

Screenshots are optional but useful for:

- working noVNC browser;
- extension UI;
- persistence state before/after;
- CDP automation reflected in the interactive browser.

If screenshots contain secrets, redact or do not save them.

---

# 29. Optional useful outputs

If easy, also generate:

```text
Makefile
scripts/doctor.sh
scripts/resource-snapshot.sh
```

Useful commands could be:

```bash
make build
make up
make down
make logs
make test-cdp
make clean-runtime
make reset-profile
```

These are optional.

Do not spend excessive time polishing tooling.

---

# 30. Final handoff

When finished, the agent must provide a concise final message containing:

1. overall `PASS / PARTIAL / FAIL`;
2. `GO / GO WITH CONDITIONS / NO-GO`;
3. path to the working directory/repository;
4. command to start it;
5. noVNC URL;
6. command to run CDP smoke test;
7. persistent profile path;
8. location of `SPIKE_RESULT.md`;
9. list of generated files;
10. the 3-5 most important findings/problems.

The real source of truth is the generated repository and `SPIKE_RESULT.md`, not the chat response.

---

# 31. Definition of Done

The task is DONE only when:

- the reproducible environment exists;
- the critical tests were actually executed;
- persistence was tested across container recreation;
- CDP was tested with Playwright;
- remote noVNC interaction was tested from another machine where possible;
- an extension was tested;
- resource measurements were taken;
- `README.md` is complete enough for reproduction;
- `SPIKE_RESULT.md` contains the factual result;
- all generated files are saved;
- the agent has clearly stated GO / GO WITH CONDITIONS / NO-GO.

If a critical test cannot be performed because of an external dependency or missing credential, mark it explicitly and explain whether that prevents a valid conclusion.

[REDACTED]
