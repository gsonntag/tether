// The OpenCode adapter (SPEC §6): the open-source coding agent, `opencode`. Discovery and history
// read its SQLite store directly, read-only (db.ts), so listing sessions starts nothing. Live
// sessions run on one shared `opencode serve` on the person's own OpenCode config (daemon.ts,
// driver.ts), which outlives the runner; the Terminal button joins it with `opencode attach`
// beside Tether (shared). Subagents are child sessions in the same store (`parent_id`). A session
// on a Tether-managed source (an API key, Azure, Bedrock) runs on a private host of its own
// (sources.ts, privateHost.ts) and never changes host: another source carries it to a new session.

import { OPENCODE_TERMINAL_COMMANDS, opencodeCommandRoute } from "./commands";
import { basename } from "node:path";
import { LEVELS } from "../../../../shared/move";
import type { Msg, ProjectInfo, SessionSummary } from "../../../../shared/transcript";
import type { Adapter, QuitStep, StartOpts } from "../../core/adapter";
import { HARNESS_BINS } from "../detect";
import { childrenOf, contextWindow, fileStamp, getSession, listRoots, quiet, readMsgs, sessionChangedAt, sessionRevision, sessionStamp, storedContext, type OcSession } from "./db";
import { daemon, existingDaemon, knownEndpoint } from "./daemon";
import { listCommands, OcDriver, OWN_CONFIG } from "./driver";
import { MODE_CHOICES, modeOf, modeRules, readOnlyRules } from "./modes";
import { fetchModels, modelList } from "./models";
import { azureEfforts } from "./modelCapabilities";
import { opencodeAsk } from "./ask";
import { opencodeFork } from "./fork";
import { exportHistory } from "./move";
import { callingNow, setToolServer } from "./tools";
import { HARNESS_KEYS, type BillingSource } from "../../../../shared/credentials";
import { discardHost, ensureHost, existingHost, hostEndpoint, hostOf, hostServer, newHost, rememberHost } from "./sources";
import { sourceBilling } from "./hostConfig";
import { isOcSource } from "./gateway";
import { MOVED_MODEL, runImport } from "./import";
import { modelKey, splitModel } from "./parts";

/** How often a watched session's store is checked for changes. */
const WATCH_MS = 1000;

/** A child's title as OpenCode gives it ("<description> (@general subagent)"): the description alone. */
const childTitle = (t: string) => t.replace(/\s*\(@[\w-]+ subagent\)\s*$/, "") || "Subagent";

/** The `task` call in the parent that started a child, from the parent's history. */
function startedBy(parent: string): Map<string, { toolId: string; type?: string; prompt?: string }> {
  const out = new Map<string, { toolId: string; type?: string; prompt?: string }>();
  for (const m of readMsgs(parent))
    for (const p of m.parts)
      if (p.type === "tool" && p.childSessionId) {
        const input = p.input as { subagent_type?: unknown; prompt?: unknown };
        out.set(p.childSessionId.slice("opencode:".length), { toolId: p.id, ...(typeof input?.subagent_type === "string" ? { type: input.subagent_type } : {}), ...(typeof input?.prompt === "string" ? { prompt: input.prompt } : {}) });
      }
  return out;
}

export function summaryOf(s: OcSession, call?: { toolId: string; type?: string }): SessionSummary {
  return {
    id: `opencode:${s.id}`,
    harness: "opencode",
    nativeId: s.id,
    projectPath: s.directory,
    title: s.parentId ? childTitle(s.title) : s.title,
    mode: "stored",
    status: "idle",
    updatedAt: s.updatedAt,
    ...(s.parentId ? { parentSessionId: `opencode:${s.parentId}` } : {}),
    ...(call ? { parentToolId: call.toolId } : {}),
    ...(call?.type ? { agentType: call.type } : {}),
  };
}

/** A session's settings as its store has them: model, variant (effort) and Tether's mode. */
export function storedSettings(s: OcSession | undefined): StartOpts {
  if (!s) return {};
  const model = modelKey(s.model?.providerID, s.model?.id);
  const variant = s.model?.variant;
  return { ...(model ? { model } : {}), ...(variant && variant !== "default" ? { effort: variant } : {}), permissionMode: modeOf(s.permission, s.agent) };
}

/**
 * A write still landing: a session whose newest row is this recent is read again on any change of
 * the database files, even with its revision unchanged (two writes of one row in the same
 * millisecond leave the same revision).
 */
const SETTLE_MS = 2000;

/**
 * Calls `onChange` with the transcript whenever the session's rows change. Its baseline (the
 * files' stamp, the revision, the transcript last given) moves only after a read that worked: a
 * read that fails (the store locked past its retries) is tried again on the next tick, and an
 * unchanged transcript isn't given again.
 */
export function watchSession(nativeId: string, read: () => Msg[] | Promise<Msg[]>, onChange: (msgs: Msg[]) => void): () => void {
  let file = fileStamp(nativeId);
  let rev = quiet(() => sessionRevision(nativeId));
  /** the session's newest row when last looked (ms) */
  let lastAt = quiet(() => sessionStamp(nativeId)?.at) ?? 0;
  let shown: bigint | number | undefined;
  let stopped = false;
  let reading = false;
  const t = setInterval(async () => {
    if (reading || stopped) return;
    const f = fileStamp(nativeId);
    // Unchanged files, unless the session's newest write is still settling: a write in the same
    // tick as the last stamp with the WAL's size unchanged leaves the stamp as it was (coarse mtimes).
    if (f === file && !(Date.now() - lastAt < SETTLE_MS)) return;
    reading = true;
    try {
      const now = f === file ? sessionStamp(nativeId, true) : sessionStamp(nativeId);
      const r = now?.rev ?? "";
      lastAt = now?.at ?? 0;
      if (r === rev && !(now && Date.now() - now.at < SETTLE_MS)) {
        file = f;
        return;
      }
      const msgs = await read();
      if (stopped) return;
      file = f;
      rev = r;
      const h = Bun.hash(JSON.stringify(msgs));
      if (h === shown) return;
      shown = h;
      onChange(msgs);
    } catch {
      // Locked or mid-write: the baseline stays, so the next tick reads it again.
    } finally {
      reading = false;
    }
  }, WATCH_MS);
  t.unref?.();
  return () => {
    stopped = true;
    clearInterval(t);
  };
}

/**
 * Quitting `opencode attach`: Ctrl+C clears what's typed, and at an empty prompt quits (probed on
 * 1.19.6). The server, and any turn on it, goes on.
 */
export const OPENCODE_QUIT: QuitStep[] = [{ keys: ["C-c"] }, { waitMs: 300 }, { keys: ["C-c"] }];

/**
 * A new session, made now with the mode it starts in; its driver joins it. On the person's own
 * config, in the shared server; on a Tether-managed source, in a new private host of its own.
 */
export async function createSession(projectPath: string, opts: StartOpts): Promise<string> {
  const keyed = opts.credential && opts.credential.source !== "subscription" ? opts.credential : undefined;
  if (keyed && !isOcSource(keyed.source)) throw new Error("OpenCode can't use that source.");
  const made = keyed ? await newHost(keyed, opts.model) : undefined;
  const c = made?.client ?? (await daemon());
  const permission = opts.readOnly ? readOnlyRules() : opts.permissionMode && opts.permissionMode !== "config" ? modeRules(opts.permissionMode) : undefined;
  try {
    const s = await c.req<{ id?: string }>("POST", "/session", { directory: projectPath, body: { ...(permission ? { permission } : {}) } });
    if (!s?.id) throw new Error("OpenCode didn't make the session.");
    if (made) rememberHost(s.id, made.host);
    return s.id;
  } catch (e) {
    if (made) await discardHost(made.host.id).catch(() => {});
    throw e;
  }
}

/** The session's server, for a call that needs one now (a title, a delete): its host, else the shared one. */
async function serverOf(nativeId: string) {
  const host = hostOf(nativeId);
  return host ? hostServer(host) : daemon();
}

const billingLabel = (source: BillingSource) => (isOcSource(source) ? sourceBilling(source) : OWN_CONFIG);

export const opencodeAdapter: Adapter = {
  id: "opencode",
  capabilities: { canSteer: true, terminal: "shared", subagents: { view: true, stop: true, steer: "direct" }, persistent: true, settingsApply: "nextTurn", sourceSwitch: true, sourceCarry: true, commands: true, move: { import: "native" }, fork: true, readOnlyMode: "default" },
  // A session on a private host is copied instead (a new host for the copy): one session per host.
  fork: { ...opencodeFork, copyInstead: (nativeId) => !!hostOf(nativeId) },
  billing: {
    keys: HARNESS_KEYS.opencode,
    label: billingLabel,
    // OpenCode always has a provider of its own (its free models at the least): its config is ready when it's installed.
    loggedIn: async () => !!Bun.which(HARNESS_BINS.opencode),
    recorded: (nativeId) => hostOf(nativeId)?.source ?? "subscription",
  },
  ownModel: (model) => model !== `${MOVED_MODEL.providerID}/${MOVED_MODEL.modelID}`,
  toolServer: (server) => setToolServer(server),
  verifyToolCall: (nativeId, tool) => callingNow(nativeId, tool),
  ask: opencodeAsk,
  move: {
    // The whole transcript with its compaction summaries (readHistory leaves those out).
    exportHistory: (nativeId) => exportHistory(nativeId),
    // Into the session `newId` made, by OpenCode's own `opencode import`, then titled.
    async importHistory(r) {
      await runImport(r, hostOf(r.nativeId));
      await (await serverOf(r.nativeId)).req("PATCH", `/session/${r.nativeId}`, { directory: r.projectPath, body: { title: r.title } }).catch(() => {});
    },
    imported: async (r) => readMsgs(r.nativeId).length >= r.items.length,
    async discard(nativeId) {
      const host = hostOf(nativeId);
      if (host) return discardHost(host.id);
      const s = getSession(nativeId);
      await (await daemon()).req("DELETE", `/session/${nativeId}`, s ? { directory: s.directory } : {}).catch(() => {});
    },
    setTitle: async (nativeId, projectPath, title) => void (await (await serverOf(nativeId)).req("PATCH", `/session/${nativeId}`, { directory: projectPath, body: { title } })),
    modes: [
      { mode: "plan", level: LEVELS.readOnly },
      { mode: "default", level: LEVELS.ask },
      { mode: "acceptEdits", level: LEVELS.edits },
      { mode: "bypassPermissions", level: LEVELS.full },
    ],
    contextWindow: async (model) => {
      const m = model ? splitModel(model) : undefined;
      return m ? contextWindow(m.providerID, m.modelID) : undefined;
    },
  },

  async available() {
    return !!Bun.which(HARNESS_BINS.opencode);
  },

  async listProjects(): Promise<ProjectInfo[]> {
    const byPath = new Map<string, ProjectInfo>();
    for (const s of listRoots()) {
      const p = byPath.get(s.directory) ?? { path: s.directory, name: basename(s.directory) || s.directory, harnesses: ["opencode"], updatedAt: 0, sessions: 0 };
      p.sessions++;
      p.updatedAt = Math.max(p.updatedAt, s.updatedAt);
      byPath.set(s.directory, p);
    }
    return [...byPath.values()];
  },

  async listSessions(opts) {
    return listRoots({ ...(opts?.projectPath ? { directory: opts.projectPath } : {}), ...(opts?.since ? { since: opts.since } : {}) }).map((s) => summaryOf(s));
  },

  // stopAll, when no driver is attached: abort on the session's own server (a keyed source's host,
  // else the shared one), as the driver's interrupt does. Only a server already running: none
  // running means no turn there, and nothing is started for it.
  async interruptDetached(nativeId, projectPath) {
    const host = hostOf(nativeId);
    const c = host ? await existingHost(host.id) : await existingDaemon();
    if (!c) return;
    await c.req("POST", `/session/${nativeId}/abort`, { directory: projectPath, timeoutMs: 10_000 });
  },

  async sessionInfo(nativeId) {
    const s = getSession(nativeId);
    if (!s) return undefined;
    return summaryOf(s, s.parentId ? startedBy(s.parentId).get(nativeId) : undefined);
  },

  // Hints for the core, asked synchronously: unknown while the store can't be read.
  storeChangedAt: (nativeId) => quiet(() => sessionChangedAt(nativeId)),
  storeRevision: (nativeId) => quiet(() => sessionRevision(nativeId)),
  noStore: async (nativeId) => !getSession(nativeId),

  async listSubagents(nativeId) {
    const kids = childrenOf(nativeId);
    if (!kids.length) return [];
    const calls = startedBy(nativeId);
    return kids.map((k) => summaryOf(k, calls.get(k.id)));
  },

  readHistory: async (nativeId) => readMsgs(nativeId),
  storedContext: async (nativeId) => storedContext(nativeId),
  watchHistory: (nativeId, _projectPath, onChange) => watchSession(nativeId, () => readMsgs(nativeId), onChange),

  async defaults(_projectPath, nativeId): Promise<StartOpts> {
    return nativeId ? storedSettings(getSession(nativeId)) : {};
  },

  storedBilling: async (nativeId) => billingLabel(hostOf(nativeId)?.source ?? "subscription"),

  async listModels(driver, credential) {
    // Azure hosts run one pinned deployment. Its variants are known even while its server is off.
    if (credential?.source === "azure" && credential.deployment) {
      const id = "tether-azure", deployment = credential.deployment;
      const variants = Object.fromEntries(azureEfforts(credential.pricing?.model ?? deployment, credential.api).map((e) => [e, {}]));
      return modelList([{ id, name: "Azure", models: { [deployment]: { name: deployment, variants } } }], deployment, id);
    }
    try {
      if (driver instanceof OcDriver && driver.hostClient) return (await fetchModels(driver.hostClient, driver.folder, true, driver.hostProviderId)).list;
      // A live session's list is its folder's (a project's config can add models); else the server's own.
      return (await fetchModels(await daemon(), driver instanceof OcDriver ? driver.folder : undefined)).list;
    } catch {
      return { models: [{ id: "default", label: "Default" }], efforts: [], permissionModes: MODE_CHOICES };
    }
  },

  async listCommands(projectPath, driver) {
    if (driver instanceof OcDriver) return driver.commands();
    return listCommands(await daemon(), projectPath);
  },
  commandRoute: opencodeCommandRoute,
  terminalCommands: OPENCODE_TERMINAL_COMMANDS,

  start: (projectPath, nativeId, opts, sink) => OcDriver.open(nativeId, projectPath, opts, sink),
  resume: (nativeId, projectPath, opts, sink) => OcDriver.open(nativeId, projectPath, opts, sink),

  /** OpenCode picks session ids: the session is made now, in the shared server, and its driver joins it. */
  newId: (projectPath, opts) => createSession(projectPath, opts),

  terminalSettingsHint: "/models, and Tab for the agent",

  /** The session's server must be up before its TUI can join it: the shared one, or its host on its credential. */
  async prepareTerminal(nativeId, _projectPath, opts) {
    const host = hostOf(nativeId);
    if (!host) {
      if (opts.credential && opts.credential.source !== "subscription") throw new Error("This OpenCode session is on OpenCode config. Nothing was started.");
      await daemon();
      return OWN_CONFIG;
    }
    if (!opts.credential || opts.credential.source !== host.source) throw new Error(`This OpenCode session is on ${sourceBilling(host.source).label}. Nothing was started.`);
    await ensureHost(host, opts.credential, opts.model, _projectPath);
    return sourceBilling(host.source);
  },

  // Terminal (SPEC §8, shared): OpenCode's TUI joins the session on the shared server, beside
  // Tether's connection; both see each other's turns and requests. The server's password is read
  // from its private file inside the pane, never put on a command line or in tmux's -e.
  // A key's session joins its private host the same way; the TUI never sees the key (only the host's
  // password, from its file), and runs without provider or Tether variables.
  terminalCommand(nativeId, projectPath) {
    const host = hostOf(nativeId);
    const at = host ? hostEndpoint(host.id) : knownEndpoint();
    if (!at) throw new Error("OpenCode's server isn't running. Open the session in Tether first.");
    const argv = [HARNESS_BINS.opencode, "attach", at.url, "--session", nativeId, "--dir", projectPath];
    const withPassword = at.passFile ? ["sh", "-c", 'OPENCODE_SERVER_PASSWORD="$(cat "$0")"; export OPENCODE_SERVER_PASSWORD; exec "$@"', at.passFile, ...argv] : argv;
    // tmux may have inherited provider keys long before this runner started.
    const strip = host ? Object.keys(process.env).filter((k) => /^(OPENAI_|AZURE_|ANTHROPIC_|AWS_|TETHER_)|_API_KEY$/.test(k)) : [];
    const command = strip.length ? ["env", ...strip.flatMap((k) => ["-u", k]), ...withPassword] : withPassword;
    return { argv: command, env: { OPENCODE_DISABLE_AUTOUPDATE: "1" }, quit: OPENCODE_QUIT, billing: host ? sourceBilling(host.source) : OWN_CONFIG };
  },
};
