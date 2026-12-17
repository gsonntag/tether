// The Codex adapter (SPEC §6): discovery and history from the daemon's thread store, live driving
// through the shared app-server daemon, subagents as child threads (§6a), and a shared terminal:
// Codex's own TUI joins the live thread beside Tether (§8).

import { join } from "node:path";
import { DATA_DIR } from "../../credentials";
import { HARNESS_KEYS } from "../../../../shared/credentials";
import type { Msg } from "../../../../shared/transcript";
import type { Adapter, QuitStep, StartOpts } from "../../core/adapter";
import { HARNESS_BINS } from "../detect";
import { codexAsk } from "./ask";
import { call } from "./daemon";
import { CODEX_HOME, CodexRpc, DAEMON_SOCKET } from "./rpc";
import { codexBackgroundRuns, codexHistory, codexNoStore, codexPlan, codexProjects, codexSessionInfo, codexSessions, codexStoredBilling, codexStoredContext, codexSubagents, readThread, threadSettings, watchThread } from "./discovery";
import { CODEX_TERMINAL_COMMANDS, codexCommandRoute, commandList, enabledSkills } from "./commands";
import { CodexDriver, codexTools, createThread } from "./driver";
import { codexMove, importedMsgs } from "./move";
import { codexFork } from "./fork";
import { knownMode, modeOf, modelList, UNKNOWN_MODE, type CodexModel } from "./modes";
import { remembered } from "./remember";
import { assertThreadSource, isApiSource, privateBearerFile, reapOrphanedHosts, sourceBilling, sourceHome, sourceProvider, sourceSocket, sweepPrivateHomes } from "./sources";

/**
 * Quitting Codex's TUI without stopping the thread's turn: Ctrl-C clears what's typed (or, with an
 * empty box, asks to press it again), the second quits. The TUI is a client of the daemon, so the
 * turn goes on.
 */
export const CODEX_QUIT: QuitStep[] = [{ keys: ["C-c"] }, { waitMs: 300 }, { keys: ["C-c"] }, { waitMs: 300 }, { keys: ["C-c"] }];

let models: { at: number; list: CodexModel[] } | undefined;
const MODELS_MS = 10 * 60_000;

async function fetchModels(): Promise<CodexModel[]> {
  if (models && Date.now() - models.at < MODELS_MS) return models.list;
  const list: CodexModel[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 10; i++) {
    const r: any = await call("model/list", { cursor });
    list.push(...(r?.data ?? []));
    if (!(cursor = r?.nextCursor)) break;
  }
  models = { at: Date.now(), list };
  return list;
}

const toml = (v: string) => JSON.stringify(v);

/** How often the private homes are swept again after the one at start. */
const SWEEP_MS = 24 * 60 * 60 * 1000;

/**
 * At start, private hosts an earlier runner left running with nothing on them are stopped once idle;
 * then (and daily) every stopped private home is tidied (homes.ts). Never a whole home.
 */
function housekeeping(attached: (nativeId: string) => boolean): () => void {
  // Under `bun test` DATA_DIR may be the person's own: tests call the parts on their own folders.
  if (process.env.NODE_ENV === "test") return () => {};
  let stopped = false;
  const sweep = async () => {
    const tidied = await sweepPrivateHomes(undefined, Date.now(), () => stopped);
    const ids = Object.keys(tidied);
    if (ids.length) console.log(`codex: tidied ${ids.length} stopped private home(s): ${ids.filter((id) => tidied[id]!.tmp).length} plugin cache(s) removed, ${ids.filter((id) => tidied[id]!.compacted.length).length} compacted`);
  };
  void (async () => {
    const retired = await reapOrphanedHosts(attached);
    if (retired.length) console.log(`codex: stopped ${retired.length} idle private host(s) left from before the restart`);
    if (!stopped) await sweep();
  })().catch((e) => console.log(`codex housekeeping: ${e?.message ?? e}`));
  const timer = setInterval(() => void sweep().catch(() => {}), SWEEP_MS);
  timer.unref?.();
  return () => { stopped = true; clearInterval(timer); };
}

/** The stored turns, after what a move imported (not turns, so the daemon doesn't list it). */
const fullHistory = async (nativeId: string, projectPath: string): Promise<Msg[]> => {
  // A thread that took a session's place shows that session's own transcript, not its import.
  const before = remembered(nativeId)?.carriedFrom;
  // Neither is in this thread's own turns: thread/fork can't end at one (SPEC §16).
  const brought = (before ? await fullHistory(before, projectPath) : await importedMsgs(nativeId)).map((m): Msg => ({ ...m, noFork: true }));
  return [...brought, ...(await codexHistory(nativeId, projectPath))];
};

export const codexAdapter: Adapter = {
  id: "codex",
  capabilities: { canSteer: true, terminal: "shared", subagents: { view: true, stop: true, steer: "via-parent" }, persistent: true, settingsApply: "nextTurn", sourceSwitch: true, sourceCarry: true, commands: true, move: { import: "native" }, fork: true, readOnlyMode: "never+read-only" },
  move: codexMove,
  fork: codexFork,
  toolServer: (server) => codexTools.set(server),
  billing: {
    keys: HARNESS_KEYS.codex,
    label: (source) => (isApiSource(source) ? sourceBilling(source) : { kind: "plan", label: "ChatGPT plan" }),
    // Asked of the shared daemon, whose login a subscription session uses.
    loggedIn: async () => (await call("account/read", { refreshToken: false }, 10_000))?.account?.type === "chatgpt",
    // A private thread lives with its source. Any other is on the shared daemon: its login.
    recorded: (nativeId) => remembered(nativeId)?.source?.source ?? "subscription",
  },

  async available() {
    return !!Bun.which(HARNESS_BINS.codex);
  },
  ask: codexAsk,

  listProjects: codexProjects,
  listSessions: (opts) => codexSessions(opts),
  sessionInfo: (nativeId) => codexSessionInfo(nativeId),
  listSubagents: (nativeId) => codexSubagents(nativeId),
  backgroundRuns: codexBackgroundRuns,
  readHistory: fullHistory,
  // The thread's rollout (a key's private ones too: readThread reads those itself).
  storeFile: async (nativeId) => {
    const path = (await readThread(nativeId).catch(() => undefined))?.path;
    return typeof path === "string" ? path : undefined;
  },
  storedContext: (nativeId) => codexStoredContext(nativeId),
  planUsage: codexPlan,
  housekeeping,
  usageStores: () => [{ dir: join(CODEX_HOME, "sessions") }, { dir: join(CODEX_HOME, "archived_sessions") }, { dir: join(DATA_DIR, "codex-keys"), private: true }],
  storedBilling: (nativeId) => codexStoredBilling(nativeId),
  watchHistory: (nativeId, projectPath, onChange) => watchThread(nativeId, projectPath, onChange, fullHistory),

  /**
   * A thread's own settings (what it last ran with); for a folder, Codex's config. Shown before the
   * session starts, and never sent back to the thread: it keeps its own (driver.ts).
   */
  async defaults(projectPath, nativeId): Promise<StartOpts> {
    if (nativeId) {
      // An existing thread: its own settings, else what Tether last saw of them, else unknown. Never
      // Codex's config (not what the thread has), which would also become the TUI's launch flags.
      const own = await threadSettings(nativeId).catch(() => null);
      // Default picked in Tether, and still running the default model: shown as Default.
      if (own?.model && remembered(nativeId)?.modelAlias === "default") {
        const def = (await fetchModels().catch(() => [] as CodexModel[])).find((m) => m.isDefault)?.id;
        if (def === own.model) return { ...own, model: "default" };
      }
      if (own) return own;
      const r = remembered(nativeId);
      const { at: _, ...seen } = (r?.applied ?? r?.start ?? {}) as StartOpts & { at?: number };
      if (own === null || r) return { ...seen, permissionMode: seen.permissionMode ?? UNKNOWN_MODE };
    }
    const r: any = await call("config/read", { cwd: projectPath }).catch(() => undefined);
    const c = r?.config ?? {};
    const mode = modeOf(c.approval_policy ?? "on-request", c.sandbox_mode ?? "workspace-write");
    return {
      ...(typeof c.model === "string" ? { model: c.model } : {}),
      ...(typeof c.model_reasoning_effort === "string" ? { effort: c.model_reasoning_effort } : {}),
      ...(mode ? { permissionMode: mode } : {}),
    };
  },

  start: (projectPath, nativeId, opts, sink) => CodexDriver.open(nativeId, projectPath, opts, sink, false),
  resume: (nativeId, projectPath, opts, sink) => CodexDriver.open(nativeId, projectPath, opts, sink, true),

  async listCommands(projectPath, driver) {
    if (driver instanceof CodexDriver) return driver.commands();
    return commandList(enabledSkills(await call("skills/list", { cwds: [projectPath] })));
  },
  commandRoute: codexCommandRoute,
  terminalCommands: CODEX_TERMINAL_COMMANDS,

  async listModels() {
    return modelList(await fetchModels().catch(() => []));
  },

  /** Codex picks thread ids: the thread is made now, in the daemon, and its driver takes it. */
  newId: (projectPath, opts) => createThread(projectPath, opts),

  /** A thread with no rollout can't be joined again (thread/resume: "no rollout found"): a new one takes over. */
  async renew(projectPath, { permissionMode, ...rest }) {
    const opts = { ...rest, ...(knownMode(permissionMode) ? { permissionMode } : {}) };
    return { nativeId: await createThread(projectPath, opts), opts };
  },
  noStore: codexNoStore,
  // stopAll, when no driver is attached: the thread's own app-server (an API source's private one,
  // else the shared daemon), its running turn found as the driver does (driver.ts latestTurn).
  async interruptDetached(nativeId) {
    const source = remembered(nativeId)?.source;
    // Never starts a daemon: one that isn't running runs no turn.
    let rpc: CodexRpc;
    try {
      rpc = await CodexRpc.connect("tether-stop-all", source ? sourceSocket(source) : DAEMON_SOCKET);
    } catch (e: any) {
      if (/isn't running/.test(String(e?.message))) return;
      throw e;
    }
    try {
      const t: any = await rpc.call("thread/turns/list", { threadId: nativeId, limit: 1, sortDirection: "desc", itemsView: "summary" }, 10_000);
      const turn = t?.data?.[0];
      if (turn?.status === "inProgress") await rpc.call("turn/interrupt", { threadId: nativeId, turnId: turn.id }, 10_000);
    } finally {
      rpc.close();
    }
  },

  // Terminal (SPEC §8, shared): Codex's TUI joins the same thread through the daemon (`--remote`;
  // without it the TUI runs its own app-server and finds the thread "open in another app"), beside
  // Tether's connection. Approvals stay routed to clients, so Tether and the TUI both ask; the
  // permissions are the thread's: remote resume rejects CLI permission overrides. No update
  // prompt: it would block the TUI.
  terminalCommand(nativeId, _projectPath, opts) {
    const source = remembered(nativeId)?.source;
    assertThreadSource(source, opts.credential);
    const remote = source ? `unix://${sourceSocket(source)}` : process.env.CODEX_DAEMON_SOCKET || process.env.CODEX_HOME ? `unix://${DAEMON_SOCKET}` : "unix://";
    const argv = [HARNESS_BINS.codex, "resume", "--remote", remote, nativeId, "-c", "check_for_update_on_startup=false"];
    argv.push("-c", `model_provider=${toml(source ? sourceProvider(source.source) : "openai")}`);
    const model = opts.model && opts.model !== "default" ? opts.model : opts.credential?.deployment;
    if (model && model !== "default") argv.push("-m", model);
    if (opts.effort) argv.push("-c", `model_reasoning_effort=${toml(opts.effort)}`);
    // tmux may have inherited provider keys long before this runner started.
    const remove = new Set(["OPENAI_API_KEY", "CODEX_API_KEY", "AZURE_OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "TETHER_GATEWAY_KEY", "AWS_BEARER_TOKEN_BEDROCK"]);
    for (const name of Object.keys(process.env)) if (/^(OPENAI_|AZURE_|ANTHROPIC_|TETHER_GATEWAY_)/.test(name) || (source?.source === "bedrock" && name.startsWith("AWS_"))) remove.add(name);
    if (!source) remove.add("TETHER_CODEX_API_KEY");
    const command = opts.credential ? ["env", ...[...remove].flatMap((name) => ["-u", name]), ...argv] : argv;
    if (!source) return { argv: command, quit: CODEX_QUIT };
    // The proxy's bearer is read from its private file inside the pane, never put on a command
    // line or in tmux's -e (both are readable by every local user while they run).
    const withBearer = ["sh", "-c", 'TETHER_CODEX_API_KEY="$(cat "$0")"; export TETHER_CODEX_API_KEY; exec "$@"', privateBearerFile(source), ...command];
    return { argv: withBearer, env: { CODEX_HOME: sourceHome(source) }, quit: CODEX_QUIT };
  },
};
