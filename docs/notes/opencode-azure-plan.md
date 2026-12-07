# Implementation Plan: OpenCode + Claude Code with External Azure Models

This plan adds two major capabilities to Tether while preserving its core principles ([SPEC.md](SPEC.md) §2): a small core with harness-specific capabilities, strict billing isolation (no raw keys in harness/tool environments or logs), read-only discovery, and real-harness verification per phase.

## Architecture Overview

```mermaid
flowchart LR
  subgraph Runner["Tether Runner"]
    Core["SessionCore / LiveControl / CostLedger"]
    Creds["CredentialStore (credentials.json v3)"]
    Policy["Azure Policy Guard (blockAnthropic: default ON)"]

    subgraph Claude["Claude Code Adapter"]
      CDrv["ClaudeDriver (Agent SDK)"]
      CAz["Claude Azure Lease (CLAUDE_CODE_USE_FOUNDRY=1)"]
      CAzGw["Loopback Gateway: Anthropic Messages <-> Azure Responses / Chat"]
    end

    subgraph Codex["Codex Adapter"]
      XHost["Private Host Gateway (Responses API)"]
    end

    subgraph OC["OpenCode Adapter"]
      OCDb["SQLite Read-Only Reader (opencode.db)"]
      OCDaemon["Shared opencode serve (Local Config)"]
      OCPriv["Isolated opencode serve + Gateway (Azure / OpenAI / Anthropic / Bedrock)"]
      OCTerm["opencode attach (Shared Terminal)"]
    end
  end

  Core --> CDrv & OC
  Creds --> Policy
  Policy --> CAzGw & XHost & OCPriv
  CDrv --> CAz --> CAzGw
  CAzGw -->|"api-key / Responses or Chat"| Azure["Azure OpenAI / AI Foundry"]
  XHost -->|"api-key / Responses"| Azure
  OCPriv -->|"Managed Keys"| Azure
```

### Agreed Design Decisions
1. **Claude Code on Azure:** Support **both** Azure OpenAI Responses API (`/openai/v1/responses`, e.g. GPT-5/6) and Chat Completions (`/chat/completions`, e.g. DeepSeek, Kimi, GLM, Llama on Foundry) via a built-in Anthropic Messages ↔ Azure translator in the runner's loopback gateway.
2. **Multiple named Azure keys:** Support naming Azure keys and storing multiple keys on a runner (defaulting all deployments to the primary key when only one exists), so deployments on different Azure resources/regions can each select their own named key and endpoint independently.
3. **Block Anthropic models through Azure (default ON):** Runner-wide across **all harnesses** (Claude Code, Codex, OpenCode), enforced at Settings save, `testAzure`, session start, and gateway request/response inspection.
4. **Per-session independence:** Concurrent sessions on the same runner run in completely isolated processes/leases—e.g. Claude Code on subscription, Claude Code on Anthropic API key, Claude Code on Azure/DeepSeek, Claude Code on Azure/Kimi, Codex on Azure/GPT, and OpenCode can all run simultaneously without interfering with each other or editing user harness configs.
5. **OpenCode integration:** Native `opencode serve` HTTP + SSE server, read-only SQLite discovery (`opencode.db`), and `opencode attach` shared terminal mode (Codex-style).
6. **OpenCode billing sources:** Support both **Tether-managed credentials** (Azure, OpenAI, Anthropic, Bedrock via isolated per-session/per-source server + gateway) and **OpenCode's own local config/auth**.

---

## Phase 1: Azure Multi-API Metadata & "Block Anthropic Models" Policy

Lay the shared foundation so Azure deployments declare their wire API and enforce the Anthropic block policy everywhere before Claude Code or OpenCode consume them.

### Shared Protocol & Policy
- **New [shared/azurePolicy.ts](shared/azurePolicy.ts):**
  - `isAnthropicModelId(value?: string): boolean`: Case-insensitive detector matching Anthropic/Claude identifiers (`claude`, `claude-*`, `anthropic`, `anthropic.*`, `anthropic/*`, standalone `opus`/`sonnet`/`haiku`/`fable` aliases).
  - `isAnthropicEndpoint(endpoint?: string): boolean`: Detects `/anthropic` paths on Azure Foundry URLs.
  - `azureBlockReason(input: { endpoint?: string; deployment?: string; model?: string; responseModel?: string }): string | undefined`: Single canonical check used by config validation, `testAzure`, session launch, and gateways.
- **[shared/credentials.ts](shared/credentials.ts):**
  - Add `AzureWireApi = "responses" | "chat"` (default `"responses"` for backward compatibility with existing v3 `credentials.json`).
  - Add `AzureKeySlot`: `{ id: string; name: string; set: boolean; last4?: string }` (`"default"` for the primary key, UUID for additional named keys).
  - Extend `AzureDeployment` with `api?: AzureWireApi`, optional `keyId?: string` (defaults to `"default"`), and optional per-deployment `endpoint?: string` (for Foundry serverless / cross-region deployments that have their own HTTPS URL).
  - Extend `CredentialSlot` (for `azure`) with `blockAnthropic?: boolean` (absent means `true` — fail closed) and `keys?: AzureKeySlot[]` (retaining `set` / `last4` for the default key so existing callers remain backward-compatible).
  - Extend `SourceOption["deployments"]` items with `api?: AzureWireApi`.
  - Update `HARNESS_KEYS`: add `"azure"` to `claude` (and in Phase 3/5 add `opencode`).
- **[shared/protocol.ts](shared/protocol.ts)** & **[shared/access.ts](shared/access.ts):**
  - Extend `Ops.setAzure.args` to accept `blockAnthropic?: boolean`.
  - Add owner-only ops (registered in `MANAGE_OPS`):
    - `setAzureKey: { args: { id?: string; name: string; key?: string }; result: CredentialStatus }` (create named key, rename an existing key without re-entering the secret, or rotate its secret).
    - `unsetAzureKey: { args: { id: string }; result: CredentialStatus }` (remove/clear a named key).
- **[shared/fallbackChain.ts](shared/fallbackChain.ts):**
  - Generalize `step.source === "azure"` validation to `hasSourceModels(step.source)` so Azure and Bedrock deployments validate consistently across all harnesses.

### Runner Enforcement & Named Key Storage (4-Layer Defense in Depth)
- **[runner/src/credentials.ts](runner/src/credentials.ts):**
  - Persist named Azure keys in `credentials.json` (`azureKeys?: Record<string, { name: string; key: string; revision: string }>` plus optional `azureKeyName?: string` for the `"default"` key in `saved.azure`, keeping full backward compatibility with v1/v2/v3 files and legacy `setCredential("azure", ...)`).
  - Register **every** named Azure key in the in-memory redaction set (`secrets`) on load and save; verify `carriesKey` against all named keys so no secret can be pasted into a key name, endpoint, deployment name, or model field.
  - Add `blockAnthropic?: boolean` (default `true`) to `AzureSettings` and `CredentialSnapshot`.
  - **Layer 1 (Config save):** When `blockAnthropic !== false`, `setAzure` refuses endpoints matching `isAnthropicEndpoint` or deployments whose `name` or `model` matches `isAnthropicModelId`. Loading an existing `credentials.json` on disk never bricks the store; instead, blocked deployments are rejected at snapshot/runtime if the setting is ON (allowing the owner to toggle it ON without losing unrelated rows, or remove flagged rows cleanly).
  - Resolve `d.keyId ?? "default"` in `snapshot("azure", deployment)` (returning `undefined` / clear error naming the missing key if unset). Include the resolved key's `revision`, `keyId`, `blockAnthropic`, `d.api ?? "responses"`, and `d.endpoint ?? null` in `settingsDigest` so rotating or deleting one named key only restarts idle sessions using deployments bound to that key.
  - **Layer 3 (Snapshot / Launch):** `snapshot("azure", deployment)` throws a policy error (`"Anthropic models through Azure are blocked (Settings → Azure)."`) if `blockAnthropic !== false` and the endpoint, deployment name, or configured model matches.
- **[runner/src/core/live.ts](runner/src/core/live.ts):**
  - A runner offers Azure as a source when at least one non-blocked deployment has both a resolved endpoint (deployment or resource) and a set assigned key (default or named).
- **[runner/src/adapters/codex/upstream.ts](runner/src/adapters/codex/upstream.ts)** (extract shared Azure upstream helpers to `runner/src/azure/upstream.ts`):
  - **Layer 2 (`testAzure`):** Enforce policy pre-request; dispatch to `/responses` (`api: "responses"`) or `/chat/completions` (`api: "chat"`); inspect the upstream response's `model` field and fail with `"Blocked: Anthropic model on Azure"` if Azure routes a deployment name to an Anthropic model while `blockAnthropic` is ON.
- **[runner/src/adapters/codex/privateHost.ts](runner/src/adapters/codex/privateHost.ts):**
  - **Layer 4 (Codex runtime gateway):** Pass `TETHER_GATEWAY_BLOCK_ANTHROPIC` (default `"1"`). Reject outbound requests targeting Anthropic paths/models (HTTP 403) and abort SSE/JSON responses if the upstream `response.model` identifies an Anthropic model.
- **[runner/src/core/live.ts](runner/src/core/live.ts):**
  - Filter `sourceModels(harness, "azure")` by:
    1. Excluding blocked deployments when `blockAnthropic !== false`.
    2. For `codex`, including only `api !== "chat"` deployments (Codex only speaks Responses API).

### Web UI
- **[web/src/azureForm.ts](web/src/azureForm.ts)** & **[web/src/components/AzureSettings.tsx](web/src/components/AzureSettings.tsx):**
  - **Named Azure keys section:** Replace the single unnamed `KeySlot` with a named-keys manager showing the primary key (editable name, default `"Default"`, write-only secret input, `Set · ••••1234` status, Save/Rename/Unset) plus an **"Add key"** action to add additional named keys (e.g. `"Foundry East US2"`, `"DeepSeek Serverless"`).
  - Add **"Block Anthropic models through Azure"** checkbox (checked by default) with a brief explanation noting it applies across all harnesses.
  - Add per-row **API** selector (`Responses` / `Chat Completions`), **Key** selector (defaults to the primary key; shown whenever >1 key exists or a row references a named key), and optional per-row endpoint override (for deployments on a different Azure resource/URL).
  - Show inline warning badge on any previously saved Anthropic row if `blockAnthropic` is turned ON.
  - Update copy to reflect Azure serving Codex, Claude Code, and OpenCode.

### Phase 1 Verification
- Unit tests: `shared/azurePolicy.test.ts`, `runner/src/credentials.test.ts`, `runner/src/adapters/codex/privateHost.test.ts`, `runner/src/adapters/codex/upstream.test.ts`, `web/src/azureForm.test.ts`.
- E2E: extend `scripts/e2e-keys.mjs` (`ONLY_AZURE=1`) to verify default-ON Anthropic blocking (UI + save refusal + fake-Azure spoofed `claude-*` response rejection) and `chat` deployment `testAzure`.

---

## Phase 2: Claude Code with External (Non-Anthropic) Azure Models

Run the Claude Code harness against non-Anthropic Azure deployments using a per-session loopback gateway in Tether's runner—mirroring Tether's `claudeBedrockLease` pattern with zero external proxy dependencies.

### Verified Mechanism (Probed on `claude` 2.1.332)
Probing `claude auth status --json` with `CLAUDE_CODE_USE_FOUNDRY=1`, `ANTHROPIC_FOUNDRY_BASE_URL=http://127.0.0.1:<port>`, and `ANTHROPIC_FOUNDRY_API_KEY=<ephemeral-token>` confirmed:
- Reports `"loggedIn": true, "authMethod": "third_party", "apiProvider": "foundry", "analyticsDisabled": true`.
- Never falls back to the user's Claude.ai subscription or `~/.claude` credentials.
- Sends Anthropic Messages API traffic directly to Tether's loopback gateway without exposing the real Azure API key to Claude Code or child shell tools.

### Built-in Anthropic Messages ↔ Azure Translator (`runner/src/azure/`)
Keep every file modular and well under Tether's 800-line guideline:

- **`runner/src/azure/gateway.ts`** (`claudeAzureLease`, `azureAnthropicGateway`):
  - Loopback `Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0 })` authenticated by a random per-lease capability token checked with `timingSafeEqual` (`x-api-key` or `Authorization: Bearer`).
  - Handles:
    - `POST /v1/messages` (and `/anthropic/v1/messages` depending on how Foundry SDK constructs the path—verified in probe): enforces `blockAnthropic` on request and response, routes to `toResponses.ts` or `toChat.ts` based on the deployment's `api` (`"responses"` vs `"chat"`), pins upstream `model` to `credential.deployment`, redacts the Azure key via `redactStream`, sanitizes upstream error bodies (preserving safe rate-limit codes and `retry-after` headers), and reports every request's cost into `CostLedger`.
    - `POST /v1/messages/count_tokens`: local token count estimator so Claude Code's pre-flight/compaction token counting never fails with 404.
  - Env returned by `claudeAzureLease`:
    - `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1"`
    - `CLAUDE_CODE_USE_FOUNDRY: "1"`
    - `DISABLE_TELEMETRY: "1"`
    - `ANTHROPIC_FOUNDRY_BASE_URL: "http://127.0.0.1:<port>"`
    - `ANTHROPIC_FOUNDRY_API_KEY: <ephemeral-capability-token>`
    - `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL` all pinned to `credential.deployment`.
- **`runner/src/azure/toResponses.ts`** (Anthropic Messages ↔ OpenAI Responses API):
  - **Request:** Maps `system` → `instructions`; `messages` (`text`, base64 `image` → `input_image`, `tool_use` → `function_call`, `tool_result` → `function_call_output`); strips Anthropic-only fields (`cache_control`, `thinking` signatures, `citations`, unsupported server tools); maps `tools` & `tool_choice`; maps `max_tokens` → `max_output_tokens`; maps Anthropic `thinking` / effort config → `reasoning.effort` when supported.
  - **Streaming SSE & JSON response:** Translates Responses events (`response.created`, `response.reasoning_summary_text.delta` → `thinking` block, `response.output_text.delta` → `text` block, `response.output_item.added(function_call)` + `response.function_call_arguments.delta` → `tool_use` block + `input_json_delta`, `response.completed` → `message_delta` with `stop_reason` + usage + `message_stop`). Checks `response.model` against `blockAnthropic` before emitting output.
  - **Pricing:** Calls existing `priceResponse("azure", response, { pricing })` from [runner/src/costs.ts](runner/src/costs.ts).
- **`runner/src/azure/toChat.ts`** (Anthropic Messages ↔ OpenAI Chat Completions API):
  - **Request:** Maps `system` → `system`/`developer` message; `messages` (multimodal images, assistant `tool_calls`, `role: "tool"` results); `tools` & `tool_choice`; sets `stream_options: { include_usage: true }` when streaming; strips Anthropic-only fields.
  - **Streaming SSE & JSON response:** Maps `delta.reasoning_content` (DeepSeek/Kimi/GLM/Qwen) → Anthropic `thinking` blocks, `delta.content` → `text_delta`, indexed `delta.tool_calls` → Anthropic `tool_use` blocks + `input_json_delta`, `finish_reason` (`stop`→`end_turn`, `tool_calls`→`tool_use`, `length`→`max_tokens`), and final usage chunk → Anthropic usage + `CostLedger`. Checks `chunk.model` against `blockAnthropic`.
- **[runner/src/costs.ts](runner/src/costs.ts):**
  - Add `priceChatCompletion("azure", usage, pricing)` mapping `prompt_tokens`, `completion_tokens`, and `prompt_tokens_details.cached_tokens` into `estimateAzureCost`.

### Claude Adapter & Core Integration
- **[runner/src/adapters/claude/credentials.ts](runner/src/adapters/claude/credentials.ts):**
  - Add `ANTHROPIC_FOUNDRY_API_KEY`, `ANTHROPIC_FOUNDRY_AUTH_TOKEN`, `ANTHROPIC_FOUNDRY_BASE_URL`, `ANTHROPIC_FOUNDRY_RESOURCE` to `CLAUDE_AUTH_ENV` (hardens all Claude sessions against ambient Foundry env vars).
  - Allow `credential.source === "azure"` in `claudeEnv`.
  - In `confirmClaudeBilling`: when `source === "azure"`, verify `report?.apiProvider === "foundry"` and return `{ kind: "provider", label: "Azure" }` (matching Codex and [SessionHeader.tsx](web/src/components/SessionHeader.tsx#L93)).
  - In `claudeKeyLease`: route `credential?.source === "azure"` to `claudeAzureLease(credential, onCost)`.
  - In `claudeTerminalScripts`: add `else if (source === "azure")` branch mirroring `bedrock` (launches private `claudeAzureLease` inside the terminal launcher, never exposes the real Azure key, cleans up on exit).
- **[runner/src/adapters/claude/index.ts](runner/src/adapters/claude/index.ts)** & **[runner/src/adapters/claude/models.ts](runner/src/adapters/claude/models.ts):**
  - `billing.label`: map `"azure"` → `{ kind: "provider", label: "Azure" }`.
  - `billing.recorded`: recognize `billing.label === "Azure"` → `"azure"`.
  - `ownModel`: ensure non-Claude deployment names are preserved cleanly on Azure sessions (keep `ownModel` scoped or let `live.ts` preserve `prefs.deployment` on Azure).
  - Guard `claudeModels(live)` so querying a live Azure/Bedrock Claude driver never overwrites the global first-party Claude model cache used by subscription/Anthropic sessions.
- **[runner/src/adapters/claude/ask.ts](runner/src/adapters/claude/ask.ts):**
  - Treat `source === "azure"` like `source === "bedrock"`: pin `model` to `opts.credential?.deployment` and report `lease.cost()` via `opts.onCost`.
- **[runner/src/core/live.ts](runner/src/core/live.ts):**
  - In `chosen()`: set `model: credential.deployment` for Claude Azure sessions (same as Bedrock).
  - In `applySetting()`: hold `nextDeployment` when switching Azure deployments on a live Claude driver (`(source === "bedrock" || (source === "azure" && s.summary.harness === "claude")) && s.driver`) so the next send restarts the Claude process + loopback gateway priced for the new deployment.
  - Ensure switching between Claude subscription ↔ Anthropic ↔ Azure mid-session (`sourceSwitch: true`) restarts the idle process cleanly and strips incompatible thinking signatures via the gateway.

### Phase 2 Verification
- Unit tests for `toResponses.ts`, `toChat.ts`, and `gateway.ts`: multi-turn text, streaming SSE deltas, multi-tool calls + tool results, image attachments, reasoning/thinking blocks, mid-session cross-source history (with Anthropic thinking signatures), `count_tokens`, 401/403/429 sanitization, key redaction across chunk boundaries, `blockAnthropic` request + spoofed-response blocking, and `CostLedger` metering.
- Real-harness integration test: real `claude` CLI/SDK driven through Tether against extended `scripts/fake-responses.ts` (serving both `/responses` and `/chat/completions`) verifying live turns, tool execution, approvals, deployment switching, terminal handoff, `gitDraft` (`claudeAsk`), and `blockAnthropic` enforcement.

---

## Phase 3: OpenCode Pre-Probe + Read-Only Adapter (Discovery & History)

Follow Tether's Antigravity rollout discipline ([antigravity-plan.md](docs/notes/antigravity-plan.md)): probe the real `opencode` binary first, capture fixtures, then build read-only discovery and transcripts.

### Step 3.0: Real-Harness Probe (Before Coding)
Install/run `opencode` on a dev machine and record concrete protocol & schema fixtures under `runner/src/adapters/opencode/fixtures/`:
- CLI version output (`opencode --version`), install paths (`npm`, `bun`, `brew`, native binary), and update command (`opencode upgrade`).
- Exact SQLite path (`$XDG_DATA_HOME/opencode/opencode.db` / `~/.local/share/opencode/opencode.db`) and table columns (`project`, `session`, `message`, `part`, `permission`).
- `opencode serve --hostname 127.0.0.1 --port 0` startup, auth (`OPENCODE_SERVER_PASSWORD`), OpenAPI routes, SSE `/event` frame shapes, permission/question endpoints, fork endpoint, and `opencode attach` behavior.
- Exact config isolation env vars (`OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `OPENCODE_DISABLE_AUTOUPDATE`) to guarantee zero leakage of user `auth.json` or raw API keys.

### Mechanical Harness Plumbing
- **[shared/transcript.ts](shared/transcript.ts):** Add `"opencode"` to `HarnessId`, `HARNESS_LABELS` (`"OpenCode"`), `AGENT_NAMES` (`"OpenCode"`).
- **[shared/credentials.ts](shared/credentials.ts):** Add `opencode: ["anthropic", "openai", "azure", "bedrock"]` to `HARNESS_KEYS` and extend `BedrockModel.harness` to `"claude" | "codex" | "opencode"`.
- **[shared/labels.ts](shared/labels.ts):** Add any OpenCode-specific permission mode labels.
- **[runner/src/adapters/detect.ts](runner/src/adapters/detect.ts):** Add `opencode: process.env.OPENCODE_BIN || "opencode"` to `HARNESS_BINS`.
- **[runner/src/core/sessionOps.ts](runner/src/core/sessionOps.ts):** Accept `"opencode"` in `harness()`.
- **[runner/src/modules/updates/check.ts](runner/src/modules/updates/check.ts)** & `install.ts`: Add OpenCode to `HARNESS_SPECS` (`pkg: "opencode-ai"` / brew / native upgrade).
- **[runner/src/index.ts](runner/src/index.ts):** Register `opencodeAdapter`.
- **[web/src/components/SessionRow.tsx](web/src/components/SessionRow.tsx):** Add OpenCode SVG mark in `HarnessGlyph`.
- **[web/src/components/BedrockSettings.tsx](web/src/components/BedrockSettings.tsx)** & **[runner/src/credentials.ts](runner/src/credentials.ts):** Allow `"opencode"` in Bedrock model rows.

### Read-Only SQLite Store (`runner/src/adapters/opencode/db.ts`)
- Opens `opencode.db` (and private Tether-managed DBs from Phase 5) using `bun:sqlite` in **`{ readonly: true }`** mode—zero harness process spawned for discovery or reading transcripts.
- `listProjects()`, `listSessions()`, `sessionInfo()`: reads `project` and `session` tables (separating root sessions from child sessions with `parent_id`).
- `readHistory()`: joins `message` + `part` rows and translates OpenCode parts (`text`, `reasoning` → `thinking`, `tool` → `ToolPart` with mapped `ToolKind` (`bash`→`shell`, `read`→`read`, `edit`/`patch`→`edit`, `write`→`write`, `glob`/`grep`→`search`, `webfetch`→`fetch`, `todowrite`→`todo`, `task`→`task`, `mcp_tether_*`→`peer`), `file`/`image`, `compaction` notice).
- `storedContext()`: computes context usage from the last assistant message's token counts + cached model context window.
- `storeChangedAt()`, `storeRevision()`, `watchHistory()`: polls `.db` + `-wal` mtime/size (same pattern as Antigravity/Claude) and re-reads cleanly on change.

### Phase 3 Verification
- Unit tests against recorded SQLite fixture DBs (`runner/src/adapters/opencode/db.test.ts`).
- Acceptance check: existing local OpenCode sessions appear in Tether's sidebar with accurate projects, titles, timestamps, tool cards, and full transcripts without launching `opencode`.

---

## Phase 4: OpenCode Live Driving, Shared Terminal & Local Providers

Add full interactive driving over `opencode serve` and shared terminal mode via `opencode attach`.

### Components (`runner/src/adapters/opencode/`)
- **`client.ts`**: Typed HTTP + SSE client for `opencode serve`:
  - Session lifecycle (`POST /session`, `GET /session/:id`, `POST /session/:id/prompt_async` or `/message`, `POST /session/:id/abort`).
  - Approvals & questions (`POST /session/:id/permissions/:permissionID`, question reply endpoint).
  - Catalog (`GET /config/providers`, `GET /agent`, `GET /command`).
  - SSE `/event` stream with automatic reconnect and event-gap resync.
- **`daemon.ts`**: Shared `opencode serve` manager for OpenCode's own local configuration (`subscription` / `"OpenCode config"` source):
  - Starts on `127.0.0.1` ephemeral port with a random per-daemon server password stored in a mode-600 runtime file (`<CONFIG_DIR>/opencode-daemon.json`), never in argv.
  - Persists across runner restarts (`capabilities.persistent: true`, matching Codex): runner reconnects to the live port/PID if healthy and observes in-flight turns (`StartOpts.observe`).
- **`driver.ts`** (`OpenCodeDriver`):
  - Streams live SSE `message.part.updated` / `delta` events into `Sink.event` (`msg`, `delta`, `tool`), updates `status` (`running`/`idle`), title, model, context usage, and errors.
  - Routes permission requests and user questions through `Sink.request` (Tether's `RequestBroker`).
  - Maps Tether permission modes (`plan`, `default`, `acceptEdits`, `bypassPermissions`) to OpenCode agents/rulesets, `setModel` (`provider/model`), `setEffort` (variant/reasoning effort where supported), `interrupt` (`POST /session/:id/abort`), and `steer` (verified in Step 3.0 probe).
- **`models.ts`**: Reads `GET /config/providers` (cached), returning Tether `ModelList` with human labels, variants/efforts, and permission modes.
- **`terminal.ts`**: Shared terminal mode (`capabilities.terminal: "shared"`):
  - `terminalCommand` launches `opencode attach http://127.0.0.1:<port> --session <nativeId>` in tmux, passing server auth via env (never argv) and leaving `opencode serve` running when the TUI exits.
  - Tether keeps driving live concurrently with the attached TUI (same UX as Codex).
- **`index.ts`**: Wires `opencodeAdapter` with `start`, `resume`, `newId`, `listModels`, `listCommands`, `terminalCommand`, and local-config billing reporting.

### Phase 4 Verification
- Unit tests with a fake HTTP/SSE `opencode serve` (`client.test.ts`, `driver.test.ts`, `models.test.ts`).
- Real-harness acceptance checks (`docs/acceptance/OPENCODE.md`) against real `opencode`: new session, multi-turn streaming, tool approvals, cancel, model/mode switch, shared terminal attach & detach, and runner restart rejoin.

---

## Phase 5: OpenCode Tether-Managed Credentials & Billing Safety

Bring OpenCode up to full parity with Tether's billing isolation, cost metering, source switching, and fallback chains across **Azure**, **OpenAI**, **Anthropic**, **Bedrock**, and **OpenCode local config**.

### Isolated Private Host (`runner/src/adapters/opencode/sources.ts`, `privateHost.ts`)
Mirror Codex's `privateHost.ts` + Tether's gateways so raw API keys never enter OpenCode or its tool shells:
- **Per-source / per-session isolated `opencode serve`**:
  - Launches with an isolated `XDG_CONFIG_HOME` / `XDG_STATE_HOME` (no user `auth.json`, no `~/.config/opencode/opencode.json` leakage) and an isolated `XDG_DATA_HOME` under `<DATA_DIR>/opencode-private/<id>` (indexed by `db.ts` alongside the default DB so history & discovery remain unified).
  - Strips `TETHER_*`, `OPENAI_*`, `AZURE_*`, `ANTHROPIC_*`, `AWS_*` from OpenCode and its bash tool environment.
  - Supplies an inline `OPENCODE_CONFIG_CONTENT` defining **only** the selected Tether-managed provider pointing at a local loopback gateway (`http://127.0.0.1:<port>`) with an ephemeral per-host capability token.
- **Reused Loopback Gateways + Cost Metering:**
  - **Azure (`source === "azure"`):** Reuses Phase 1–2 Azure gateway logic (both `responses` and `chat` deployments!) with **full `blockAnthropic` enforcement** and `CostLedger` metering.
  - **Bedrock (`source === "bedrock"`):** Reuses `bedrockGateway` from [runner/src/bedrock.ts](runner/src/bedrock.ts) (sharing the runner's Bedrock daily spend guard and `CostLedger`!).
  - **OpenAI / Anthropic (`source === "openai" | "anthropic"`):** Reuses Tether's key-sanitizing, streaming-redacting, `CostLedger`-metering proxy pattern.
- **Billing Confirmation & Source Switching:**
  - Before sending the first user message, confirms via `GET /config/providers` that only the expected provider is active and records confirmed billing (never silently falling back to OpenCode's local auth).
  - `capabilities.sourceSwitch: true`, `capabilities.sourceCarry: true`: switching sources (or switching Azure/Bedrock deployments while live) carries history to a fresh isolated session cleanly (matching Codex).
  - Terminal attach (`opencode attach`) connects directly to the session's private `opencode serve`, inheriting the same confirmed source and gateway without exposing raw keys.
- **Credentials & Fallback Chain UI:**
  - Surface OpenCode local-config readiness in Settings → Credentials (`runner/src/core/harnessLogin.ts`, `web/src/components/Credentials.tsx`).
  - Verify `NewSessionDialog`, `SessionHeader`, `SourcePicker`, `MoveDialog`, and `FallbackChainDialog` work seamlessly for OpenCode across all 5 sources (Local config, Azure, OpenAI, Anthropic, Bedrock).

### Phase 5 Verification
- Unit & security tests: verify zero raw keys in env, argv, config files, error replies, or PTY streams; verify `blockAnthropic` blocks Anthropic models on OpenCode Azure; verify Bedrock daily spend guard applies to OpenCode; verify source switch and fallback chain step validation.
- E2E on private stack with `scripts/fake-responses.ts` covering OpenCode on Azure (`responses` + `chat`) and OpenAI/Anthropic/Bedrock key isolation.

---

## Phase 6: OpenCode Modules (Subagents, Fork, Move, Side Chats, Peers MCP, Usage)

Complete feature parity with Claude Code, Codex, and Antigravity:
- **Subagents (`capabilities.subagents`):** Map OpenCode child sessions (`session.parent_id`) in `db.ts` (`listSubagents`) and live SSE (`Sink.subagent`), supporting view, stop (`POST /session/:childId/abort`), and direct/via-parent steering.
- **Fork (`capabilities.fork: true`):** `runner/src/adapters/opencode/fork.ts` using OpenCode's native `POST /session/:id/fork` (with `messageID` fork point).
- **Move (`capabilities.move`):** `runner/src/adapters/opencode/move.ts` starting with `{ import: "context" }` (portable history file + mode level table: `plan` < `default` < `acceptEdits` < `bypassPermissions`), upgrading to `"native"` if safe.
- **Side Chats (`capabilities.readOnlyMode`):** Fork + read-only agent/permission ruleset denying all write/edit/bash/MCP tools and disabling user MCP servers.
- **Tether Peers MCP (`adapter.toolServer`):** Inject Tether's stdio MCP server (`tether_start`, `tether_send`, `tether_ask`, `tether_sessions`, `tether_models`, `tether_archive`, `tether_broadcast`, `tether_text`) + instructions into OpenCode config, auto-approving Tether's own tools, and add `"opencode"` to `tether_start` / `tether_models` schemas in [runner/src/modules/peers/tools.ts](runner/src/modules/peers/tools.ts).
- **One-shot `ask` (`gitDraft`):** Lightweight tool-less prompt on the session's confirmed source + `onCost` reporting.
- **Settings → Usage (`runner/src/modules/usage/`):** Read-only scan of OpenCode SQLite `message` token/model counts into Tether's Usage report.
- **Docs:** Update [SPEC.md](SPEC.md) (§6 OpenCode, §10 Azure, §10 Bedrock) and add `docs/acceptance/OPENCODE.md` + update [docs/acceptance/AZURE.md](docs/acceptance/AZURE.md).

---

## Key Risks & Mitigations

| Risk | Mitigation |
|---|---|
| **Anthropic-to-OpenAI protocol edge cases** (thinking signatures from earlier Claude turns, parallel tool calls, strict tool schemas, `tool_result` image blocks, streaming partial JSON) | Comprehensive translator unit suite + real `claude` CLI probe against `fake-responses.ts` and a real Azure non-Anthropic deployment before merging Phase 2. Strip Anthropic-only fields explicitly. |
| **Anthropic model disguised under a custom Azure deployment name** | 4-layer policy check: validate name/model/endpoint at config & launch AND inspect upstream response `model` on the first chunk/JSON body in every gateway and `testAzure`, aborting with HTTP 403 before forwarding content. |
| **Claude Code Foundry path / header differences across CLI versions** | Verify exact HTTP paths (`/v1/messages` vs `/anthropic/v1/messages`), auth headers (`x-api-key` vs `api-key`), and `count_tokens` behavior against the installed `claude` binary in Phase 2, accepting both path shapes in the loopback gateway. |
| **OpenCode API/SQLite schema drift across releases** | Pin probed OpenCode version in fixtures (Step 3.0), fail gracefully on missing optional columns, and keep the SQLite/HTTP layer isolated behind `db.ts` and `client.ts`. |
| **Billing leakage in OpenCode's multi-provider config** | Tether-managed sessions always run in an isolated `XDG_CONFIG_HOME` / `XDG_DATA_HOME` with `OPENCODE_CONFIG_CONTENT` and stripped provider env vars, and verify `GET /config/providers` before sending the first token. |
