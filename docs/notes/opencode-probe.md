# OpenCode probe (2026-12-07, opencode 1.19.6)

Probed before building the OpenCode adapter, as for Antigravity (`antigravity-plan.md`). Installed
with `npm i -g --prefix ~/.local opencode-ai` (the package links a platform binary,
`lib/node_modules/opencode-ai/bin/opencode.exe`). Every probe ran with isolated XDG dirs under
`/tmp` and a local fake provider (`scripts/fake-chat.ts`, OpenAI-compatible Chat Completions on
plain HTTP), so no real key, account or `~/.config/opencode` was used. Fixtures recorded from
these runs are in `runner/src/adapters/opencode/fixtures/`.

## Isolation and config

| Need | What works |
|---|---|
| Where things live | `opencode debug paths`: data `$XDG_DATA_HOME/opencode` (db, logs, snapshots), config `$XDG_CONFIG_HOME/opencode`, state, cache `$XDG_CACHE_HOME/opencode` (`models.json`: the models.dev catalog) |
| Database | `$XDG_DATA_HOME/opencode/opencode.db` (`opencode db path`); `OPENCODE_DB` overrides it (a relative path is in the data folder). Builds from channels other than latest/beta/prod use `opencode-<channel>.db` (unless `OPENCODE_DISABLE_CHANNEL_DB`) |
| Inline config | `OPENCODE_CONFIG_CONTENT` (JSON) is **merged** over the global and project config (checked with `opencode debug config`: a config file's `mcp.other` and the inline `mcp.tether` both show) |
| No self-update | `OPENCODE_DISABLE_AUTOUPDATE=1` and `"autoupdate": false` |
| Other switches seen in the binary | `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`, `OPENCODE_DISABLE_PROJECT_CONFIG`, `OPENCODE_DISABLE_CLAUDE_CODE{,_PROMPT,_SKILLS}`, `OPENCODE_DISABLE_EXTERNAL_SKILLS`, `OPENCODE_DISABLE_MODELS_FETCH`, `OPENCODE_DISABLE_DEFAULT_PLUGINS`, `OPENCODE_PERMISSION`, `OPENCODE_AUTH_CONTENT`, `OPENCODE_SERVER_PASSWORD`/`_USERNAME`, `OPENCODE_ENABLE_QUESTION_TOOL` |
| Leaks to know about | It reads `~/.claude/skills` (Claude Code compatibility) through `HOME`, whatever the XDG dirs. It tries an npm install in its config dir at start (failed offline after ~2 min, harmless; `run` waited for it once). The built-in `opencode` provider (OpenCode Zen free models) is listed with no auth at all. |
| Custom provider | `provider.<id> = { npm: "@ai-sdk/openai-compatible", options: { baseURL, apiKey }, models: { <id>: { name, limit: { context, output } } } }` worked with no download |

## Store (SQLite, WAL)

Tables (full schema: `fixtures/opencode.db`): `project` (id = first commit hash, or `global` outside
a repo with commits; `worktree`), `session` (`id` `ses_…`, `parent_id` for subagents, `directory`,
`title`, `agent`, `model` JSON `{id, providerID, variant}`, `permission` JSON ruleset, token/cost
totals, `time_created/updated/archived`), `message` (`id` `msg_…`, `session_id`, `data` JSON), `part`
(`id` `prt_…`, `message_id`, `session_id`, `data` JSON), `todo`, `permission` (saved "always" rules),
`event`/`event_sequence` (a sync log), `session_message` (empty: a v2 store not in use yet).
Ids sort by time.

- Message `data`: user `{role, time, agent, model:{providerID, modelID, variant?}}`; assistant
  `{role, parentID, modelID, providerID, agent, mode, cost, tokens:{total,input,output,reasoning,
  cache:{read,write}}, time:{created,completed}, finish, error?}`. A stop is
  `error.name: "MessageAbortedError"`.
- Part `data` types: `text` (`synthetic`/`ignored` for OpenCode's own), `reasoning`, `tool`
  (`tool`, `callID`, `state: {status: pending|running|completed|error, input, output|error, title,
  metadata, time}`), `file`, `agent`, `subtask`, `compaction`, `step-start`, `step-finish`
  (tokens, cost), `snapshot`, `patch`, `retry`.
- Tool names: `bash` (metadata.exit), `read`, `write`, `edit`, `apply_patch`, `glob`, `grep`,
  `list`, `webfetch`, `websearch`, `todowrite`, `task` (metadata.sessionId = the child session),
  `question`, `skill`; MCP tools are `<server>_<tool>` (Tether's: `tether_tether_send`).
- A new session's title is `New session - <ISO time>` until the small model names it; a subagent's
  is `<description> (@<agent> subagent)`; a fork's `<title> (fork #n)`.

## `opencode serve`

- `opencode serve --hostname 127.0.0.1 --port 0` prints `opencode server listening on http://…`.
- Auth: HTTP Basic, user `opencode` (or `OPENCODE_SERVER_USERNAME`), password
  `OPENCODE_SERVER_PASSWORD` from the env; without it every route answers 401 (`/doc` too).
- One server serves every folder: routes take `?directory=<abs path>` and make an instance per folder.
- OpenAPI at `/doc` (480 KB; the routes Tether uses are in `fixtures/openapi-routes.json`). A
  newer `/api/...` surface exists beside the stable one; Tether uses the stable one.

| Route | Use |
|---|---|
| `POST /session` `{title?, parentID?, agent?, model?, permission?}` | new session (a ruleset may be given) |
| `GET/PATCH/DELETE /session/:id` | info; PATCH `{title?, permission?, time.archived?}`: `permission` is **appended** to the session's rules |
| `POST /session/:id/prompt_async` `{parts, model?:{providerID, modelID}, agent?, variant?, system?, tools?, noReply?, messageID?}` | 204 at once; the turn streams on `/event`. Model, agent and variant given here stick to the session |
| `POST /session/:id/abort` | stop; the assistant message ends with `MessageAbortedError` |
| `POST /session/:id/fork` `{messageID?}` | new session with the messages **before** `messageID` (all without it), new ids, title `(fork #n)`, no parent |
| `GET /session/:id/message`, `GET /session/:id/children`, `GET /session/status` (busy sessions only) | history, subagents, what's running |
| `POST /permission/:requestID/reply` `{reply: once|always|reject, message?}` | answer a permission; `reject` without a message ends the turn |
| `POST /question/:requestID/reply` `{answers: string[][]}`, `/reject` | answer the question tool |
| `GET /config/providers` | `{providers:[{id, name, models:{<id>:{name, limit:{context,output}, variants:{<effort>:…}, capabilities}}}], default}` |
| `GET /agent`, `GET /command` | agents (`build`, `plan` primary; `general`, `explore` subagents; hidden `title`, `summary`, `compaction`); commands and skills |
| `GET /event?directory=` | that folder's events (SSE `data: <json>`) |
| `GET /global/event` | every folder's: `data: {directory, project, payload: <event>}`, plus `payload.type: "sync"` duplicates to skip |
| `GET /global/health` | 200 when up |

Events (`fixtures/events-*.jsonl`): `server.connected`; `session.created/updated` (`info`),
`session.status` (`{type: busy|idle|retry}`), `session.idle`, `session.error`, `session.diff`;
`message.updated` (`info`), `message.part.updated` (`part`, whole), `message.part.delta`
(`{messageID, partID, field: "text", delta}`), `message.removed`, `message.part.removed`;
`permission.asked` (`{id, sessionID, permission, patterns, metadata, always, tool:{messageID, callID}}`),
`permission.replied`; `question.asked` (`{id, sessionID, questions:[{question, header, options:
[{label, description}], multiple?}], tool}`), `question.replied`; `todo.updated`; noise
(`plugin.added`, `catalog.updated`, `reference.updated`, `integration.updated`).

Probed behaviour:
- **Permissions.** OpenCode's own default asks almost nothing (bash ran unasked). A session ruleset
  `[{permission:"bash", pattern:"*", action:"ask"}]` made it ask; rules the session adds win over
  the agent's (last match wins).
- **Steering.** A `prompt_async` while busy is queued into the running loop: it's answered right
  after the current step, with no idle in between.
- **Subagents.** `task` creates a child session (`parentID`) at once; its events come on the same
  stream with the child's `sessionID`; the parent's tool part names it in `state.metadata.sessionId`.
- **Questions.** The `question` tool asks over `question.asked` in `serve` (`opencode run` denies it).
- **MCP.** `mcp: { tether: { type: "local", command: [...], environment: {...} } }` starts the
  server per folder instance. Calls carry no session in `_meta` (only `progressToken`). A plugin
  (`plugin: ["file:///…/x.js"]`, an async function returning hooks) gets
  `tool.execute.before(input:{tool, sessionID, callID}, output:{args})`; mutating `output.args`
  in place reaches the MCP server, so the session can be added to the call's arguments where the
  model can't forge it.
- **`opencode attach <url> --session <id> --dir <dir>`** (password from `OPENCODE_SERVER_PASSWORD`)
  shows the session and drives it beside other clients; a prompt typed there runs on the server.
  One Ctrl+C at an empty prompt quits the TUI; the server and its turns go on.

## What Tether does with this

Phase 3 (read-only): discovery, history and subagents straight from `opencode.db`, read-only;
watch = file stamp of db + `-wal`, then a per-session revision from its rows. Phase 4: one shared
`opencode serve` on the person's own config, a random password in a mode-600 runtime file, Tether's
permission modes as appended rulesets (runner/src/adapters/opencode/modes.ts), `opencode attach`
for the terminal. Phase 6: native fork, subagents, Tether's tools through MCP plus the plugin above.
