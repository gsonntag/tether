// What the session core needs from a harness (SPEC §6). Adapters translate their harness's store
// and stream into the shared transcript shapes; they never talk to the UI or the relay. The core
// branches only on `capabilities`, never on the harness id.

import type { Attachment } from "../../../shared/attachments";
import type { CommandRoute, HarnessCommand } from "../../../shared/commands";
import type { BillingSource, CredentialSource } from "../../../shared/credentials";
import type { CredentialSnapshot } from "../credentials";
import type { ToolGate } from "./toolGates";
import type { SessionCost } from "../../../shared/costs";
import type { Level, PortableItem } from "../../../shared/move";
import type { Billing, ContextUse, PlanUsage, HarnessCapabilities, HarnessId, LiveState, ModelList, Msg, ProjectInfo, Request, SessionEvent, SessionSummary, ToolPart } from "../../../shared/transcript";

/** Transcript events a driver reports. The core numbers them (seq) and keeps the transcript. */
export type TranscriptEvent = Extract<SessionEvent, { type: "msg" | "delta" | "tool" | "reset" }>;

export interface StartOpts {
  /** Rejoin a persistent process to observe its original turn after a runner restart. No send. */
  observe?: boolean;
  /** Ephemeral runner-only credential snapshot. Never persist or report this object. */
  credential?: CredentialSnapshot;
  /** A runner-selected provider model that must still exist when the thread is made. */
  sourceModel?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  /**
   * defaults() only: when the session's own store recorded `permissionMode` (ms). A mode changed in
   * the harness's own UI after Tether last touched the session wins over the one Tether kept.
   */
  permissionModeAt?: number;
  /**
   * A side chat (SPEC §16a): the harness refuses anything but reading, whatever its mode and the
   * person's own settings allow. A harness whose read-only mode is enforced by itself needs nothing more.
   */
  readOnly?: boolean;
  /** Provisional fallback start: adapter holds disk writes (billing/plans) until driver.commit() (O4). */
  provisional?: boolean;
}

/**
 * How a permission request ended (SPEC §7): what the driver tells the harness. An allowed question
 * carries one answer per question; `mode` switches the permission mode with the approval (one of
 * the request's `approveAs`). A denial says why, for the model to read; `interrupt` also stops the
 * turn (a plain "Deny", as declining in the harness's own UI does).
 */
export type Decision = { allow: true; answers?: string[]; mode?: string } | { allow: false; reason: string; interrupt?: boolean };

/** What a driver asks: a Request without the fields the core fills in. */
export type RequestAsk = Omit<Request, "id" | "sessionId" | "openedAt" | "inputTruncated" | "agent">;

/**
 * The abort reason a driver gives a request's signal when the harness says it was answered
 * somewhere else (Codex's own TUI, SPEC §6): it closes as resolved elsewhere, not cancelled.
 */
export const RESOLVED_ELSEWHERE = "resolved-elsewhere";

/** Confirmed identity of the account that produced a usage window (R5'/G4/O3'). */
export interface PlanIdentity {
  accountId?: string;
  email: string;
  organization: string;
}

/** Thrown when a queued drain collides with an in-flight fallback hop or handoff gate (Q1'). */
export class QueueDeferred extends Error {
  constructor() {
    super("Deferred until fallback hop finishes.");
    this.name = "QueueDeferred";
  }
}

/** Hooks passed into Driver.send for provisional fallback hops (R6.4). */
export interface SendHooks {
  /** Checked at the last moment before handing the turn to the harness (after auth confirmation). Returning false cancels without enqueueing. */
  /** Synchronous, and the driver hands the turn over in the same step: no await may come between. */
  beforeEnqueue?: () => boolean;
  /** Called once the harness has accepted the turn (resending is no longer safe). */
  onEnqueued?: () => void;
}

/** A send that Stop cancelled before it reached the harness: nothing went out. */
export class SendCancelled extends Error {
  constructor() {
    super("Stopped before it went out.");
  }
}

/** A subagent the driver saw start: it becomes a child session (SPEC §6a). */
/**
 * How a subagent ended, when the main session needs to know: the plan limit stopped it (a background
 * one) before it finished, and the id its main agent resumes it by (Claude Code: SendMessage `to`).
 */
export interface SubagentEnd {
  planLimit: true;
  resumeId: string;
}

export interface SubagentStart {
  /** the child's native id, unique within the harness */
  nativeId: string;
  /** the tool call in the parent that started it */
  parentToolId: string;
  title: string;
  agentType?: string;
  /** its prompt, shown as its first message */
  prompt?: string;
}

/**
 * Where a driver reports. One per session; a subagent gets its own (from `subagent`), so its
 * turns land in its own transcript.
 */
export interface Sink {
  /** A cumulative API cost epoch; replays of the same id replace its previous report. No keys. */
  cost?(report: SessionCost & { id: string }): void;
  event(e: TranscriptEvent): void;
  /** the message as the transcript has it now (to build an upsert from) */
  message(id: string): Msg | undefined;
  state(patch: Partial<Omit<LiveState, "mode" | "requests" | "queue">>): void;
  /**
   * A permission prompt or question: the broker decides (SPEC §7). Abort `signal` when the harness
   * no longer waits (the turn stopped): the request closes as cancelled, or as resolved elsewhere
   * with the reason RESOLVED_ELSEWHERE. The promise then settles with a denial nobody reads.
   */
  request(r: RequestAsk, signal?: AbortSignal): Promise<Decision>;
  /** the harness reported the account's plan limits: partial, merged into what's known */
  plan?(p: PlanUsage, identity?: PlanIdentity): void;
  /** The login/account this process started under has changed since (Q2): what it reports about the plan is stale, on disk too. */
  stale?(): boolean;
  /**
   * The turn failed on the harness's own signal that the plan is exhausted (SPEC §10), never on a
   * short rate limit or any other failure. `resetsAt` (ms) if the signal says.
   */
  limitReached?(hit: { resetsAt?: number }): void;
  /** A terminal transient throttle, after the harness's own retries finished. */
  rateLimited?(hit: { retryAt?: number }): void;
  /** the native id became known or changed (a new session's id comes with the harness's first answer) */
  nativeId?(id: string): void;
  /** a subagent started under this session: its sink */
  subagent(s: SubagentStart): Sink;
  /** a subagent of this sink's session ended; `how` when the plan limit stopped a background one (SPEC §10) */
  ended?(how?: SubagentEnd): void;
  /** the harness reports the main agent sent this subagent a message (subagents.steer "via-parent") */
  relayed?(nativeId: string): void;
  /** the main agent's turn ended, and only background work keeps the session running: Driver.onlyBackground */
  mainFree?(): void;
  /** Driver.onlyBackground changed */
  mainChanged?(): void;
  /**
   * A tool call is about to run (core/toolGates.ts): the harness holds it until this settles. Never
   * rejects, and settles within STEP_WAIT_MS whatever listeners do. Call it for every call the
   * hook sees; listeners pick the ones they want.
   */
  beforeTool?(t: ToolGate): Promise<void>;
  /** A tool call ended. `afterOnly`: the harness has no `before` for it (Codex, decision 9). Not awaited */
  afterTool?(t: ToolGate & { ok: boolean; afterOnly?: boolean }): void;
}

export interface Driver {
  /** Actual credential revision of the process, including a rejoined process on an older key. */
  readonly credentialRevision?: string;
  /** Confirmed account identity of a subscription process, for identity-tagged usage windows. */
  readonly accountIdentity?: PlanIdentity;
  readonly nativeId: string;
  /**
   * Starts a turn. `attachments` are files under the runner's attachments folder; the text already
   * lists them (shared/attachments.ts withAttachments), and images the harness reads natively go to
   * it as images too.
   */
  /** `shown`: the session's settings as Tether shows them (a driver that pins them on the turn: pinsSettings) */
  send(text: string, attachments?: Attachment[], shown?: StartOpts, hooks?: SendHooks): Promise<void>;
  /** Resolves once the started driver is ready to accept input (startup-ready commit for no-resend hops). */
  ready?(): Promise<void>;
  /** Flushes adapter-side writes held during a provisional start (O4). */
  commit?(): void;
  /** the harness takes the shown settings with each turn (turn/start), so a turn Tether starts runs exactly them */
  readonly pinsSettings?: boolean;
  /** a message into the running turn (capabilities.canSteer) */
  steer?(text: string, attachments?: Attachment[]): Promise<void>;
  interrupt(): Promise<void>;
  setModel(model: string): Promise<void>;
  setEffort?(effort: string): Promise<void>;
  setPermissionMode(mode: string): Promise<void>;
  /** stops one running subagent (capabilities.subagents.stop) */
  stopSubagent?(nativeId: string): Promise<void>;
  /** moves a foreground subagent or command, started by this tool call, to the background (capabilities.subagents.background) */
  backgroundSubagent?(toolId: string): Promise<void>;
  /** the main agent is free and only background work keeps the session running: a message starts its next turn now */
  onlyBackground?(): boolean;
  /** Ends the commands in background terminals running with more access than the session shows. */
  stopBackground?(): Promise<void>;
  /** a message into a running subagent's turn, as the person (capabilities.subagents.steer "direct") */
  steerSubagent?(nativeId: string, text: string, attachments?: Attachment[]): Promise<void>;
  /**
   * capabilities.subagents.steer "via-parent" (SPEC §6a): the message that asks the main agent to
   * pass `text` on to the subagent, and whether a tool call of the main agent's is that delivery
   * (a harness that reports deliveries instead says so through the sink: `relayed`).
   */
  relayMessage?(nativeId: string, text: string): string;
  relayedBy?(nativeId: string, tool: ToolPart, text?: string): boolean;
  /** the harness's own TUI is about to join this live session (capabilities.terminal "shared") */
  beforeTerminal?(): Promise<void>;
  /** whether this text is one of the session's commands (capabilities.commands): it waits for the turn, never steers */
  isCommand?(text: string): Promise<boolean>;
  /**
   * This name in the harness's last list of commands (a custom command, a skill): a TUI-only name's
   * terminal route doesn't hide it, nor does a Tether stand-in hide a custom command or skill (theirs).
   */
  lists?(name: string): HarnessCommand | undefined;
  /** a command route's own call in the harness (CommandRoute `harness`: OpenCode's /undo, /redo), no turn; what it did, in a line */
  command?(name: "undo" | "redo", args: string): Promise<string>;
  /** a turn is running in the harness right now (one another client started, found on joining) */
  turnRunning?(): boolean;
  /** work still running after the turn (background subagents, shells): the session isn't idle-closed */
  busy(): boolean;
  close(): Promise<void>;
  /** Retire an owned idle backing process. Never used for runner shutdown or a live TUI. */
  retire?(): Promise<void>;
  /** the process ended by itself (crashed, logged out, …): `error` says why when known */
  onExit?: (error?: string) => void;
}

/** One move into a new session (SPEC §15): `nativeId` is empty, from `newId`. */
export interface ImportRequest {
  nativeId: string;
  projectPath: string;
  title: string;
  /** the conversation, oldest first; the first is Tether's own opening */
  items: PortableItem[];
}

/**
 * What a harness does to move sessions (SPEC §15): written once, it works with every other harness,
 * as all of them go through the neutral format in shared/move.ts. `capabilities.move` says which
 * route it has.
 */
export interface AdapterMove {
  /** The whole transcript with what `readHistory` leaves out (compaction summaries). Absent: readHistory. */
  exportHistory?(nativeId: string, projectPath: string): Promise<Msg[]>;
  /** Puts the items in the new session's history, and its title. Throws, leaving nothing, when it can't. */
  importHistory?(r: ImportRequest): Promise<void>;
  /** Whether the imported history is really there (the check after `importHistory`). */
  imported?(r: ImportRequest): Promise<boolean>;
  /** Names a session started by the context route. */
  /** This thread takes over that one's session (capabilities.sourceCarry): its transcript comes first. */
  carried?(nativeId: string, from: string): void;
  /** Drops a thread made for a source change that didn't happen. */
  discard?(nativeId: string): Promise<void>;
  setTitle?(nativeId: string, projectPath: string, title: string): Promise<void>;
  /** The harness's own modes, each with its level. */
  modes: { mode: string; level: Level }[];
  /** A mode's level, for one not in `modes` (a combination); undefined: unknown, which is the safest. */
  levelOf?(mode: string): Level | undefined;
  /** The model's context window in tokens, when known. */
  contextWindow?(model: string | undefined): Promise<number | undefined>;
  /** A client outside Tether is running a turn on it. */
  busy?(nativeId: string): Promise<boolean>;
}

/** One fork (SPEC §16): `upTo` is a transcript message id, a fork point (shared/fork.ts); absent, all of it. */
export interface ForkRequest {
  nativeId: string;
  projectPath: string;
  upTo?: string;
  title: string;
  /** a side chat's fork (SPEC §16a): made the way a read-only session is loaded (StartOpts.readOnly) */
  readOnly?: boolean;
}

/** Forking sessions (SPEC §16); with `capabilities.fork`. */
export interface AdapterFork {
  /**
   * A new session in the harness's store with this one's conversation, the original untouched.
   * Starts no turn and bills nothing. Throws, leaving nothing, when it can't. Returns its native id.
   */
  fork(r: ForkRequest): Promise<string>;
  /** The harness can't fork this one itself (Codex: a thread on a key's private app-server, or with history brought in): its history is copied (§15's import) instead. */
  copyInstead?(nativeId: string): boolean;
  /** Removes a fork the module couldn't finish making (adopting it failed). */
  discard?(nativeId: string, projectPath: string): Promise<void>;
}

/** The billing sources a harness can run on (SPEC "Credentials and billing safety"). */
export interface AdapterBilling {
  /** the keys it can use */
  keys: CredentialSource[];
  /** what a source is called on this harness, before anything confirms it */
  label(source: BillingSource): Billing;
  /** the harness reports a subscription login. Read-only */
  loggedIn(): Promise<boolean>;
  /** cached confirmed identity of the primary subscription login, when known (no extra spawn when cached) */
  primaryIdentity?(): Promise<PlanIdentity | undefined>;
  /** what its own records say a session with nothing saved draws from */
  recorded?(nativeId: string, projectPath: string): BillingSource | undefined;
}

/**
 * Tether's own MCP server for every session's agent (the peers module): a stdio command the harness
 * runs beside the agent. `env` is its environment for one session; a harness that only learns the
 * id after starting the thread (Codex) asks for `<harness>:*`, and the server takes the thread from
 * the call's `_meta` instead.
 */
export interface ToolServer {
  name: string;
  command: string;
  args: string[];
  env(sessionId: string): Record<string, string>;
  /** how long one call may take (an ask waits for the answer) */
  timeoutMs: number;
  /** what's added to the system prompt (Claude) or developer instructions (Codex) of each session that gets it, read at each process start */
  instructions?(): string;
}

export interface Adapter {
  id: HarnessId;
  /** Gives every session this harness starts from now on Tether's MCP server. Returns the function that takes it away. */
  toolServer?(server: ToolServer): () => void;
  /**
   * A call to Tether's MCP server that names its session the harness's own way (a wildcard
   * identity): whether that session is making a call of `tool` now. Absent: the harness's word stands.
   */
  verifyToolCall?(nativeId: string, tool: string): Promise<boolean>;
  capabilities: HarnessCapabilities;
  /** Absent: it has no choice of source, and its sessions are on its own login. */
  billing?: AdapterBilling;
  available(): Promise<boolean>;
  // discovery and history: read-only, no process
  listProjects(): Promise<ProjectInfo[]>;
  /** sessions with activity since `since` (all when absent); `projectPath` narrows to one folder */
  listSessions(opts?: { projectPath?: string; since?: number }): Promise<SessionSummary[]>;
  /** one session's summary (title, folder, times) when it is stored */
  sessionInfo(nativeId: string, projectPath?: string): Promise<SessionSummary | undefined>;
  /**
   * When the session's store last changed (ms), for a harness whose process can outlive the runner
   * (a crash): Tether waits for it to go quiet before continuing a cut-off turn (SPEC §4).
   */
  storeChangedAt?(nativeId: string, projectPath: string): number | undefined;
  /** A read-only store revision for refusing a saved retry after another client changed history. */
  storeRevision?(nativeId: string, projectPath: string): string | undefined;
  /** whether a stored session left something running in its harness (read-only: joins nothing) */
  backgroundRuns?(nativeId: string): Promise<boolean>;
  /** a session's stored subagents, as child summaries */
  listSubagents(nativeId: string, projectPath: string): Promise<SessionSummary[]>;
  readHistory(nativeId: string, projectPath: string): Promise<Msg[]>;
  /** The file the harness keeps the session's transcript in (one JSON entry per line), for reading it raw (search); undefined when there's none. */
  storeFile?(nativeId: string, projectPath: string): Promise<string | undefined>;
  /** A session whose store holds no conversation, only local commands (/exit, /clear typed in an untouched TUI). */
  neverStarted?(nativeId: string, projectPath: string): Promise<boolean>;
  /**
   * The session's store on its permission mode: how many mode entries it has, and the last one's mode.
   * Claude writes one with each turn and when it exits, so Shift+Tab alone reaches it only then.
   */
  storedMode?(nativeId: string, projectPath: string): Promise<{ mode?: string; entries: number }>;
  /** The session's context as its store has it (SPEC §5). Undefined: not known. Starts nothing. */
  storedContext?(nativeId: string, projectPath: string): Promise<ContextUse | undefined>;
  /** What a stored session drew from on its latest start: unknown if that wasn't recorded. */
  storedBilling?(nativeId: string, projectPath: string): Promise<Billing>;
  /** The account's plan limits, as far as they're known without a turn (SPEC §5). Starts nothing. */
  planUsage?(): Promise<PlanUsage | undefined>;
  /** Identity-tagged plan usage for a specific source (main login or extra account), read-only. */
  planUsageFor?(source?: BillingSource): Promise<{ plan: PlanUsage; identity?: PlanIdentity } | undefined>;
  /** All persisted identity-tagged plan windows to load at startup (G4). */
  storedPlans?(): Record<string, { identity: PlanIdentity; plan: PlanUsage }>;
  /** Where the harness keeps its session logs, for Settings → Usage (`private`: a home only Tether's API-key threads use). Read-only. */
  usageStores?(): { dir: string; private?: boolean }[];
  /**
   * The harness's own upkeep, once at runner start after sessions are rejoined, terminals readopted
   * and queues restored (Codex: private hosts nothing uses, and its homes' disposable files).
   * `attached`: whether Tether is on that native session now (a driver, one starting, or its TUI).
   * Returns its stop, called when the runner stops.
   */
  housekeeping?(attached: (nativeId: string) => boolean): (() => void) | void;
  /** What a stored session drew from on its latest start and when (ms), as Tether recorded it; undefined if it didn't. */
  latestStart?(nativeId: string): { kind: Billing["kind"]; label?: string; at: number } | undefined;
  /** calls onChange with the whole transcript whenever the store changes; returns the stop function */
  watchHistory(nativeId: string, projectPath: string, onChange: (msgs: Msg[]) => void): () => void;
  /**
   * The settings a stored session has, for its live state before it starts: the harness's own config
   * for the folder, or (`nativeId`, for a harness that keeps settings per session) that session's.
   */
  defaults(projectPath: string, nativeId?: string): Promise<StartOpts>;
  /**
   * For a harness Tether always tells its model and effort (Claude): what it runs with where they're
   * neither set in Tether nor known from `defaults`, each on its own. Absent: left to the harness.
   */
  unset?: { model: string; effort: string };
  /**
   * A one-shot side query (a commit message, a PR's text): `prompt` to a small model on the session's
   * own source (`credential`), confirmed before it goes out, with no tools, nothing saved and no turn
   * in any transcript. Rejects when it can't (a source it doesn't do this on, no answer in time).
   * `onCost`: what it cost on a key, for the session's API ledger.
   */
  ask?(projectPath: string, prompt: string, opts: { credential?: CredentialSnapshot; system: string; timeoutMs: number; onCost?: (c: SessionCost) => void }): Promise<string>;
  // live driving
  start(projectPath: string, nativeId: string, opts: StartOpts, sink: Sink): Promise<Driver>;
  resume(nativeId: string, projectPath: string, opts: StartOpts, sink: Sink): Promise<Driver>;
  listModels(driver?: Driver, credential?: CredentialSnapshot): Promise<ModelList>;
  /**
   * capabilities.commands: what the session has now, from its process when live, else for the
   * folder (a stored session, or a draft's listFolderCommands with no session at all; that must
   * create nothing, no conversation either). `credential`: the source picked for it, a Claude
   * account's (its own config folder), when it's one.
   */
  listCommands?(projectPath: string, driver?: Driver, credential?: CredentialSnapshot): Promise<HarnessCommand[]>;
  /**
   * capabilities.commands: the harness's TUI-only commands the menu shows (SPEC §9 Commands, classes
   * C and D), each `terminal`: "opens" (picked, it's typed in the harness's terminal) or "needs".
   * Hardcoded: no harness reports which of its commands only its TUI can do.
   */
  terminalCommands?: HarnessCommand[];
  /** capabilities.commands: a typed command the core answers itself; undefined: it goes to the harness */
  commandRoute?(name: string, args: string): CommandRoute | undefined;
  /**
   * Whether a model id in this harness's transcripts is one of its own (Claude: "claude-…"), so a
   * model picked in its TUI can be carried back to the session. Absent: any.
   */
  ownModel?(model: string): boolean;
  /** where settings change in this harness's own TUI, for a refusal while it drives ("/model, Shift+Tab") */
  terminalSettingsHint?: string;
  /**
   * A new session's native id: chosen by Tether (Claude: a UUID; SPEC §6 terminal), or made by the
   * harness when it picks its own ids (Codex: a thread in its daemon, which `start` then joins).
   */
  newId(projectPath: string, opts: StartOpts): string | Promise<string>;
  /**
   * For a harness that can't start a new session's id a second time (Codex: a thread with nothing on
   * disk can't be joined once its connection closes): a new id for the same folder, and the settings
   * it starts with.
   */
  renew?(projectPath: string, opts: StartOpts): Promise<{ nativeId: string; opts: StartOpts }>;
  /** The harness knows the id but has stored nothing under it (Codex: a thread without a rollout). */
  noStore?(nativeId: string): Promise<boolean>;
  /**
   * Whether the harness has stored anything under a new session's id, so it can only resume it, even
   * a store `sessionInfo` doesn't list (Claude: a TUI where only local commands were typed, /hooks,
   * whose store no list shows, yet `--session-id` refuses the id: "already in use"). Absent:
   * `sessionInfo` says.
   */
  idTaken?(nativeId: string, projectPath: string): Promise<boolean>;
  // terminal mode (SPEC §8): how to run the harness's own TUI on a session, in tmux
  terminalCommand(nativeId: string, projectPath: string, opts: TerminalOpts): TerminalLaunch;
  /**
   * Stops a turn on a session no driver is attached to, where another client (a shared terminal's
   * TUI) may be running one: stopAll. Resolves once the harness was asked (or nothing ran); throws
   * when it couldn't be asked. Harnesses whose TUIs are handoffs don't need it (the TUI is quit).
   */
  interruptDetached?(nativeId: string, projectPath: string): Promise<void>;
  /** Async, read-only source preflight, only when a TUI is actually about to start. */
  prepareTerminal?(nativeId: string, projectPath: string, opts: TerminalOpts): Promise<Billing>;
  /** moving sessions to and from this harness (SPEC §15); with `capabilities.move` */
  move?: AdapterMove;
  /** forking sessions (SPEC §16); with `capabilities.fork` */
  fork?: AdapterFork;
}

export interface TerminalOpts extends StartOpts {
  /** a new session: the TUI creates it under `nativeId` (Claude: --session-id) instead of resuming */
  fresh?: boolean;
  /**
   * Where the TUI reports "needs you" and its mode (handoff harnesses, SPEC §8): the adapter
   * wires its harness's own hooks to POST there (terminal/hooks.ts).
   */
  report?: { socketPath: string; sessionId: string; tui?: string };
}

/**
 * What a TUI's screen shows (tmux capture-pane): `idle` at its prompt with nothing running; `busy`
 * working; `asking` a question; `picker` one of the harness's own menus (/model: nobody is asked
 * anything); `unknown` anything else (starting, a full-screen view).
 */
export interface ScreenRead {
  state: "idle" | "busy" | "asking" | "picker" | "unknown";
  /** what is typed at the prompt (idle or busy), when the harness can tell */
  input?: string;
  /** the prompt's mode (idle or busy): `normal`, or a shell line, a recalled prompt, a history search, vim's NORMAL mode */
  prompt?: "normal" | "shell" | "history" | "search" | "vim";
  /** the permission mode its status line shows (idle or busy), when the harness can tell */
  mode?: string;
  /** its status line shows background shells: quitting stops them */
  background?: boolean;
}

/** One step of quitting a TUI: tmux key names, literal text, or a pause. */
export type QuitStep = { keys: string[] } | { text: string } | { waitMs: number };

export interface TerminalLaunch {
  /** The source the harness confirmed during this launch's preflight. Contains no credential. */
  billing?: Billing;
  argv: string[];
  env?: Record<string, string>;
  /** how to ask the TUI to quit (Back to Tether); the core kills it if it hasn't after a while */
  quit?: QuitStep[];
  /** a clean way to quit when the TUI sits at its plain, empty prompt (Claude: /exit) */
  quitAtPrompt?: QuitStep[];
  /**
   * Reads the TUI's screen (tmux capture-pane). Tether doesn't follow the TUI's turns; the screen
   * only says whether a question is up (Needs you after a runner restart; it clears once the prompt
   * shows again) and whether the TUI sits at an empty prompt (a clean quit).
   */
  screen?: (screen: string) => ScreenRead;
}
