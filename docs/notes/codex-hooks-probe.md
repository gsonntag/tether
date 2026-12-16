# Codex hooks probe: can Tether get a true `before` point for Codex calls?

Probed 2026-12-16 on codex-cli 0.177.4 (Linux arm64), for the finer rollback (SPEC §10 Checkpoints,
"Steps"). Codex steps are after-only today (decision 9: `point: "afterPrevious"`). Nothing here is
merged; this note is the input for that decision.

## How it was probed

- A throwaway `CODEX_HOME` (`~/.cache/tether-r3-codexhome`, outside `/tmp` because Codex refuses
  helper aliases under the temp dir), never `~/.codex`.
- No model account at all. `config.toml` points Codex at a local scripted Responses endpoint
  (`model_provider = "fake"`, `wire_api = "responses"`, `base_url = http://127.0.0.1:…/v1`). It answers
  each request with the next call of a script: `exec_command`, a freeform `apply_patch`, an
  `apply_patch` heredoc through `exec_command`, two `exec_command` calls in one response, or a
  code-mode `exec` script (`await tools.apply_patch(…); await tools.exec_command(…)`). The tool set
  Codex offers depends on the model slug: `gpt-5.5` gets the freeform `apply_patch` tool, `gpt-6-luna`
  gets code mode (one `exec` JS tool, the others nested in it), unknown slugs get `exec_command` only.
  So the calls are exactly the shapes real models make, without spending anything and without copying
  the person's ChatGPT login into a second home (its refresh token rotates; a copy could sign out the
  real one).
- The hook: a `command` hook that writes its stdin and timestamps to a folder, sleeps N seconds, and
  prints nothing.
- Driven both through `codex exec --json` and through `codex app-server` over stdio (`initialize`,
  `thread/start` with `config`, `hooks/list`, `turn/start`), as Tether's driver does.

The scripts are in `/tmp/tether-checks/r3/codex-probe/` (fake.ts, as.ts, hook.sh, run.sh, asrun.sh).
No real model run was needed: the hook machinery is all local to Codex and the scripted endpoint
drives it through the same paths.

## Findings

### 1. Where hooks come from, and trust

- Hooks are configured Claude-Code style under `hooks` in any config layer:
  ```toml
  [[hooks.PreToolUse]]
  matcher = ".*"
  [[hooks.PreToolUse.hooks]]
  type = "command"
  command = "…"
  timeout = 30
  ```
  `hooks/list` reports each with `source` (`user` for `$CODEX_HOME/config.toml`, `project` for
  `<repo>/.codex/config.toml`, `sessionFlags` for per-thread `config` overrides), a `key` such as
  `/<session-flags>/config.toml:pre_tool_use:0:0`, a `currentHash` (sha256 of the handler), and a
  `trustStatus`. A `hooks.json` in `CODEX_HOME` isn't read.
- **Untrusted hooks don't run, silently**: per-home (`user`) and per-thread (`sessionFlags`) hooks
  both came up `untrusted`, and neither ran, in `codex exec` or the app-server. No prompt, no
  warning item.
- **Per thread, injected by the app-server: yes.** `thread/start { config: { "hooks.PreToolUse":
  […], "hooks.PostToolUse": […] } }` adds them as `sessionFlags` hooks for that thread only (the same
  mechanism Tether already uses for `mcp_servers.<name>`).
- **`bypass_hook_trust: true`** in the thread's `config` (or `codex exec
  --dangerously-bypass-hook-trust`) makes them run, but it is **global for that thread**: in the same
  run an untrusted hook in the person's `config.toml` *and one in the repo's `.codex/config.toml`* ran
  too. A cloned repo's hooks would then run unreviewed in every Tether Codex session. Not acceptable.
- **Trusting just Tether's own hook works, per thread, without writing anything**: putting the trust
  record beside the hook in the same `thread/start` config
  ```json
  { "hooks": { "PreToolUse": [ … ], "PostToolUse": [ … ],
               "state": { "/<session-flags>/config.toml:pre_tool_use:0:0": { "trusted_hash": "sha256:…" } } } }
  ```
  made exactly that hook `trusted` and it ran; the PostToolUse one beside it without a record stayed
  `untrusted` and didn't; nothing in `CODEX_HOME` changed. The same record in `config.toml`
  (`[hooks.state."<key>"] trusted_hash = …`, what the TUI's own trust flow writes) works too. The hash
  is of the handler (command, timeout, …), so Tether's hook must be byte-stable (a fixed command
  with the socket path and token in it, as the agy hook has) and Tether computes the hash the way
  Codex does, or reads it back once from `hooks/list` (`currentHash`) for a thread and starts with it.
  Caveat: honouring a trust record that comes in the same override as the hook looks like a loophole
  Codex might close; a test pinned to the version must catch that (fallback: after-only points, as now).

### 2. Which calls fire `PreToolUse`, and the call id

| Call (how the model made it) | `tool_name` | `tool_use_id` | Tether's item id (`item/started`) |
|---|---|---|---|
| `exec_command` (shell) | `Bash` | `call_1` (the model's `call_id`) | `commandExecution` `call_1` |
| freeform `apply_patch` tool (`gpt-5.5`) | `apply_patch` | `call_1` | `fileChange` `call_1` |
| `apply_patch` heredoc through `exec_command` | first `Bash` (`call_2`), then `apply_patch` with a UUID id and `parent_tool_use_id: "call_2"` | see left | `fileChange` `call_2` (the outer call's) |
| code mode (`gpt-6-luna`): `tools.apply_patch(…)` / `tools.exec_command(…)` inside `exec` | `apply_patch` / `Bash` | `exec-<uuid>` | `fileChange` / `commandExecution` with the same `exec-<uuid>` |

So `tool_use_id` **is the transcript's item id** in every shape but the intercepted heredoc, where the
item id is `parent_tool_use_id` (the outer `Bash` hook comes first with that id, then the
`apply_patch` one). PostToolUse comes for each with the same id (none for the outer `Bash` of an
intercepted patch). The input also has `session_id` (the thread id), `turn_id`, `cwd`, `tool_input`
(`{command}` for both shell and patch: the patch text), and `permission_mode`.

The app-server sends `hook/started` / `hook/completed` notifications (run id
`pre-tool-use:0:<source>:<tool_use_id>`); Tether's Codex stream ignores methods it doesn't know, so
they wouldn't show, but a driver should drop them explicitly.

### 3. Blocking and timeouts

- **Synchronous, and the tool waits**: a hook sleeping 2 s delayed `item/started` by 2 s every time;
  one sleeping 45 s (`timeout = 120`) held the patch for 45 s.
- **A timeout fails open**: `timeout = 2` with a 6 s sleep: `hook/completed` `status: "failed"`,
  "hook timed out after 2s", the hook process killed, and the patch ran right after. (There is an
  `onFailure: "block"` option; the default lets the call run.)
- **Parallel calls run their hooks in parallel**: two `exec_command` calls in one response started
  both PreToolUse hooks within 1 ms of each other, so overlap detection works as for Claude (the
  checkpoints module's in-flight tracking, keyed by the call id).

## Recommendation

The hook command must always exit 0 (end it with `; exit 0`, as the agy hook ends with `; echo '{}'`): Codex follows Claude Code's hook contract, where a non-zero exit (2 in particular) blocks the tool call, and curl itself exits 2 when it fails to start.


Codex can get true `before` points, the same way Antigravity now does (#240): a per-thread
`PreToolUse` + `PostToolUse` command hook (matcher `^(Bash|apply_patch)$` and MCP tools) whose command
POSTs its stdin with `curl -m 5` to a runner gate socket (`codex-gate.sock`, gateSocket.ts) and
prints nothing, `timeout` ~15 s, injected in `thread/start`'s `config` **together with its own trust
record** (`hooks.state[<key>].trusted_hash`), never `bypass_hook_trust`. The driver maps `session_id`
→ the session (its thread, or a subagent thread it knows), uses `parent_tool_use_id ?? tool_use_id`
as `toolId` and `callId`, ignores the outer `Bash` of an intercepted heredoc patch (its inner
`apply_patch` follows), drops `hook/*` notifications, and keeps today's after-only points as the
fallback when `hooks/list` for the thread doesn't show the hook `trusted` (older Codex, the loophole
closed). Steps then say `point: "before"` like the others.

Before building it: check subagent threads (`spawn_agent`) inherit the thread's session-flag hooks
(not probed), PreToolUse vs. an approval request's order under `on-request` (probed only with
`approvalPolicy: "never"`), the shared app-server daemon (probed with a per-run `app-server`), and
pin the trust-record behaviour with a version-gated test.
