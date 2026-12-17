# Tether desktop and redesign: plan

Status: approved after four review rounds (Codex, Claude, Codex, Claude), 2026-12-14. Round 4's corrections are folded in.

## Goal

1. **Tether for macOS.** A desktop app in which the user's own computer is the orchestrator. It runs agents on this Mac and on machines reached over SSH. Closing the app does not stop remote work; for local work, the user chooses. No Foliation sign-in.
   - *v2 note (2026-12-17):* v2 drops "No Foliation sign-in". The Mac app may now sign in with Foliation. This is optional: Settings → Foliation adds the web app's computers through a cloud bridge, can put This Mac on the web app, and can move hosts there with SSH as their fallback. Local mode is unchanged: the local server still never checks a Foliation identity, and the window still uses its per-launch key. See SPEC §3 "Who may connect to the Mac app", SPEC §3a and README "Sign in with Foliation".
2. **One redesign for web and desktop.** Tether's web UI gets Railyard's look (`~/projects/railway`, product "Railyard"). The web version stays on Foliation and keeps every feature.
3. **Same harnesses everywhere:** Claude Code, Codex, Antigravity and OpenCode, driven by Tether's existing runner.

Railyard is young. Its UI is a direction, not a finished design: dark, neutral grey, dense, hosts then folders then sessions, a centered chat, a composer with Model and Effort pickers, and a right side panel. Tether's richer pieces (tool cards, requests, plan review, the queue, diff comments, settings) are designed in that spirit; there is nothing in Railyard to copy for them.

Decisions taken (the user accepted the defaults): sidebar as a Runner → project → session tree; the app is named "Tether". The first decision, a separate desktop runner on hosts that already run a cloud runner, is replaced by **guest mode** (below, 2026-12-16): such a host's one runner serves both apps.

## Shape

```
Tether.app (Electron)
 ├─ window: Tether's web UI (web/dist), served by the local server
 ├─ main process: talks to the local server as a privileged client (quit dialog, host flows)
 ├─ local server: server/ in "local mode" (no Foliation identities; v2: an optional cloud bridge), bundled Bun, 127.0.0.1, fixed port
 ├─ This Mac: a tether runner, run as a launchd agent so it can outlive the app
 └─ SSH hosts: a tether runner on each host, connecting back through `ssh -R` to a Unix socket
```

Nothing in the runner changes role. Today a runner connects out to the cloud server; in the desktop app it connects to the app's local server. The server keeps no state: transcripts live in each harness's store and live state lives in the runner. So when the app quits, runners keep working and reconnect with backoff when it comes back, as they do across a cloud server deploy today.

From Railyard we **adapt** (not copy): the Electron shell (`electron/main.cjs`, preload, navigation guard, CSP), the forge config, the SSH host setup flow and checklist UI (`electron/host-setup.cjs`, `ssh-host.cjs`, host key and assisted fixes), and the look (`src/workspace.css` tokens). Strip everything about its relay, Pi, Node installs and node-pty (`ssh-host.cjs` imports relay/client, pi-runner, host-node and relay-pty; `forge.config.cjs` rebuilds node-pty in `prePackage`). Tether's runner and server already do those jobs, and Tether's terminals use Bun's built-in PTY (`runner/src/terminal/pty.ts`).

## Rule for every runner the desktop app starts

Every desktop runner (This Mac's, each SSH host's, every test's) is fully separate from any other runner on the same machine, such as the production cloud runner on this dev box:
- its own `TETHER_CONFIG_DIR` and `TETHER_DATA_DIR`;
- its own tmux socket (`TETHER_TMUX_SOCKET`, default today is `tether`, `terminal/tmux.ts:48`) and a private `TMUX_TMPDIR`, because `readopt()` adopts every TUI on its socket (`terminal/control.ts:896-921`);
- its own service name (launchd label, systemd unit) and its own Codex/OpenCode daemon sockets or ports where those are fixed today;
- a fixed `runnerId` written into its `runner.json`, matching its token name (see PR 1).

Builders must check this before running anything on this box: the production runner (`~/tether-prod`, systemd unit `tether-runner`) must never be touched, restarted, or have its terminals adopted.

## PRs and tracks

```
Track A:  PR 2 (redesign) ─────────────────────────────┐
Track B:  PR 1 (groundwork) ─► PR 3 (desktop app) ─────┴─► PR 4 (SSH hosts, on PR 2 + PR 3)
```

PR 1 and PR 3 change no files under `web/`, so they can't conflict with PR 2. Every web change for the desktop (local-mode flag, hiding cloud-only items, the signed-out wording, host UI) is in PR 4, which starts from PR 2's branch merged with PR 3's. Until PR 4, the desktop app shows the cloud-only items (harmless: they just don't apply).

### PR 1: local mode for server and runner (shared groundwork)

**Server** (`server/src/app.ts`, `identity.ts`, `index.ts`):
- `TETHER_LOCAL=1` mode, implemented through `AppOptions.identify` (`app.ts:27`), checked before and independently of today's dev mode (`DEV = !FOLIATION_ISSUER`, `identity.ts:35`), and `startApp` is called with `dev: false` in local mode, so local mode can never fall through to dev: `Bearer dev` gets 403 in local mode. Dev and Foliation modes stay unchanged.
  - Host and Origin: today `loopbackHost` applies only in dev mode, and `originAllowed` accepts any Origin whose host matches the request's Host header (`app.ts:39-47, 62-74`), so a hostile hostname resolving to 127.0.0.1 would pass (DNS rebinding). In local mode, every HTTP request and every WebSocket upgrade must have a Host of exactly `127.0.0.1:<port>` or `localhost:<port>`, and browser requests with an Origin must have exactly `http://127.0.0.1:<port>` or `http://localhost:<port>`. Anything else gets 403. The Unix socket listener (for SSH tunnels) serves only `/api/runner`, is exempt from the Host check (Bun's `ws+unix` dial sends `Host: localhost` with no port), and still needs a runner token. Tests cover a rebinding Host, a foreign Origin, and both on the upgrade path.
  - Browser auth: a random per-launch key in an HttpOnly, SameSite=Strict cookie that Electron sets before loading the page. It applies to plain requests and to the WebSocket upgrade. Cookies are not port-scoped, so the exact Origin check above is what keeps other local ports out. A request without the key gets **401** (not 403), so the page shows a signed-out state instead of "Reconnecting…" (`web/src/link.ts:317`).
  - Runner auth: a token file (`runner-tokens.json`, mode 600) mapping token name to token, written by the desktop app and re-read when it changes. Names follow `runnerIds.ts:13-18`: a token named `runner-<name>` may claim the id `runner-<name>` or `runner-<name>:*`.
  - A privileged "app" client for the Electron main process: a separate token in the same file, allowed the owner's ops over the browser protocol. Browser sockets are dropped after `REAUTH_MS` (5 min, `relay.ts:44`) unless renewed; the app client renews through `/api/ws-ticket` like the page does.
  - `/api/me` reports `local: true` and an owner identity.
  - Serves `web/dist` (today every other path is 404, `app.ts:135`), including `/build.json` with any query string (`web/src/build.ts:25`), `sw.js` and `swLogic.js`, plus an SPA fallback to `index.html`.
  - Listens on 127.0.0.1 only, on a fixed port given by the app (localStorage is per origin; 15 files use it, so the port must not change between launches).
  - Optionally listens on a Unix socket as well (`TETHER_LOCAL_SOCKET`), for SSH tunnels (PR 4).
- Tests: missing or wrong key → 401 on HTTP and on upgrade; `Bearer dev` → 403 in local mode; foreign Origin → refused; runner token name/id rules; static files and `build.json?t=`; dev and Foliation mode tests unchanged.

**Runner:**
- **Endpoint from a file.** `TETHER_URL_FILE` is JSON, `{"url": "http://127.0.0.1:<port>", "token": "…"}` or `{"socket": "/path/to/app.sock", "token": "…"}`, read again before every dial. `url` is a base URL, as `TETHER_URL` is today; `Connection.dial()` keeps turning `http(s)` into `ws(s)` and appending `/api/runner` (`connection.ts:125-132`). For `socket`, dial uses `ws+unix://<socket>:/api/runner` (checked: Bun 1.4.2's WebSocket dials that form; the path after the colon is the request path). Changes:
  - `Connection` (`core/connection.ts`) and `createRunner` (`core/runner.ts:51-52, 128-129`) take either fixed `url`/`token` (kept for `scripts/fake-runner.ts` and existing tests) or a function returning the current endpoint. A missing or unreadable file counts as a failed dial: backoff, no crash.
  - `index.ts:23-28` no longer exits when `TETHER_URL`/`TETHER_TOKEN` are missing if `TETHER_URL_FILE` is set.
  - `registerSecret` (`index.ts:30`) registers each token as it is read, so every token is redacted.
  - Modules get `appUrl` as a getter, not the fixed `url` (`index.ts:74`).
  - Test: change the file while disconnected; the next dial uses the new endpoint and token; a missing file backs off.
- **Runner id:** `TETHER_RUNNER_ID` (or a field in `runner.json`) fixes the id, so a desktop runner's id matches its token's name.
- **Lifetime without a server.** Verify and test that a runner disconnected for hours keeps running turns, queues and scheduled sends, keeps backing off (1-30 s), and does not exit. Fix anything that times out or exits.
- **macOS process handling** (where `systemd-run --user --scope` is used: `terminal/tmux.ts`, `adapters/codex/daemon.ts`, `adapters/opencode/daemon.ts`, the Codex and OpenCode `sources.ts`): start the process detached in its own session instead, so tmux, the Codex daemon and the OpenCode server survive a runner restart. Linux unchanged.
- **`/proc` users must work on macOS:**
  - Codex and OpenCode private hosts read a process's start time from `/proc/<pid>/stat` (`adapters/codex/sources.ts:43-48`, `adapters/opencode/sources.ts:71-84`). `adapters/opencode/proc.ts:44-55` already has a `ps -o lstart=` branch: move it to one shared helper and use it in both.
  - `core/shellRuns.ts:111-129` reads a process's start time synchronously so `killLeftover` doesn't kill a reused process group. On macOS it returns undefined today and the group is killed anyway. Add a synchronous `ps` branch, and never kill when the start time is unknown.
  - Grep the runner for every other `/proc`, `systemd`, `loginctl`, `stat -c`, `INVOCATION_ID` and Linux-only path; fix each and list them in the PR description.
  - Unit tests run on Linux with the macOS branch forced (`ps` output from fixtures).
- **`stopAll` op** (used by the quit dialog in PR 3), added to `shared/protocol.ts`/`wire.ts` and to `MANAGE_OPS` in `shared/access.ts` (never `VIEW_OPS`):
  - **A runner-wide pause first.** A new persisted flag in `runner.json`, `paused: "stopped"`, set and saved before anything else, read through one predicate `paused()`. Today `hold()`/`holdDue()` only hold messages already due and skip the one being sent (`queue.ts:285-297, 367-375`), so the flag is checked at send time instead. Where it is checked (round 4 traced every path that starts a turn):
    - `sendNow` (`live.ts:418`), before the claim point (`:505`) and again right before `d.send` (`:562`). `sendNow` carries the queue drain, retries, continue-after-restart, RequestDesk, `tell`, relay-to-parent, carry and fallback re-sends, module `sessions.send` (peers `tether_send`/`tether_start`, texting, side chats, move) and the user's `send` op.
    - `steer` when only background work runs (`live.ts:505-508`), `steer()` and `relay` (`:879, :900`).
    - The fallback hop's direct `driver!.send` (`live.ts:2493`), which bypasses `sendNow`: check in `canAdvanceFallback` (`:2891`) and the hop's `beforeEnqueue`/`checkGate`.
    - The queue's `paused` (`:210`) and retries' `held` (`:193`).
    - While paused, `tether` and `queued` sends are queued, not thrown away and not errors. Don't reuse `heldWhy`: it also blocks shells and the terminal (`:978`).
  - **Then settle in-flight sends.** Wait for any send already past the check to reach the harness, so it's interrupted in the next step rather than racing it.
  - **Then interrupt.** For each running session: `live.interrupt` (which already holds the queue and clears `running`, `continues` and `restartWait`, `live.ts:1060-1063`), and `live.stopBackground` (`live.ts:953`), because Stop deliberately leaves background subagents and shells running (`:472-474`).
  - **Terminal sessions.** Codex and OpenCode terminals are `terminal: "shared"`: their sessions stay live with a driver, so `live.interrupt` already reaches `CodexDriver.interrupt` (`turn/interrupt`, `codex/driver.ts:982-1006`) and OpenCode's `POST /session/<id>/abort` (`opencode/driver.ts:705-708`). Only when no driver is attached, call them directly, on the session's own app-server (API sources use `sourceSocket(source)`, `codex/index.ts:154`, not the shared daemon), finding the turn with `thread/turns/list` as `driver.ts:998-1001` does. Handoff TUIs (Claude Code, Antigravity; `live.ts:1053` returns early for them) are ended with the existing quit sequence in `terminal/control.ts` (`/exit`, then Esc and Ctrl-C, then a kill), not a raw `kill-window`. Any session it can't confirm idle is reported by name.
  - Waits until every session is idle (up to 15 s), then returns which stopped and which didn't. The dialog shows the ones that didn't.
  - **Clearing the pause.** Only an explicit `resumeAll` op clears it, never a send in some session (the pause is runner-wide). The desktop app calls `resumeAll` when it launches: "Stop sessions and quit" means stop now, and reopening the app is the user coming back. Per-session queue holds set by `live.interrupt` stay until the user resumes each session, as today. Restarting the runner alone does not clear it.
  - Tests with the fake adapter: a running turn is interrupted; background work is stopped; a scheduled send due later is not sent; a queue drain racing `stopAll` either completes before the interrupt or doesn't send; after a runner restart nothing continues and nothing is sent until `resumeAll`.
- **Fake harness for tests:** `runner/src/core/fakeAdapter.ts` already exists. Enable it with `TETHER_FAKE_HARNESS=1` under an existing harness id, as `scripts/limit-runner.ts` does (a new `"fake"` HarnessId would break web's `Record<HarnessId, …>` in `web/src/usage.ts:76`). Persist its stored sessions under `TETHER_DATA_DIR` (today they are in memory) so restart assertions in PR 1 and PR 3 test something real. Used by PR 3's smoke test and PR 4's end-to-end test.

### PR 2: redesign (web)

The styling today: Astryx (buttons, menus, dialogs, shell; `web/src/main.tsx` wraps the app in `<Theme theme={neutralTheme} mode="dark">`) plus `web/src/app.css` (3,174 lines) and four component CSS files reading Astryx theme variables. Astryx's variables live in `@layer astryx-theme` and `@scope([data-astryx-theme="neutral"])`, so plain rules in `app.css` on that element override them. Keep the theme name; set colors, `--size-element-*` and `--text-*` there.

- **Tokens.** Railyard's palette (`--chat #1a1b1e`, `--rail #151619`, `--line #2b2d32`, `--text #e4e5e8`, `--body #d5d7dc`, `--muted #a1a5af`, `--quiet #8d919c`, neutral grey accent), system font at 13px, a 664px reading column, mapped onto Astryx's variables. Dark only, as today.
- **Sidebar.** Logo and "New session ⌘N" at the top. Sessions grouped Runner → project → session as a collapsible tree, with status dots. Pinned rows, search, Recent (as a sort option) and the archived section stay. With one runner, the runner level is hidden. Settings and the account sit in the footer.
- **Session header.** Title (click to rename), runner chip, folder chip, then Terminal, Changes, Files and Archive as quiet text buttons.
- **Transcript.** Centered column. The user's messages right-aligned in a bubble with model and effort as small meta text. The agent's turns under a small avatar and harness name, with a one-line status ("Completed", "Using Bash"). Tool cards, subagent chips, shell cards and plan review restyled to be compact and quiet.
- **Composer.** One rounded card: the text area, then a bottom bar with Model, Effort, Permission, Source/billing chips and Send, and the "↵ send · ⌘↵ new line" hint under it. The queue, attachments, requests dock and slash menu restyled to match.
- **Side panel.** Railyard's tab strip for Terminal, Changes and Files; resizable; overlays the chat on narrow windows.
- **Home, settings, dialogs.** Restyled through the tokens and shared row and section styles; no layout overhaul.
- **Mobile stays.** The web app is used on phones (push). Every screen keeps working at phone width: the sidebar becomes a drawer, the side panel full-screen.
- **Screenshots.** `scripts/fake-runner.ts` handles about 18 ops today and has no Changes, Files, Terminal, queue editing or settings data. Extend it first (canned data for those ops), then take before and after Playwright screenshots at 1280×800, 850×560 and 390×844 for: Home, a busy session with tool cards, a pending request, plan review, the queue, the composer's menus, Changes with a comment, Terminal, Files, Settings. The "before" set is taken on `main` with the extended fake runner.
- Unit tests and type checks pass for `web` and `scripts`.

### PR 3: the desktop app

A new `desktop/` package adapted from Railyard's `electron/` and `forge.config.cjs`.

- **Main process.**
  - A fixed port, chosen once and saved in the app's data folder (localStorage is per origin). If it's taken at launch, say so and offer to pick a new one.
  - Writes the per-launch browser key, the runner token file and the app-client token; starts the bundled Bun with `server/` in local mode; sets the key cookie; opens the window on `http://127.0.0.1:<port>/`.
  - Connects to the local server as the privileged app client (over the browser WebSocket protocol) to read the session summary stream (for the quit dialog) and to call `stopAll`.
  - The preload exposes only what the window needs from the main process (native folder picker, host flows in PR 4, app version), through `contextBridge`, validated as in Railyard's `bridge-guard.cjs`.
- **Window security**, following Railyard's `main.cjs`: context isolation and sandbox on, no Node in the renderer, a strict navigation guard, `setWindowOpenHandler` sending external links to the system browser and denying new windows, `setPermissionRequestHandler` allowing only clipboard writes and notifications. A content security policy on every response from the local server:
  `default-src 'self'; script-src 'self'; style-src-elem 'self' 'unsafe-inline'; style-src-attr 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self' ws://127.0.0.1:<port>; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`
  (xterm adds `<style>` elements, messages use `data:` images, the composer uses `blob:` previews, remote images use `https:`). The CSP is sent only in local mode. Tests: another origin is refused, a new window is refused, the CSP header is present, the terminal, images and composer previews still work under it.
- **This Mac's runner.**
  - The runtime (Bun, `runner/`, `shared/`, `node_modules`) is copied out of the app bundle to `~/Library/Application Support/Tether/runtime/<version>/` on first launch and on update, so the launchd agent never points inside a translocated or replaced `.app`.
  - A per-user launchd agent (`~/Library/LaunchAgents/<bundle id>.runner.plist`) runs it, following the separation rule above. launchd gives a minimal PATH, so the app captures the login shell's environment (`$SHELL -ilc env`, as Railyard's `relay/shell-env.cjs` does) and writes PATH into the plist, so `claude`, `codex`, `agy`, `opencode`, `tmux` and `git` are found. Mirror the PATH handling in `deploy/tether-runner.service:17`.
  - The app starts the agent when it isn't running. On Linux (for development and tests), the same code uses a uniquely named systemd user unit, or a detached process when systemd isn't there.
- **Quitting.** If any session on This Mac is working, or has queued or scheduled messages that aren't already held: "Sessions are still running on This Mac." with **Stop sessions and quit**, **Keep running in background**, **Cancel**.
  - Stop: call `stopAll`, show progress, report sessions that didn't stop, then stop the launchd agent and quit.
  - Keep running: quit the app only. Reopening reconnects and the UI catches up from the runner.
  - Remote hosts are never stopped by quitting.
- **Bundled runtime.** A pinned Bun for darwin-arm64 (and this box's arch for testing), checked against its SHA-256. `node_modules` installed per target with `bun install --frozen-lockfile --os=<os> --cpu=<cpu>` (Bun 1.4.2 supports both flags), so the Mac build gets darwin-arm64 optional packages such as claude-agent-sdk's.
- **Packaging.** `electron-forge package` for darwin-arm64, unsigned. Packaged on Linux, its signatures are invalid, so the Mac checklist ad-hoc signs it (`codesign --force --deep -s -` and `xattr -cr`). Also packages for Linux so the smoke test runs here.
- **Smoke test** (`xvfb-run` on this box, everything separated from the production runner): launch, the local runner (with `TETHER_FAKE_HARNESS=1`) connects, a fake session runs a turn, quit with "Keep running", relaunch, the result is there; then quit with "Stop", and after relaunch nothing continued.
- **Known gaps, listed in the PR:** no desktop notifications yet (push is off in local mode); text links point to `127.0.0.1` and don't open from a phone; a hub of several computers can't text while the app is closed (`relay.ts:455-458`).

### PR 4: web local mode and SSH hosts (starts from PR 2 merged with PR 3)

**Web local mode** (moved here so PR 1 and PR 3 don't touch `web/`):
- Read `local` from `/api/me`. When set, hide: sign out and switch account, runner sharing, Web Push device settings, multi-tenant bits. Replace the Foliation sign-in wording (`App.tsx:66`) with a local-mode message for 401. Show the runner's "Paused: stopped from the desktop app" state with a Resume action.
- Don't register the service worker's push in local mode.

**SSH hosts:**

- **Add host** from the sidebar: an SSH alias or `user@host`, using the system `ssh` in batch mode, as Railyard does.
- **Setup checklist**, adapted from Railyard's: reach the host, confirm the host key (fingerprint), SSH sign-in (assisted fix opens a terminal with `ssh-copy-id`), platform, git, Bun (use one found on the host, else install a pinned one to `~/.tether/bun/`), upload the runner, linger on Linux, install and start the runner service, then check which harnesses are installed and signed in (Tether's existing harness sign-in is the fix).
- **Upload.** `runner/` and `shared/` as sibling folders (the runner imports `../../../shared/*` about 450 times, and `../package.json`) into `~/.tether/runtime/<version>/`, checked against a SHA-256, then `bun install --frozen-lockfile` there on the host.
- **Connection.** The runner on the host dials a Unix socket in a 0700 folder: `~/.tether/run/app.sock`. For each connected host, the app keeps `ssh -N -o StreamLocalBindUnlink=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -R <remote home>/.tether/run/app.sock:<local server socket> <host>` open, reconnecting with backoff. No TCP port is opened on the host, so while the app is closed no other user can listen where the runner dials. The forward always targets the local server's Unix socket (`TETHER_LOCAL_SOCKET`), never its TCP port: over TCP the runner's `ws+unix` dial arrives with `Host: localhost` and fails the exact Host check. The host runner's `TETHER_URL_FILE` holds `{"socket": "<absolute path>/.tether/run/app.sock", "token": "…"}` (mode 600); use absolute paths in the file and in `-R`, since `~` may not expand there.
- **Host page** (Railyard's): status, checklist, harness list with versions and sign-in state, the host's sessions, Connect/Disconnect, Reconnect automatically, Update runner, Remove (stops the service and removes `~/.tether`).
- **A host that already runs a cloud runner.** First built as a second, separate desktop runner (it follows the separation rule above; both see the same harness sessions). Replaced by guest mode, next section; the separate runner stays as the "Install a separate runner" choice.
- **Tests:** unit tests with a fake `ssh` (Railyard's `tests/fake-ssh.cjs` approach), plus an end-to-end run against a Docker `sshd` container: add host, setup completes, start a fake-harness session there, quit the app, the turn finishes, reopen, the result shows.

## Guest mode: one runner per host (replaces the separate desktop runner)

Decided 2026-12-16 (overnight queue, decisions 10 to 12): the cloud runner already on a host is the one that stays; the Mac joins it instead of installing a second runner. It needs the runner to serve more than one server (`TETHER_UPSTREAMS_DIR`, runner PR #237) and local mode to accept a token named after any runner id (server PR #235).

- **Opt-in on the host.** The person adds `TETHER_UPSTREAMS_DIR=1` to the runner's `runner.env` and restarts it. The runner then writes `~/.local/state/tether/runners/<runnerId>.json` (runner id, name, pid, protocol, config and upstreams folders, its service; nothing secret). The app never edits `runner.env`, never restarts, starts, updates or removes that runner.
- **Detect** (`PROBE_SCRIPT`, read only): each discovery file of the user's that isn't a link, with "alive" when its pid runs a runner (`kill -0` and `ps`); and older signs: `~/.config/tether/runner.json`, `runner.env`, the `tether-runner` unit (active, or its file). Desktop runners (`desktop: true`) are left out.
- **Ask once** (`host-setup.cjs` step `existing`, after git): a runner that can be joined (running, same protocol) gets two choices: **Use the runner already on <host>** (recommended) or **Install a separate runner** (the PR 4 path). The consent says every connected app gets full owner rights, that this computer can start and stop sessions, sign harnesses in and out and change keys there, and that Tether never updates, restarts or removes the runner. The answer is the host's `use` (`guest` or `own`) in `hosts.json`; Check again never asks or switches again. A runner that can't be joined: too old or not opted in (no discovery file but the cloud runner's config or service: "update it if it's older, add `TETHER_UPSTREAMS_DIR=1` to its `runner.env` and restart it"), another protocol (update it, or this app), or stopped ("start it": `systemctl --user start …`). Those are the person's steps, shown and never run; the other choice is a separate runner. Hosts set up before this keep their own runner.
- **A guest's steps.** Owner, Bun, runtime and service are left out; the folder step makes only `~/.tether` and `~/.tether/run`; linger stays; **join** writes `desktop-<instance>.json` in the runner's upstreams folder; connect and harnesses as before.
- **Join** (`joinScript`, on stdin like `endpointScript`): the discovery file must still name that folder; the folder must be a real folder (not a link) of the user's with mode 700, and every folder above its real path (`cd -P`; a linked parent is followed once) root's or the user's and writable by nobody else (group-writable only through the user's private group; root's sticky folders such as /tmp allowed); then `~/.tether/run`'s checks; then `{socket: "<home>/.tether/run/<instance>.sock", token, kind: "desktop", label: "Tether on <computer>", instance}` through `mktemp` (a name not ending in `.json`, which the runner skips), `chmod 600`, `mv`, all inside the folder by relative names, its path and inode checked again right before the `mv` (moved or replaced: the temp file goes, nothing is written, `why=changed`). Nothing else in the runner's folders is written. The runner reads its folder every 5 s and dials the socket.
- **Id and token.** The Mac adopts the runner's own id (`h.runnerId`), so the web app's links and pushes keep working; `runner-tokens.json` gets a token under that name (`secrets.cjs` takes any runner id but `app`, `runner` and `runner-local`). Two hosts of one app can't adopt the same id.
- **Tunnel.** `-R <home>/.tether/run/<instance>.sock:<local socket>`: one socket per computer, so several Macs can join one runner. The check before each start (`guestCheckScript`) only checks: the runner runs, this computer's file is still there; it removes this computer's own stale socket. A stopped runner, or a file someone removed, is reported with what to do; nothing is started or rewritten by itself.
- **Host page.** No Update runner or Take over. "Uses <runner> (<id>), run by its own service (tether-runner). Runner build <commit>, N behind." and "Also used by: <web app> (web app), Tether on <other computer>" from hello's `upstreams`. **Remove** (`leaveScript`) deletes only `desktop-<instance>.json` and its socket, then `~/.tether/run` and `~/.tether` if empty and no own install is there; it has no `systemctl`, `launchctl` or `kill` (a test checks the scripts' text). The token is dropped.
- **Switching an own host.** A host the app set up itself, where a check finds a runner that can be joined, offers **Switch to the runner already on this host** (confirmed): the host joins as a guest first (its file written, its tunnel up, the runner connected here under its id), and only then does the app's own runner stop and its unit or LaunchAgent go (`retireOwnScript`); its files in `~/.tether` (settings, keys, data) stay, its old token is dropped. Until then hosts.json keeps the own setup; a failure at any step rolls back (the guest file goes, the own runner runs, started again or set up again if the retire had stopped it, and reconnects) and the error shows on the page. Moving that old runner's Tether data into the joined runner is a merge script (O-D), not this.
- **Tests.** `desktop/test/guest.test.cjs` over the fake ssh with a stand-in cloud runner (a live process, its discovery file, config folder and unit): detection, the consent, the choice kept, join (mode 600, no temp left, a link at the file replaced, refusals: folder 755, a link, not the one named, no discovery file, `~/.tether/run` a link), leave (only its own file and socket; another computer's stays), the check-only ensure, the whole flow through `HostManager` (add, use it, join, connect, Check again, Remove), a separate runner, Switch; and in every one, the cloud runner's process, files and unit untouched (the fake's `systemctl` logs every call; only `is-active` may name `tether-runner`). Web: `HostPage.test.tsx`. A Docker e2e with a stand-in cloud runner is left for O-D.

## How the work runs

- Worktrees under `~/tether-worktrees/`, never `~/tether` itself. Never touch the production runner.
- Two builders at a time at most: track A (PR 2) and track B (PR 1, then PR 3, then PR 4).
- Each PR: unit tests and type checks for every package it touches (`for p in shared server runner web; do (cd $p && bun test && bunx tsc -p .); done`, plus `desktop/` and `scripts/` where touched), the screenshots or smoke test above, then an independent review by a different model than the one that wrote it (alternating Claude and Codex), fixed and re-reviewed until there are no blockers.
- PRs are opened, never merged: merging deploys, so it is the user's call.
- Morning: a summary, the screenshots, and a Mac checklist for an agent on the user's Mac:
  - Build on the Mac (or ad-hoc sign the Linux-built package), then launch the `.app`.
  - Runtime copy, launchd agent install, PATH from the login shell, harnesses found.
  - "Keep running" and "Stop" across quit and relaunch.
  - Bun's terminal (`Bun.spawn({ terminal })`) and tmux on macOS; the `ps`-based process helpers; git and the developer tools prompt.
  - Adding an SSH host from the Mac (Unix socket forward).

## Risks

- The runner has never run on macOS. PR 1 covers the known Linux-only spots; the morning Mac pass will find the rest.
- Bundling Bun plus `node_modules` makes the app large (likely 150 MB+). Acceptable for v1.
- The redesign touches most of `app.css`. It ships as one PR with screenshots so it can be judged as a whole.
- PR 4 depends on both tracks. If PR 2 isn't ready, PR 4 starts from PR 3 alone and its sidebar changes are rebased later.
