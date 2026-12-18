# Tether

Run coding agents (Claude Code, Codex, OpenCode and Google's Antigravity) on your own machines and drive them from any browser,
desktop or phone. Close the tab and the agent keeps working. Open the same session on several
devices and they stay in sync. Tether can notify you when a session needs you. The design is in [SPEC.md](SPEC.md).

Tether comes two ways, with the same UI:

- **The web app**: a Foliation app (sign-in, UI and relay) that runners on your machines dial out to.
- **The Mac app** ([`desktop/`](#desktop-app)): the same UI, with this Mac as the server. It runs a
  runner on the Mac ("Local") and on SSH hosts you add, and needs no sign-in.

```
browser ──wss──► server (Foliation app: UI + relay) ◄──wss── runner (your machine) ──► claude / codex / agy
Mac app ──► local server (127.0.0.1) ◄── Local runner, and SSH hosts' runners through ssh -R
```

## Run the Mac app

The Mac app is its own server: no Foliation account, deploy or sign-in needed. Build it on the Mac
that will run it. Optionally, [Sign in with Foliation](#sign-in-with-foliation) (Settings →
Foliation) adds your web app's computers, lets you use this Mac from the web app and your phone,
and can move your hosts there.

**You need** on the Mac: git, [Node](https://nodejs.org) 22.13 or later with npm, and
[Bun](https://bun.sh) to build (the app bundles its own pinned Bun to run). For the agents: `tmux`
for terminals (`brew install tmux`), and at least one of `claude`, `codex`, `agy` and `opencode`
installed and logged in. The app's runner takes your login shell's `PATH`, so it finds what your
shell finds.

```sh
git clone https://github.com/gsonntag/tether.git && cd tether
(cd web && bun install)
cd desktop && npm ci
node scripts/package.mjs                            # → out/Tether-darwin-arm64/Tether.app (Intel: -x64)
mv out/Tether-darwin-arm64/Tether.app /Applications/
open /Applications/Tether.app
```

Built on the Mac, the app is signed ad hoc and opens without a Gatekeeper warning. Built on Linux
(`node scripts/package.mjs darwin-arm64`) and copied over, it needs
`xattr -cr Tether.app && codesign --force --deep -s - Tether.app` on the Mac first.

**First run.** The window opens on **Local**, this Mac's runner, with the agent sessions already
on this Mac. To work on another machine, use **Add host** over the sidebar's runner list with its
ssh alias or `user@host` ([SSH hosts](#desktop-app)).

**Updating.** `git pull`, then the install and build steps again. Quit Tether: if sessions are
working it asks, and **Keep running in background** leaves them going. Replace the app
(`rm -rf /Applications/Tether.app`, then the `mv`) and open it again: it catches up, and restarts
the Local runner only if the runner itself changed (a turn in progress continues).

- [Run the Mac app](#run-the-mac-app)
- [Features](#features)
- [Desktop app](#desktop-app)
  - [Sign in with Foliation](#sign-in-with-foliation)
- [Architecture](#architecture)
- [Setup (web app)](#setup-web-app)
- [Configuration](#configuration)
- [Development (web app)](#development-web-app)
- [Production and deploys](#production-and-deploys)
- [Testing](#testing)

## Features

**Sessions.** The runner finds your existing Claude Code (`~/.claude/projects`), Codex and Antigravity (`agy`)
sessions and shows them all in one transcript format. Nothing starts until you send. The sidebar has Recent
(the last 3 days plus every live session, grouped by project) and per-project lists, and search finds the rest. You can
rename, pin and archive sessions from the sidebar (or a session's ⋯ menu); pinned ones stay at the top on every device. A session goes live when you send and goes back to
stored after 5 idle minutes. Subagents appear as child sessions. See SPEC §4–§6a.

- **Composer** (SPEC §9): Enter sends, or steers a running turn. Tab queues the message and
  ⌘/Ctrl+Enter stops the turn and sends now. Esc stops. The queue is kept on the runner, and any device can edit, reorder or cancel it. Typing `/` opens the
  harness's own commands and skills. Some are Tether's own on every harness: `/model`, `/effort`,
  `/rename`, `/mode`, `/plan` (Claude, Codex), and `/clear` or `/new`, which open a new session
  with the same settings. Text starting with `!` runs a shell command in the session's
  folder right away, and its card has a Stop button. You can attach images and files by pasting,
  dropping, the file picker or the camera.
- **Send later** (SPEC §9): schedule a message from the send menu (in 1 hour, tonight, tomorrow
  morning or any time). It waits in the queue with its time, survives runner restarts (sent late on
  start, or held for you if the runner was off for over a day after its time), and can be edited, sent now or cancelled.
- **Requests** (SPEC §7): permission prompts, questions and plans go to every device watching the
  session, and the first answer wins. A plan opens in a review view where you can comment on it.
- **Stop a running command:** while the agent waits on a shell command, a Stop button on the
  command's card ends the turn.
- **Terminal** (SPEC §8): the ❯_ button opens a plain shell for the project, beside the chat. Each
  shell is a tab in the panel's strip, with + for another and Diff after them. The session's ⋯ menu
  has **Open Claude Code in terminal**: the harness's own TUI, in the chat's place. Claude hands the session off to `claude --resume` in tmux and
  takes it back when you click **Back to Tether**. Codex shares the live thread with its TUI.
  Antigravity hands off to `agy --conversation` the same way Claude does.
  Terminals outlive runner restarts.
- **Diff** (SPEC §10): the session folder's git diff beside the chat, uncommitted, the whole
  branch, or only this agent's edits. Click lines to comment, then **Send to agent** puts the comments in the composer as one
  message. Diff is for reading and commenting; files aren't edited there.
- **Files** (SPEC §10): Diff's **All files** toggle shows the session folder as a tree (respecting
  `.gitignore`, hidden files behind a toggle), a filter by name, and a viewer for text, Markdown
  and images. Files that differ from HEAD are marked (M, A, U, R, C, coloured), folders holding them
  get a dot, and a toggle lists only the changed files. **Mention** puts `@path` in the composer. It reads only inside the session's folder.
- **Turn checkpoints** (SPEC §10): each turn's files are snapshotted under hidden git refs, so the
  Diff pane's **Turn** scope shows what a turn changed, and **Restore files to before this turn**
  puts them back (undoable). Your index, `HEAD` and stash are never touched. Inside a turn, a point
  before each file-changing call (a step): the Turn scope lists them ("Edit src/a.ts", "Bash npm
  test"), shows each one's diff and restores files to before one (only the files the agent changed from
  there on; your other edits stay); a tool card's ⋯ does the same (Show changes, Restore files to
  before this step). The next message you send tells the agent, in
  one line shown over your message, which files went back.
- **Git actions** (SPEC §10): the Diff pane shows the branch and how far it is ahead of or behind
  its upstream, with **Commit** (a generated message you can edit; the default branch needs a
  tick), **Push** (never forced) and **Open PR** through `gh`. The session's PR shows as a chip in
  its header, with its state and checks.
- **A worktree per session** (SPEC §4): in a git repo, New session can make a new worktree beside
  it (`<repo>-worktrees/<slug>`, on a new branch `tether/<slug>` from the default branch) and run
  the session there. The repo's `.tether/setup` (an executable) or `.tether/config.json`
  `"setup"` command runs in it first, as a card in the session; your first message waits until it
  succeeds, and if it fails you can re-run it or send anyway. Archiving the session removes the
  worktree and its branch once the work is merged, the tree is clean and nothing else uses it; a
  notice in the session says it was removed, or why it was kept.
- **Change session harness** (SPEC §15): continues a session on the other harness, or on the same
  harness with another billing source. The old session stays as it was.
- **Fork** (SPEC §16): the session menu's Fork makes a new session with the same conversation, folder,
  harness, source and settings; **Fork from here** on a reply that ends a turn makes one whose
  conversation ends there. The original is never changed, and nothing runs until you send.
- **Side chats** (SPEC §16a): `/btw <question>` (or Side chat in the session menu) asks a read-only
  fork of the session in a panel beside it (a sheet on a phone) while the session keeps working.
  **Bring back** puts the side chat's summary in the session's box to edit and send; closing it
  stops and archives it, and the header's Side chats reopens it. Side chats stay out of the lists; on
  Claude Code they have no shell, MCP tools or subagents, on Codex a read-only sandbox with MCP off,
  and on Antigravity every approval is refused and no MCP server is given.

- **Transcript search** (SPEC §10): ⌘⇧F (Ctrl+Shift+F), or Enter in the sidebar's search, opens a
  panel on the right that searches the message text of every session on the online runners (the runner op
  `searchTranscripts`, `runner/src/modules/search`). The sidebar's own search still filters by title.
- **Shortcuts:** ⌘N new session, ⌘J (or Ctrl+\`) terminal, ⌘⇧G Diff, ⌘⇧E all files, ⌘⇧F search
  (Ctrl in place of ⌘ off a Mac).

**The transcript** shows messages without a "You" or agent name, mark or model over them. Thinking
is shown open, as gray text. A tool card appears once its input has arrived, so there are no empty
cards while a call is still being written. A running turn has one working line under the transcript
("Using Bash", "Claude is working…"); a finished one has its status over it and **Copy** under its
last reply. The session header has no subagent or Context chips
(subagents are under the session in the sidebar); how full the context is shows as a ring next to
Model once it's 70% full. The message box's settings stay on one line however narrow it is. There's
no key-hint line under the box. Menus (Model, Effort,
Mode, row menus) are compact, with a check by the chosen option.

**Home** (SPEC §10) opens with a quick start: a message box with the runner and folder above it and
agent, model, effort and mode in its bar; sending starts the session. Under it, **Usage**: a card per
subscription with its 5-hour and weekly limits as bars and its tier (Pro, Max, Plus…; Claude's
`max_20x` reads **Ultra**). Cards are merged across runners by account: Claude's identity, Codex's and
Antigravity's login email, else identical windows. Then the inbox of sessions that need you, failed,
finished or are working, and the runners as cards. A runner with no agent installed can't start a
session.

**Sidebar.** Settings (and, on the web, the account menu with Switch account and Sign out) are at the
top; there's no bottom bar. Runners hold projects, projects hold sessions; a "+" on a runner or
folder row starts a draft there.

**Sessions talking to each other** (SPEC §9a): every live session gets a `tether` MCP server with
four tools: `tether_sessions`, `tether_send`, `tether_ask` (waits for the answer) and
`tether_broadcast` (within the sender's project by default). Messages go into the target's queue.
A session can't message a session with looser permissions than its own, and loops are capped. You
can turn this off with `TETHER_PEERS=0`.

**Billing sources** (SPEC §10, *Credentials and billing safety*): each session uses one source, set
when the session is made:

- Claude: the Claude plan, an Anthropic API key, or Amazon Bedrock.
- Codex: the ChatGPT plan, an OpenAI API key, Azure, or Amazon Bedrock.
- Antigravity: the Google account `agy` is signed in with (its plan, e.g. Google AI Pro).

Configure billing under **Settings → Credentials**, **Settings → Azure**, or **Settings → Bedrock**. Keys are stored on the runner. New sessions start on the subscription. API sessions show what they've cost in dollars.

The **plan menu** (the plan chip in the message box's bar) is a compact popover: the plan's limits,
the plan or key in use (switch it there), **If this plan runs out** (the session's fallback chain:
on or off, ordered steps each with a model, and whether to go back when a limit resets; saved as it
changes), **Add Claude plan…**, **Add API key…** and **Rename this plan…**. Extra Claude plans are
Tether's own sign-ins (Settings → Accounts); plan names are kept per computer.

For unattended Azure OpenAI jobs, see the [spend guard setup and recovery guide](docs/azure-openai-spend-guard.md).

For Claude or Codex on AWS, see [Amazon Bedrock setup, models, and spend guard](docs/amazon-bedrock.md).

**Usage** (SPEC §10, *Usage*): **Settings → Usage** shows each runner's last 7 or 30 days of tokens
(input, output, cache reads and writes) by day, by harness and model, and by project, read from
Claude Code's and Codex's own logs, so CLI sessions count too. Dollars are estimates at published API
prices, split into plan usage and API keys, next to what Tether's own ledgers billed to API keys and
what caching saved. The plan's 5-hour and weekly limits are at the top. The logs are first read when
you open the page, which can take a few seconds; after that only what's new is read.

**Notifications.** The web app uses Web Push (Settings → Notifications, per device). The Mac app
shows the system's notifications when a session needs you, finishes or fails, and when an agent
calls `notify_person` with a note for you. Agents don't text you (SMS, iMessage and Discord are gone).

**Settings** also has **Agents** (runner-wide agent settings). There's no Runner dropdown: each page
has a section per runner.

## Desktop app

`desktop/` is Tether for macOS: an Electron app (Electron 45, Electron Forge, CommonJS, npm) that
bundles Bun and runs the same `server/`, `runner/` and `web/` code locally. SPEC §3a has the design;
[`docs/notes/desktop-plan.md`](docs/notes/desktop-plan.md) has the plan it was built from.

**Local mode.** At launch the app starts `server/` in local mode (`TETHER_LOCAL=1`) on a fixed
port on `127.0.0.1`, with no sign-in (also when the app is [signed in with
Foliation](#sign-in-with-foliation)): the window gets a per-launch key as a cookie, and runners get
tokens from `runner-tokens.json`. It starts this Mac's runner, **Local**, from a copy of
the runtime in `~/.tether-desktop` (launchd agent `dev.tether.desktop.runner` on macOS, a systemd user
unit or a detached process on Linux), with its own config and data folders and tmux socket
(`tether-desktop`), so it never touches another runner on the same machine. Quitting with sessions
running asks whether to stop them or leave them running in the background; reopening catches up.

**SSH hosts.** Add a host with **Add host** over the sidebar's runner list, by its ssh alias or `user@host`. The app installs Bun and a runner in
`~/.tether` on the host (a systemd user service `tether-desktop-runner`, a launchd agent, or a
detached process) and connects it back through `ssh -R` to the app's Unix socket. The host's runner
keeps working while the app is closed. Every ssh is strict about host keys and ignores
`RemoteCommand` and shared masters in your ssh config.

- **Always connect** (off for new hosts): the host connects when Tether opens. Otherwise it shows a
  gray dot and **Connect** (on its sidebar row, its page and Home's runner card).
- Right-click a host's sidebar row for **Connect** or **Disconnect**, New session there, or its page.
  Disconnect ends the tunnel only; the runner there keeps working.
- Opening one of a host's sessions, or marking it read, connects the host.
- A host's page has its setup steps and tools (Check again, Update runner, Remove), and a
  **Terminal** in the host's home folder on its right half.
- A host set up by Tether on another computer is left alone until you **Take over**.

**A host that already runs Tether's runner** (the web app's `tether-runner`): the app can use that
runner instead of installing a second one. The runner must take more than one app: set
`TETHER_UPSTREAMS_DIR=1` in its `runner.env` (on a cloud runner, `~/.config/tether/runner.env`) and
restart it (`systemctl --user restart tether-runner`); it then writes
`~/.local/state/tether/runners/<id>.json`, which is how the app finds it. The app never edits
`runner.env` or restarts that runner for you; only the guided steps of a
[move to one runner](#moving-a-host-to-one-runner) do, each after your confirm and Enter. Setup then
asks once:

- **Use the runner already on <host>** (recommended): nothing is installed. The app writes one file,
  `desktop-<instance>.json` (mode 600), in the runner's `upstreams.d` folder (it checks that the
  folder is yours, mode 700, not a link), and tunnels to its own socket,
  `~/.tether/run/<instance>.sock`. The Mac sees the runner under its own id, the same sessions as
  the web app. **Every app connected to a runner gets full owner rights on it**, so only join
  runners you own. The host's page has no Update runner (update it on the host), says which other
  apps use it ("Also used by"), and **Remove** deletes only the app's file and socket: the runner,
  its service and its sessions keep running.
- **Install a separate runner**: as above (`tether-desktop-runner`). Both runners see the same
  harness sessions; don't work in one session from both apps at once.

A runner that is too old, or wasn't started with `TETHER_UPSTREAMS_DIR`, can't be joined: setup says
what to do there (update it, add the variable, restart it), or install a separate runner. A host the
app set up itself offers **Switch to the runner already on this host** once a joinable runner is
there: the app's own runner stops and its service is removed; its files in `~/.tether` (settings,
keys, data) stay. The whole move, step by step: [Moving a host to one runner](#moving-a-host-to-one-runner).

**Sessions on different computers can message each other** while the app is open, once you turn
it on: it's opt-in and off by default, per computer. In Settings → Runners, each runner's "Agents on
other computers can" is **Nothing** until you pick **Message existing sessions** (`tether_sessions`
lists its sessions as `<id>@<runner>`, and `tether_send`/`tether_ask` reach them) or **Start sessions
here, ask me first** (also `tether_start` with `computer`, each start approved by you; the Mac starts
sessions on its own hosts without asking, unless that host is at Nothing). An agent that tries to
reach a computer where it's off is told so, and where to turn it on.

**Build and test:**

```sh
cd desktop && npm ci
npm test                                     # node --test test/*.test.cjs
node scripts/package.mjs                     # this machine's platform → desktop/out/Tether-<platform>-<arch>/
node scripts/package.mjs darwin-arm64        # a Mac build (also from Linux: unsigned)
xvfb-run -a node smoke/smoke.mjs             # the packaged app with a fake harness (Linux)
docker build --network host -t tether-desktop-test-host:24.04 test/ssh-host
xvfb-run -a node test/ssh-e2e.mjs            # SSH hosts against a throwaway Docker host
xvfb-run -a node test/ssh-e2e.mjs --guest    # that host running a stand-in cloud runner: legacy, join, both apps, Remove
```

`package.mjs` builds `web/`, a runtime with a pinned Bun (`scripts/bun-release.json`) and the
server and runner, then `electron-forge package`. A Mac build made on a Mac is signed ad hoc; one
made on Linux needs `xattr -cr Tether.app && codesign --force --deep -s - Tether.app` on the Mac.
There's no Developer ID signing or notarization yet. `smoke/mac-real.mjs`, `smoke/mac-host.mjs` and
`smoke/mac-peers.mjs` drive the packaged app on a real Mac (real harnesses, a real SSH host, sessions
across computers).

### Sign in with Foliation

Optional. It's in Settings → Foliation, in the Mac app only. Signed in, the Mac app also shows your
Foliation web app's computers. It can put **This Mac** on the web app, so you can use it from a
browser and your phone, and it can reach your hosts through the web app with SSH as the fallback.
Who may use the Mac app itself doesn't change: the local server never checks a Foliation identity.
SPEC §3a has the details.

**Signing in.** Enter your web app's address (like `https://tether--yourorg.foliation.dev`) and
click **Sign in with Foliation**. Then click **Open Foliation** and enter the code the page shows.
- **With an address, Tether asks for a login scoped to that web app** (Foliation's app-scoped
  sign-in). Foliation's page asks "Allow Tether on <app>?", and only an owner of the web app or an
  admin of its organization can approve it. The login can read that app, make app tokens for it,
  change who may get them, and add or remove its `runner-*` service tokens (your computers), and
  nothing else. If Foliation answers with a full login instead (a Foliation without app-scoped
  sign-in), Tether revokes it at once and doesn't keep it.
- **Leave the address empty for a full login** (anything your account can do, in every org). Tether
  then finds the web app itself: apps named
  `tether`, and you pick one if there are several.
- The page always says which kind of login Tether holds.
- The login is encrypted with the Keychain in the app's data folder. It is never in `fol`'s config,
  and the window never sees a token.
- If the web app's app tokens are off, the page offers **Turn on for owners**, after a confirm.
- `TETHER_FOLIATION_URL` points the app at another Foliation (https, or http to this computer for a
  fake one).

**Use this Mac from the web app and your phone.** This toggle turns on when you confirm the checklist
after signing in with This Mac ticked (below), or when you turn it on yourself. Nothing joins at
sign-in.
- This Mac then appears in the web app under its own name, as `runner-mac-<name>`. It stays there
  for as long as its runner runs, including after you quit with **Keep running in background**. In
  the Mac app it is still **Local**.
- The toggle says what that means: "Anyone who owns <app> on Foliation can run agents and shell
  commands on this Mac from the web."
- Tether makes the Mac a Foliation service token (one of the web app's 20) and renews it by itself.
  Turning the toggle off removes the token.
- If someone revokes the token in Foliation, the page says so. **Reconnect** makes a new one; Tether
  never does that without your click.
- A Mac whose runner was started by an older Tether joins at the runner's next restart, which is
  Tether's next update.

**Your computers.** Right after you sign in, a checklist, **Your computers on Foliation**, lists
This Mac and your hosts.
- This Mac is ticked by default. It joins the web app only when you click **Use Foliation for the
  ticked** with it ticked. Untick it to keep it off.
- **Not now** (or closing the checklist) changes nothing: This Mac stays off the web app. Settings →
  Foliation then says "not picked yet", with the toggle off and **Pick computers for Foliation…**.
- Ticked: a host that joined a runner the web app already has
  ([guest mode](#desktop-app), above). Nothing changes on such a host.
- Unticked, with what moving it involves: a host where Tether installed its own runner.
- No host moves until you click **Use Foliation for the ticked**. Every other host stays on SSH, and
  you can move it later from its page or from Settings → Foliation.
- Once you are signed in, each host's page has **Connect through**: Foliation (SSH if Foliation is down), Foliation
  only, or SSH only.
- A host set to Foliation (SSH if Foliation is down) connects over SSH when the web app hasn't listed
  it for 30 seconds. It goes back once the web app has listed it for 2 minutes straight. Foliation
  only never uses SSH.
- To move, a host must be connected over SSH at that moment: a joined host's runner has to confirm
  it is the one on the web app, and Tether makes the changes on its own hosts over SSH.
- The web app's other runners show by themselves, and their notifications come as Mac notifications.
  **Hide from this Mac** (right-click in the sidebar, or Home's card) hides one.

**Move to Foliation for a host where Tether installed its own runner.** Start it from the host's
page, or tick the host in the checklist.
1. Its runner must be this app's version. If not, use **Update runner** first.
2. If the runner doesn't take more than one app yet, Tether restarts it with `TETHER_UPSTREAMS_DIR=1`
   in `~/.tether/runner.env`, and only when nothing runs there.
3. Tether makes a Foliation service token named after the runner id (one of the web app's 20). A host
   whose id starts with `runner-mac-` (a name the web app keeps for your Mac) first gets
   `runner-host-mac-…`, and one longer than Foliation's 40 characters is cut short. Either way,
   links to its old sessions stop working.
4. Tether puts the token in `~/.tether/config/upstreams.d/cloud.json` on the host (mode 600).
5. Once the web app lists the host, its SSH connection ends.

Its sessions and settings stay where they are: it is the same runner. **Take off the web app** on its
page removes that file and revokes the token, and so does Remove.

A host that runs **both** the web app's `tether-runner` and Tether's own runner moves only by the
steps of [Moving a host to one runner](#moving-a-host-to-one-runner). Its page guides you through them. The steps that run on the host each run in a terminal there, with
the script shown, only after you confirm the step on the page and press Enter in that terminal.
Tether never runs them by itself.

**Sign out.** With This Mac on the web app, it asks **Also take this Mac off the web app** (ticked).
- Ticked: Tether removes the Mac's token first. Then it revokes the login in Foliation and deletes it
  here.
- Ticked or not, the next sign-in asks about This Mac again, unless it stayed on the web app.
- Every host goes back to SSH with its own Always connect. A host you moved with its own token stays
  on the web app, and the confirm names it. Its page then says **This host is still on the web app**,
  with **Take off the web app** and **Sign in**. Take off works while signed out: Tether removes the
  host's `cloud.json` over SSH, so the host leaves the web app. Revoking its token needs a sign-in, so
  the token stays valid until your next sign-in revokes it, or until you revoke it in Foliation. The
  page says so. **Remove** also takes the host off.
- Runners you only see through the web app leave this window.
- Unticked: the Mac stays on the web app, and the signed-out page offers **Take this Mac off the web
  app**.
- Signing out offline forgets the login here, but it stays in Foliation's CLI sessions until it runs
  out. You can revoke it there.
- If the login ends without Sign out (revoked in Foliation, or past its 90 days), the page says "Your sign-in ended"
  and why. The Mac stays on the web app, and
  hosts set to Foliation (SSH if Foliation is down) use SSH.

## Moving a host to one runner

For a host that runs both the web app's runner (`tether-runner`, from `~/tether-prod`) and a runner
the Mac app installed there (`tether-desktop-runner`, in `~/.tether`). These are your steps: Tether
runs none of them by itself. The host's page in the Mac app guides you through steps 1–6: step 1 is
a check of what runs there, step 5 is its Switch button, and steps 2, 3, 4 and 6 (the dry run, then
the merge) each run in a terminal on the host only after you confirm the step on the page and press
Enter in that terminal. Step 7 stays by hand. Otherwise the Mac app never updates or restarts
`tether-runner`.

1. **Before.** Let the desktop runner's work finish: no running turns, nothing queued or scheduled
   there. End the agents' TUIs in its terminals (they are on its own tmux socket and don't move).
2. **Stop the cloud runner first**, so its code and packages never change under a running runner,
   then back up both runners' folders while it is stopped:

   ```sh
   systemctl --user stop tether-runner
   git -C ~/tether-prod rev-parse HEAD   # note it: the commit to go back to
   grep -E '^TETHER_(CONFIG|DATA)_DIR=' ~/.config/tether/runner.env   # its folders, if set there
   cp -a ~/.tether ~/.tether.bak-$(date +%s)
   cp -a ~/.config/tether ~/.config/tether.bak-$(date +%s)   # and the same for each folder the grep printed
   ```

   The cloud runner's folders are `~/.config/tether` unless its `runner.env` sets
   `TETHER_CONFIG_DIR` or `TETHER_DATA_DIR`; copy each, data folder included. The web app shows the
   host offline until step 4; the Mac app's own runner is unaffected.
3. **Update `tether-prod` and let it take more than one app**, with it stopped:

   ```sh
   git -C ~/tether-prod fetch origin && git -C ~/tether-prod checkout --detach origin/main
   (cd ~/tether-prod/runner && bun install)
   ```

   Then add `TETHER_UPSTREAMS_DIR=1` to its `runner.env` (the unit's `EnvironmentFile`, usually
   `~/.config/tether/runner.env`).
4. **Start it and check its log:** `systemctl --user start tether-runner`. In
   `journalctl --user -u tether-runner -n 30`, look for `upstreams: cloud (…); more from
   …/upstreams.d`, and note the folders in its `config in …, data in …` line for step 6.
   `~/.local/state/tether/runners/<its id>.json` now exists. The web app works as before. If it
   doesn't start, go back (below) before touching the Mac app.
5. **Switch in the Mac app:** the host's page → **Check again** → **Switch to the runner already on
   this host…**, and confirm. The app connects to that runner first; only then does it stop its own
   runner and remove its service. The old runner's files in `~/.tether` stay.
6. **Merge the old runner's state** (session names, pins, archive, unread marks, notices, API costs,
   short links) into the cloud runner, with the cloud runner stopped for a minute (it rewrites its
   `runner.json`):

   ```sh
   systemctl --user stop tether-runner
   # a dry run: prints every decision and changes nothing
   bun ~/tether-prod/runner/scripts/merge-runner-state.ts
   bun ~/tether-prod/runner/scripts/merge-runner-state.ts --apply
   systemctl --user start tether-runner
   ```

   The defaults are `--from ~/.tether/config --from-data ~/.tether/data`, and the cloud runner's
   folders as its `runner.env` sets them (`TETHER_CONFIG_DIR`, `TETHER_DATA_DIR` in
   `~/.config/tether/runner.env`; `~/.config/tether` when it sets none). The dry run's first lines
   say which folders it took; if they aren't the ones in the runner's `config in …, data in …` log
   line, give `--into <config folder> --into-data <data folder>`. It refuses while a runner runs on
   these folders (its process, or its service when the folders are that service's), and again
   right before its first write. Each merged file is first loaded with the runner's
   own readers; one that wouldn't load (say, more Azure keys than a runner reads) refuses the
   merge, or the part that can't go is left out and listed. `--apply` first copies the cloud
   runner's folders to `<config folder>.bak-merge-<time>` (the dry run says how big that is; it
   refuses without the room), reads the copy back, and prints how to put it back; it never changes
   `~/.tether`. Codex threads' records (`codex-threads.json`) the cloud runner lacks are copied by
   thread id. Sessions the cloud runner already has keep its settings. Queued messages come held
   (resume them in the session); the old runner's open approvals are dropped and listed, and a
   fallback's "continue at reset" isn't carried over. API keys and Claude accounts are listed by
   name, not copied: enter them again in Settings, or add `--credentials` to copy the ones the
   cloud runner doesn't have.
7. **Later, if you like:** `merge-runner-state.ts --remove-old` (a dry run), then
   `--remove-old --apply`, removes the old runner's state from `~/.tether/config` and
   `~/.tether/data`. It checks that they hold only that runner's files, that the merge ran from
   them, that nothing there changed since the merge (else: merge again first), and that nothing
   the merge left out is still there: a session or fallback preset, attachment, cost report or
   short link the cloud runner has its own other one of (the merge lists them; move a file out
   yourself, or delete the entry from the old `runner.json` and merge again). It makes and
   verifies a backup (`~/.tether/config.bak-old-<time>`, beside the old config folder) first.
   Stored keys, Claude accounts and private Codex/OpenCode hosts stay unless you add
   `--credentials` (which needs a merge with `--credentials`, and refuses while one the cloud
   runner has otherwise, or a private host, is there). Moved sessions' history
   (`~/.tether/config/modules/move`: the agents of sessions moved there were told that path), the
   turn checkpoints' index (`modules/git/checkpoints`) and `codex-threads.json` always stay where
   they are. Under `modules/` only the files each module writes there go; anything else there, or a
   session whose folder or worktree is inside the old folders, stops it. The cloud runner may keep
   running for this step.

To go back, in this order:

1. Remove the host in the Mac app (only its file and socket go).
2. Stop the cloud runner: `systemctl --user stop tether-runner`.

   **Optional, and only right after a merge that went wrong, before using the cloud runner:** put
   its folders back from the merge's backup (the folder `--apply` printed,
   `<config folder>.bak-merge-<time>`: it holds `config/`, `data/` when the data folder is a
   separate one, and `manifest.json`). This reverts everything in the cloud runner's folders to
   just before the merge: whatever it saved since is lost (its sessions' settings, queues, API
   costs, keys entered since, refreshed Claude account sign-ins). Going back doesn't need it
   otherwise: the merged sessions just stay in the cloud runner. `--apply` prints these lines with
   your folders filled in, and so does a merge that fails; they are one `&&` chain, so a step that
   fails stops the rest:

   ```sh
   B=~/.config/tether.bak-merge-<time>          # the merge's backup
   mv <config folder> <config folder>.after-merge &&
   cp -a "$B/config" <config folder>
   # only if "$B/data" exists:
   mv <data folder> <data folder>.after-merge &&
   cp -a "$B/data" <data folder>
   # only if the merge created the data folder (it said "… isn't there yet: the merge creates it"):
   mv <data folder> <data folder>.after-merge
   ```

3. Take `TETHER_UPSTREAMS_DIR=1` out of `runner.env`. If you want the old code back:
   `git -C ~/tether-prod checkout --detach <the commit from step 2>`, then
   `(cd ~/tether-prod/runner && bun install)`.
4. `systemctl --user start tether-runner`, and add the host again in the Mac app with **Install a
   separate runner**.

## Architecture

The **runner** owns everything live: harness processes, the queue, requests, terminals and
modules. The **server** is a stateless relay, so redeploying it never interrupts an agent. Runners
dial out, so your machines need no inbound port. SPEC §3 has the details.

| Dir | What |
|---|---|
| `shared/` | The wire protocol (`protocol.ts`), transcript model (`transcript.ts`), and helpers used by all three: credentials, costs, move, fork, side chats, commands, plan, sync |
| `server/` | Bun relay on Foliation: identity, RPC forwarding, session subscriptions, summary broadcast, terminal routing (`relay.ts`), Web Push keys (`push.ts`) |
| `runner/` | Bun runner. `src/core/`: connection, event bus, ops and the session core (`sessions.ts`, `live.ts`, `queue.ts`, `requests.ts`, `transcript.ts`). `src/adapters/claude/` (Agent SDK), `src/adapters/codex/` (app-server daemon, private hosts for API sources), `src/adapters/antigravity/` (`agy acp`) and `src/adapters/acp/` (a generic Agent Client Protocol client). `src/terminal/`: PTY and tmux. `src/modules/`: `peers` (session-to-session tools, across computers in the Mac app), `links` (short links to sessions), `push` (Web Push and the Mac app's notifications), `search` (transcript search), `usage`, `git`, `checkpoints`, `files`, `worktrees`, `move`, `fork`, `sideChats`, `updates` |
| `web/` | React + Vite + Astryx UI, shared by the web app and the Mac app (`localMode.ts`, `desktop.ts` hide or show what's local-only) |
| `desktop/` | The Mac app: Electron main process (`electron/`: local server, the Local runner's service, SSH hosts, quit flow, notifications), runtime entry points, packaging and smoke tests |
| `scripts/` | End-to-end checks, a fake runner, probes |
| `docs/` | `acceptance/` manual checks per phase and feature, `notes/`, [`ISSUES.md`](docs/ISSUES.md) backlog |

## Setup (web app)

For the web app's runner and for development. The Mac app needs none of this: see
[Run the Mac app](#run-the-mac-app).

You need [Bun](https://bun.sh), `tmux` (for terminals), and any of `claude`, `codex` and `agy`
(Antigravity's CLI) installed and logged in on the runner's machine. Install dependencies per package:

```sh
for p in shared server runner web; do (cd $p && bun install); done
```

## Configuration

Runner (`runner.env` in production, or the shell in dev):

| Variable | Default | |
|---|---|---|
| `TETHER_URL` | required | the app's base URL |
| `TETHER_TOKEN` | required | the runner's service token |
| `TETHER_DEV` | | `1`: fall back to `http://localhost:8790` and token `dev` when the two above are unset |
| `TETHER_URL_FILE` | | instead of the two above (the desktop app): a JSON file read before every dial, `{"url": "http://127.0.0.1:<port>", "token": "…"}` or `{"socket": "/abs/path/app.sock", "token": "…"}`. Missing or broken: the runner keeps retrying, never exits |
| `TETHER_DESKTOP_RUNNER` | | `1` (implied by `TETHER_URL_FILE`): a runner the desktop app starts. It refuses to start unless it has its own `TETHER_CONFIG_DIR` and `TETHER_DATA_DIR` (not `~/.config/tether`), its own `TETHER_TMUX_SOCKET` (not `tether`), a private `TMUX_TMPDIR` (owned by you, mode 0700, made when missing; not `/tmp`) and `TETHER_RUNNER_ID`. Codex's daemon (`CODEX_DAEMON_SOCKET`, by default `~/.codex`'s) stays shared with other runners on purpose |
| `TETHER_RUNNER_ID` | | fixes the runner's id (written to `runner.json`), e.g. to match a `runner-<name>` token |
| `TETHER_DEFAULT_NAME` | | a name an app wrote into `runner.json` itself (the desktop app's `Local`): not counted as typed, so a cloud upstream file's `name` shows on that server |
| `TETHER_CONFIG_DIR` | `~/.config/tether` | where `runner.json` (mode 600), prefs, notices and module data live |
| `TETHER_DATA_DIR` | `TETHER_CONFIG_DIR` | stored keys and private Codex hosts (keep the path short: it holds a Unix socket) |
| `CLAUDE_BIN`, `CODEX_BIN`, `AGY_BIN` | `claude`, `codex`, `agy` | harness binaries, if not on `PATH` |
| `AGY_HOME` | `~/.gemini/antigravity-cli` | Antigravity's store, if elsewhere |
| `TETHER_TMUX_SOCKET` | `tether` | the tmux socket terminals use (`tmux -L <socket>`). Give a dev runner its own |
| `TMUX_TMPDIR` | `/tmp` | tmux's own: where the socket's folder is. A second runner on one machine gets a private one too, so it never adopts the other's terminals |
| `TETHER_FAKE_HARNESS` | | `1`, with `TETHER_DEV=1` or as a desktop runner only (refused otherwise): a scripted harness under Claude Code's id instead of real ones (tests, the desktop app's smoke test); its sessions are kept under `TETHER_DATA_DIR`. A message saying "slow" works for `TETHER_FAKE_SLOW_MS` (60 s) |
| `TETHER_HIDE_PROJECTS` | | folders to leave out of the session lists |
| `TETHER_PEERS` | | `0` turns off session-to-session messaging |
| `TETHER_UPSTREAMS_DIR` | | opt-in: also serve the servers named in this folder (absolute path; `1` for `TETHER_CONFIG_DIR/upstreams.d`; unset or `0`: none, the runner serves its one server as always). One `<name>.json` each (name of `a-z0-9-`), in `TETHER_URL_FILE`'s format plus optional `"kind"` (`cloud` or `desktop`) and `"label"`, and for a `cloud` file with a `url`, optional `"runnerId"` (`runner-` and 1–40 of `a-z0-9-`, not `runner-local`; `runner-mac-*` only on the Mac app's own runner, whose id is `runner-local`; a bad one refuses the file) and `"name"`: what that server knows this runner by (hello, ping, push), a typed name still winning; mode 600, yours, not a link. Made with mode 700 when missing (and closed to 700 when it is yours and open to others; never your home folder itself), read again every 5 s: a new file connects, a removed one disconnects, no restart. A file for the same server as the runner's own or another file is refused. `stopAll`/`resumeAll` are only taken from the runner's own server. Every server here gets the same rights as the runner's own, its owners included, so only put files here for servers you trust. With it the runner also writes `~/.local/state/tether/runners/<runnerId>.json` (no secrets) so the desktop app can find it |
| `TETHER_UPSTREAMS_MAX` | 8 | the most servers from that folder; more are refused with a log line |
| `TETHER_DISCOVERY_DIR` | `~/.local/state/tether/runners` | where that discovery file goes (tests, dev runners) |
| `TETHER_MAX_LIVE_SESSIONS` | no limit | the most sessions kept live at once; one more is refused with a clear error. Subagents and restart rejoins don't count. For shared hosts |

On first start the runner writes `runner.json` with a generated `runnerId`. Set `"name"` there to
change its label (the default is the hostname). Never copy a `runner.json` between machines,
because two runners with one id replace each other. A runner with a `runner-<name>` token must set
its `runnerId` itself (see Production, step 2).

Server:

| Variable | |
|---|---|
| `FOLIATION_ISSUER` | Set by Foliation in production. Without it the server runs in dev mode |
| `TETHER_VAPID_PUBLIC_KEY`, `TETHER_VAPID_PRIVATE_KEY` | Web Push key pair (`bun server/scripts/vapid-keys.ts` makes one). Without them push is off |
| `TETHER_PUSH_SUBJECT` | VAPID contact (an https URL or `mailto:`) |
| `TETHER_ALLOWED_ORIGINS` | comma-separated extra origins allowed to open browser sockets. By default only the app's own host can |
| `TETHER_DEV_RUNNER_TOKEN` | dev mode: the runner token (default `dev`) |
| `TETHER_DEV_PICTURE` | dev mode: a profile picture URL for the fake owner (default none), to try the account avatar |
| `TETHER_LOCAL` | `1`: local mode, the desktop app's server (no Foliation, never dev mode). Needs `PORT` (fixed), `TETHER_LOCAL_KEY` (the per-launch browser key, sent as the `tether_local_key` cookie) and `TETHER_LOCAL_TOKENS` (`runner-tokens.json`, mode 600: `{"app": "…", "runner-<name>": "…"}`, read again when it changes; a runner token may be named after any runner id (letters, digits, `.`, `_`, `-`, starting with a letter or digit), e.g. an existing runner's `instance-…` id, except `app` and `runner`, and claims only that id or `<id>:<anything>`). Answers only `127.0.0.1:<port>`/`localhost:<port>` with exactly that Origin, and serves `TETHER_WEB_DIR` (default `web/dist`). `TETHER_LOCAL_SOCKET`: also a Unix socket for runners only (SSH tunnels). `TETHER_LOCAL_CLOUD`: an absolute path to a Foliation sign-in file (`{"url": "https://<web app>", "token": "fol_uat_…", "expiresAt": …}`, mode 600), with which the window also shows the web app's runners (SPEC §3a, cloud bridge) |
| `TETHER_PEER_LINKS` | the web app: `1` forwards peer frames between one person's runners (sessions reaching sessions on other computers, SPEC §9a). **Off by default** (opt in): unset or `0` forwards nothing. Any other value refuses to start. Local mode (the Mac app) always forwards them; each runner's own "Agents on other computers can" setting still applies |
| `TETHER_RUNNER_OWNERS` | several tenants on one app: JSON `{"runner-<name>": ["email or user id", …]}`. Each person sees and drives only the runners of tokens listing them, and listed people may sign in with any app role. Unset: every app owner sees every runner. See [docs/multi-tenant-test-plan.md](docs/multi-tenant-test-plan.md) |

## Development (web app)

Run three processes, each in its own terminal. The ports and config directory keep the dev stack
apart from a production runner on the same machine.

```sh
(cd server && bun --watch src/index.ts)                   # :8790, dev mode

mkdir -p ~/.local/share/tether-dev && echo '{"runnerId":"tether-dev","name":"tether-dev"}' > ~/.local/share/tether-dev/runner.json
(cd runner && TETHER_URL=http://localhost:8790 TETHER_TOKEN=dev \
  TETHER_CONFIG_DIR=~/.local/share/tether-dev TETHER_TMUX_SOCKET=tether-dev bun src/index.ts)

(cd web && bunx vite)                                      # http://127.0.0.1:5180
```

In dev mode the server listens on loopback only and answers only requests addressed to
`localhost`/`127.0.0.1`. It treats every browser as the owner, and runners authenticate with
`Authorization: Bearer dev`. Set `TETHER_URL` and `TETHER_TOKEN` explicitly for a dev runner,
because your shell may carry production values. For UI work without a model,
`scripts/fake-runner.ts` serves canned sessions.

## Production and deploys

1. **App.** The Foliation app is defined in `foliation.json`, and `.folignore` leaves out `runner/`
   and `docs/`. The backend's build context is the repository root, not `server/`, because the
   server imports `shared/` at runtime. Its dependencies install from `server/`. The app's owners
   see every runner. People the app is shared with in Foliation see only the runners an owner
   shares with them in Settings → Runners, to drive or only view (SPEC §3, "Sharing runners"),
   because a runner runs commands on its owner's machine. The app deploys from `main`,
   so merging a PR deploys the web app and server.
2. **Runner token.** Create an app service token named `runner` or `runner-<name>`, e.g.
   `fol tokens create tether --service runner --role editor`. The token's name limits which
   runner ids it may connect as, so one token can never take over another's runner (and the
   rpcs, API keys among them, that go to it):
   - a token named `runner-<name>` may use the id `runner-<name>` or `runner-<name>:<anything>`.
     A generated id isn't one of those, so put `"runnerId": "runner-<name>"` (or
     `"runner-<name>:<machine>"` for several machines) in `runner.json` before the first start;
   - the token named exactly `runner` may use `runner`, `runner:<anything>`, or any id that
     doesn't start with `runner-`, so existing runners with generated ids keep working.

   The server refuses any other id. The runner then logs the server's reason, which names the ids
   its token may use, and retries every 5 minutes.
3. **Runner.** Run the runner as a systemd user unit, `tether-runner.service`, from a checkout of
   its own that is pinned to `origin/main` (for example `~/tether-prod`), not from a working
   checkout you edit. The unit uses:
   - `WorkingDirectory=%h/tether-prod/runner` and `ExecStart=<bun> src/index.ts`
   - `EnvironmentFile=%h/.config/tether/runner.env`, which holds `TETHER_URL` and `TETHER_TOKEN`
   - `Environment=TETHER_CONFIG_DIR=...` if you keep runner data somewhere other than the default
   - `Restart=always` and `KillMode=mixed`

   The tmux server and the Codex daemon start in systemd scopes of their own, so stopping the unit
   leaves terminals and Codex running. A restarted runner picks them back up.

Updating the runner after a merge:

```sh
git -C ~/tether-prod fetch origin && git -C ~/tether-prod checkout --detach origin/main
(cd ~/tether-prod/runner && bun install)    # when dependencies changed
systemctl --user restart tether-runner
```

A restart stops running turns and continues them when the runner is back. Open requests and queued
messages survive it.

## Testing

Unit tests and type checks, per package:

```sh
for p in shared server runner web; do (cd $p && bun test && bunx tsc -p .); done
(cd desktop && npm test)
```

The runner's suite takes a few minutes; write its output to a file rather than piping it into `head`.

End-to-end checks are in `scripts/`. Most run against the dev stack and drive real harnesses on cheap
models (Claude on Haiku, Codex on its cheapest model) with Playwright at desktop and phone sizes.
Each script's header says what it needs:

- `e2e-p0.mjs` through `e2e-p5b.mjs`: one per phase
- `e2e-plan.mjs`: plan review
- `e2e-move.mjs`: change session harness
- `e2e-keys.mjs`: the credentials and billing UI
- `e2e-cost.ts`: API cost accounting against a fake API, with no model
- `e2e-azure-policy.mjs`: Settings, Azure: named keys, a Chat Completions deployment and the Anthropic block, against a fake Azure
- `e2e-claude-azure.mjs`: Claude Code through the real `claude` on Azure Chat Completions and Responses deployments (a fake Azure): tool calls, a deployment switch, gitDraft and a spoofed Claude answer stopped
- `antigravity-accept.ts`: Antigravity through the real `agy` and Tether's own session core and terminal control, no browser
- `antigravity-modules-accept.ts`: Antigravity's subagents, plan review, fork, side chats, move and Tether's tools, through the real runner and `agy`

`smoke-p1.ts` is the scripted-browser smoke test. The `check-*.sh` scripts verify the systemd scope
behaviour. Manual acceptance checks are in [`docs/acceptance/`](docs/acceptance/), one file per phase
or feature.
