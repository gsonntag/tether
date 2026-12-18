// The transcript and live state of a session, as every harness is shown (SPEC §5). Adapters
// translate their harness's own store and stream into these shapes; the UI renders only these.

import type { NoticeAction } from "./commands";
import type { FallbackChain } from "./fallbackChain";
import type { Attachment } from "./attachments";
import type { ForkedFrom } from "./fork";
import type { StartedFrom } from "./peerLink";
import type { SessionCost } from "./costs";
import type { BillingSource } from "./credentials";
import type { ShellRun } from "./shellRun";
import type { Watcher, WatchingSummary } from "./watchers";

export type HarnessId = "claude" | "codex" | "antigravity" | "opencode";

/**
 * What a Claude session runs with when its model or effort isn't known (each on its own): always
 * sent to Claude Code, so what's shown is what runs. The only place these are spelled out.
 */
export const CLAUDE_UNSET = { model: "claude-opus-5-5", effort: "medium" };

export const HARNESS_LABELS: Record<HarnessId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
};

/** The agent as a sentence names it: "Claude is working…", "Codex wants to run a command". */
export const AGENT_NAMES: Record<HarnessId, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
};

/** The agent's name for a session id (`codex:…` -> "Codex"). */
export const agentOf = (sessionId: string | undefined): string => AGENT_NAMES[(sessionId?.split(":")[0] ?? "") as HarnessId] ?? "Claude";

/**
 * What a harness does better or differently (SPEC §2.5, §6, §6a). The core and the UI branch only
 * on these, never on the harness id.
 */
export interface HarnessCapabilities {
  /** a message can go into a running turn */
  canSteer: boolean;
  /** "handoff": the TUI takes over the session; "shared": the TUI joins the live thread */
  terminal: "handoff" | "shared";
  /**
   * The harness's TUI reports "needs you" through hooks (Claude Code).
   * Without this (Antigravity), terminal attention is read from the screen.
   */
  terminalHooks?: boolean;
  subagents: {
    /** subagents show as child sessions with their own transcript */
    view: boolean;
    /** a running subagent can be stopped on its own */
    stop: boolean;
    steer: "direct" | "via-parent" | false;
    /** a foreground subagent, which the main agent is waiting for, can move to the background */
    background?: boolean;
  };
  /**
   * The harness keeps sessions running itself, outside the runner (Codex's daemon): a turn running
   * when the runner stopped goes on, and the runner rejoins it when it starts again.
   */
  persistent?: boolean;
  /**
   * When a setting changed during a turn takes effect: "now" (default; Claude Code applies it to the
   * running turn) or "nextTurn" (Codex fixes a turn's settings when it starts). With "nextTurn" the
   * running turn's own values show beside the change (LiveState.turnSettings).
   */
  settingsApply?: "now" | "nextTurn";
  /** The harness reports commands and skills for the menu in the message box (SPEC §9 Commands). */
  commands?: boolean;
  /**
   * Tether shows this harness's sessions but can't drive them yet: no message box, this note in
   * its place (say where to carry on). Absent: sessions take messages.
   */
  transcriptOnly?: string;
  /** An existing session can change source from the next message. Absent: only Move does it. */
  sourceSwitch?: boolean;
  /**
   * With sourceSwitch: a thread can't cross sources, so a new one takes the history at that message
   * and takes the session's place (SPEC, Credentials and billing safety).
   */
  sourceCarry?: boolean;
  /**
   * Moving a session between harnesses (SPEC §15). `import`: "native", the harness takes a history
   * itself (Adapter.move.importHistory); "context", a new session gets the whole history as a file
   * and a summary. Absent: it can't be moved to or from.
   */
  move?: { import: "native" | "context" };
  /** A session can be forked: a new one with its conversation, or up to one of its messages (SPEC §16, Adapter.fork). */
  fork?: boolean;
  /** With fork: "end", only a whole conversation can be forked, with no turn running (no Fork from here). Absent: at any finished turn. */
  forkAt?: "end";
  /**
   * The permission mode a read-only session (a side chat, SPEC §16a) runs in. Its harness keeps it
   * read-only when started with StartOpts.readOnly: Claude Code `default` under a hook that denies
   * every tool but reading ones (plan mode alone lets a writing shell command through); Codex
   * `never+read-only`, its own sandbox, loaded with MCP servers and apps off.
   */
  readOnlyMode?: string;
}

// ---------- transcript ----------

export type ToolStatus = "running" | "done" | "error";
/** A tool call by what it does, whatever the harness names it. The UI renders tool cards by kind. */
/** `peer`: one of Tether's tools for talking to other sessions (tether_send, tether_ask, …) */
export type ToolKind = "shell" | "edit" | "write" | "read" | "search" | "fetch" | "todo" | "task" | "peer" | "other";

export interface ToolPart {
  type: "tool";
  id: string;
  name: string;
  kind: ToolKind;
  input: unknown;
  status: ToolStatus;
  output?: string;
  /** the command a shell call runs */
  command?: string;
  /** the file (or folder) a read, edit or write is about */
  path?: string;
  /** set when the call ran inside a subagent */
  parentToolId?: string;
  /** a call that started a subagent (kind "task"): the subagent's session (SPEC §6a) */
  childSessionId?: string;
  /** a command the agent waits on, which can move to the background (only means something while it runs) */
  canBackground?: boolean;
  /**
   * `output` was cut short (shared/limits.ts): its full length; `fullPart` fetches it. 0 (sent on
   * patches) means whole.
   */
  truncated?: number;
  /** with `truncated`: the output kept is its end (the newest), its start left out */
  cutStart?: boolean;
  /** `input` was cut short (long strings trimmed, or replaced by a preview); `fullPart` has it whole */
  inputTruncated?: boolean;
}

/**
 * `truncated` on any part: its content was cut short to keep frames small (shared/limits.ts),
 * and this is the full length (characters; for an image, the base64 length, with `data` empty).
 * `cutStart`: what's kept is the end (the newest text), the start left out; without it (runners
 * before it), the start is kept. The `fullPart` op returns the whole part.
 */
export type Part =
  | { type: "text"; text: string; truncated?: number; cutStart?: boolean }
  | { type: "thinking"; text: string; truncated?: number; cutStart?: boolean }
  | { type: "image"; mimeType: string; data: string; truncated?: number }
  | ToolPart;

export type Role = "user" | "assistant" | "notice";

export interface Msg {
  id: string;
  role: Role;
  parts: Part[];
  ts: number;
  /** assistant: the model that produced it */
  model?: string;
  /** notice: severity */
  level?: "info" | "warning" | "error";
  /** notice: when the plan resets (ms), shown in the reader's own time after the text */
  resetsAt?: number;
  /** notice: a scheduled message went out late; when it was scheduled for (ms; `ts` is when it went) */
  scheduledFor?: number;
  /** notice: a session it points to ("Open it") */
  link?: { sessionId: string; label: string };
  /** notice: what the page does for it (a command's answer the browser carries out, SPEC §9 Commands): its button */
  action?: NoticeAction;
  /** notice: the browser's id for the send that asked for `action` (protocol send `clientId`): that page does it at once */
  actionFor?: string;
  /** notice: Tether's answer to the command it answered itself (`tetherCommand`), that message's id */
  answers?: string;
  /** assistant: the turn ended in this error */
  error?: string;
  streaming?: boolean;
  /**
   * user: a turn the harness added that you didn't type (another session's message, a channel,
   * a subagent's report): who it's from. The UI shows it apart from your own messages.
   */
  origin?: { kind: string; name?: string; sessionId?: string; all?: boolean };
  /** user: a slash command as the harness stored it, not a prompt (which may start with "/" too) */
  localCommand?: boolean;
  /** user: a command Tether answered itself (SPEC §9 Commands, with localCommand): no turn, nor part of one */
  tetherCommand?: boolean;
  /** user: the browser's id for the send that made it (protocol send `clientId`); only while the runner holds it in memory */
  clientId?: string;
  /**
   * user: a message to a subagent that Tether passed on through the main agent (SPEC §6a,
   * subagents.steer "via-parent"): whether the main agent delivered it.
   */
  relay?: "sending" | "delivered" | "failed";
  /**
   * user: a `!` command you ran from the composer (shared/shellRun.ts), its card: `parts[0]` is a
   * shell tool part with the command and its output; this says where it is (running, queued for the
   * agent, sent).
   */
  shell?: ShellRun;
  /**
   * Parts at the start left out to keep the message small (shared/limits.ts): `parts` holds the
   * newest ones, `parts[0]` being the message's part `partsBefore`. Events (`delta`) and `fullPart`
   * count parts in the whole message; the ones left out can be fetched one by one with `fullPart`.
   */
  partsBefore?: number;
  /**
   * Runners before `partsBefore`: parts at the end left out, `parts` holding the first ones, and
   * parts[parts.length …] fetched with `fullPart`. Still read, no longer sent.
   */
  partsOmitted?: number;
  /** notice, on a session being exported (shared/move.ts): the summary a compaction left */
  compactSummary?: string;
  /**
   * The harness can't fork at this message (SPEC §16): history brought into the session from
   * elsewhere that isn't in its own store's turns (Codex: a move's import, a source change's earlier thread).
   */
  noFork?: true;
}

// ---------- live state ----------

export type SessionMode = "stored" | "live" | "terminal";
export type RunStatus = "idle" | "running" | "waiting";

/** One question of a question request, with the choices offered (the person may also type). */
export interface RequestQuestion {
  question: string;
  /** a short tag for it ("Color") */
  header?: string;
  options: { label: string; description?: string }[];
  /** several options may be picked */
  multiSelect?: boolean;
}

/**
 * An approval or question waiting for a person (SPEC §7). It shows in its own session and in every
 * session above it (a subagent's request shows in its parent too); `sessionId` is the one that asked.
 */
export interface Request {
  id: string;
  sessionId: string;
  kind: "approval" | "question";
  tool?: string;
  input?: unknown;
  /** the first question's text and options (`questions` has them all) */
  question?: string;
  options?: string[];
  questions?: RequestQuestion[];
  openedAt: number;
  /** `input` was cut short to travel (shared/limits.ts) */
  inputTruncated?: boolean;
  /** what the tool does, as the transcript's tool cards draw it */
  toolKind?: ToolKind;
  command?: string;
  path?: string;
  /** the tool call in the transcript this request is about */
  toolId?: string;
  /** a short line from the harness on what this is ("notes.txt") */
  title?: string;
  /** why the harness asks ("This command uses shell operators that require approval") */
  reason?: string;
  /** the harness asks for network access (Codex's network approvals) */
  network?: boolean;
  /** a denial can't carry a reason to whoever asks (a Codex subagent takes no input) */
  noReason?: boolean;
  /** a plan to approve (leaving plan mode), as markdown */
  plan?: string;
  /** ways to approve that also switch the permission mode ("Approve and accept edits") */
  approveAs?: Choice[];
  /** the mode a plain approval leaves the session in (approving a plan leaves plan mode) */
  approveMode?: string;
  /**
   * A plan whose harness isn't waiting inside a turn (Codex: its plan-mode turn has ended). Tether
   * answers it: approving leaves plan mode and sends "Implement the plan."; a denial's reason goes as
   * a message, and the agent stays in plan mode.
   */
  planFollowUp?: boolean;
  /** a policy step is still deciding it: shown, but there is nothing to answer yet */
  checking?: boolean;
  /** asked by a subagent: its title, for the parent's view */
  agent?: string;
}

/**
 * How a person answers a request (the `answerRequest` op). Approve: `allow`, optionally switching to
 * one of the request's `approveAs` modes. A question: `allow` with one answer per question (several
 * picks joined by ", "). Deny: `allow: false`, with a reason Claude reads, or none (which stops the
 * turn, as declining in the harness's own UI does). An approved plan can carry `notes` (the person's
 * comments), sent to the agent as a message after the approval.
 */
export type RequestAnswer = { allow: true; answers?: string[]; mode?: string; notes?: string } | { allow: false; reason?: string };

/** A message waiting to go out after the running turn (SPEC §9). */
export interface QueuedMessage {
  id: string;
  text: string;
  attachments?: Attachment[];
  queuedAt: number;
  /** `text` was cut to travel (shared/limits.ts capQueued): its full UTF-8 length; the runner has it whole */
  truncated?: number;
  /** a `!` command's output on its way to the agent: the command, and its card's message id */
  shell?: { command: string; cardId: string };
  /** a command Tether asked about first and you ran (answerCommand): it goes to the harness as typed */
  confirmed?: true;
  /** the page that queued it (protocol `clientId`): a command's answer is acted on there when it goes (Msg.actionFor) */
  clientId?: string;
  /**
   * Scheduled (SPEC §9 Scheduled sends): it goes at this time (ms, UTC), apart from the rest of the
   * queue: it neither waits for the other messages nor holds them. Kept once due, until it goes.
   */
  at?: number;
  /**
   * A scheduled message that came due but waits for you (Send now, a new time, or cancel): the runner
   * was off for more than a day after its time (`late`), its send or the turn before it failed, a
   * Stop came while it was due, a restart cut the turn before it off and didn't continue it, or the
   * rate limit retry it waited behind was cancelled (`retry`).
   */
  held?: "late" | "failed" | "stopped" | "restart" | "retry";
  /** Send now (`scheduleQueued` with null): due at once, never marked or held late */
  asap?: true;
}

export interface TerminalState {
  kind: "handoff" | "shared";
  /** Back to Tether is under way: the TUI was asked to quit */
  returning?: boolean;
  /** the TUI is waiting on the person (a permission prompt, a question): what it said */
  attention?: string;
  /** the TUI's status line shows background shells: quitting it stops them */
  background?: boolean;
}

/** How full the session's context is, in tokens, as the harness reports it (SPEC §5). */
export interface ContextUse {
  used: number;
  /** the context window */
  total: number;
}

/** A plan limit's window: how much of it is used, and when it starts over (ms). */
export interface PlanWindow {
  percent: number;
  resetsAt?: number;
  /** when the harness reported it (ms). Absent: not known */
  at?: number;
  /** the harness said this window refused a request (it's out, whatever the %) */
  exhausted?: boolean;
}

/** A single pool of plan limits when an account has separate limit pools (e.g. Gemini vs Other Models). */
export interface PlanPool {
  id: string;
  name: string;
  fiveHour?: PlanWindow;
  week?: PlanWindow;
  month?: PlanWindow;
}

/** The account's plan limits as the harness last reported them, the same for all its sessions (SPEC §5). */
export interface PlanUsage {
  fiveHour?: PlanWindow;
  week?: PlanWindow;
  month?: PlanWindow;
  /**
   * A report only: it names every window the account has, so one it leaves out is gone (a plan
   * switched to one without it). Absent: it may name just some, the rest stand.
   */
  complete?: boolean;
  /** Separate limit pools when the harness divides models into pools (e.g. Gemini vs Other Models). */
  pools?: PlanPool[];
}

/**
 * What a session draws from on its latest start, as its harness reported it (SPEC §5). `plan` is a
 * subscription, the only kind plan limits belong to.
 */
export interface Billing {
  source?: BillingSource;
  kind: "plan" | "apiKey" | "provider" | "unknown";
  label: string;
}
export const UNKNOWN_BILLING: Billing = { kind: "unknown", label: "Unknown" };

/** A bounded recovery wait. Payload and credentials stay on the runner. */
export interface RetryState {
  attempt: number;
  maxAttempts: number;
  extended?: true;
  nextAt: number;
  deadline: number;
  error: string;
}

export interface LiveState {
  retry?: RetryState;
  mode: SessionMode;
  status: RunStatus;
  /** the harness process is starting: "start" for a new session, "resume" for one with history */
  starting?: "start" | "resume";
  /** the model the session uses: an alias ("opus", "default") or a full id */
  model?: string;
  /** what `model` runs now, when the harness says (e.g. "claude-opus-5-5") */
  modelResolved?: string;
  effort?: string;
  permissionMode?: string;
  /** the context in use now, not what the session spent. Absent: not known, nothing is shown */
  context?: ContextUse;
  /** what it draws from. Absent: a runner that doesn't say, or a session that hasn't started */
  billing?: Billing;
  /** a source picked for the next process start, until the harness confirms it (`billing` stays what's confirmed) */
  nextBilling?: Billing;
  /** on Azure: a deployment picked while a turn ran, the model from the next send ("Next: <deployment>") */
  nextDeployment?: string;
  /** with a pending carried source change: the model picked for the new source ("Next model") */
  nextModel?: string;
  /** the last process start for nextBilling failed; the confirmed source is still current */
  sourceSwitchFailed?: boolean;
  /** ticked: when the plan runs out, the session switches to a key and resends (SPEC §10) */
  fallbackChain?: FallbackChain;
  fallbackWaiting?: boolean;
  /** Set while a provisional fallback switch is in flight (O5). */
  switching?: { step: number };
  /** Whether extended throttle retries are enabled. Absent if unavailable for this session. */
  retryThrottled?: boolean;
  /** the key this session last used or had picked: default when no fallback order is saved */
  lastKey?: BillingSource;
  /** Cumulative API-only session cost. Missing/partial data is never represented as a $0 total. */
  cost?: SessionCost;
  /** the harness account's plan limits (shown only on a `plan` session). Absent: nothing reported */
  plan?: PlanUsage;
  requests: Request[];
  queue: QueuedMessage[];
  /**
   * Set while the harness's TUI runs in a terminal (SPEC §8). "handoff": the session is in terminal
   * mode and the TUI drives it; "shared": the TUI joined the live thread beside Tether.
   */
  terminal?: TerminalState;
  /**
   * The terminal's TUI moved on to this session (/clear, /resume): the view follows it there.
   */
  continuedIn?: string;
  /**
   * Tether's /clear made continuedIn: the clientId of the send that asked ("" when no page did, a
   * queued one say). Only that page follows; others have the notice's link. Absent: every view
   * follows (the TUI's /clear).
   */
  continuedBy?: string;
  /** continuedIn replaced this session (a source change): there is nothing here to stay for */
  carried?: boolean;
  /**
   * Queued messages wait, untouched, while set (SPEC §8, §9): while the TUI drives (released by
   * Back to Tether), after Stop, after a failed turn, and after a turn cut off by a runner restart
   * (released when you send, or with Resume). `queueHeldBy` says why.
   */
  queueHeld?: boolean;
  queueHeldBy?: "terminal" | "stopped" | "restart" | "failed" | "setup";
  /**
   * A new worktree's setup (SPEC §4): while it runs, messages queue held ("setup"); when it fails
   * they stay held until you send something or Resume (Send anyway). Gone once it succeeds.
   */
  setup?: "running" | "failed";
  /**
   * Waiting for the agent from before a restart (SPEC §4): messages sent now queue, held, and
   * Resume can't release them until this clears.
   */
  restartWait?: boolean;
  /** messages that left the queue lately and how (the last few): sent to the harness, or cancelled */
  queueGone?: { id: string; how: "sent" | "cancelled" }[];
  /**
   * Settings changed while a turn runs, on a harness where that takes effect from the next turn
   * (capabilities.settingsApply "nextTurn"): what the running turn still runs with. Cleared when the
   * turn ends.
   */
  turnSettings?: {
    model?: string;
    effort?: string;
    permissionMode?: string;
    /** it has more access than the session now shows, or isn't known (Tether offers to stop it) */
    looser?: boolean;
    /** what runs with these: the turn, a subagent (which keeps its settings after the turn ends), or commands left in background terminals (which keep them too) */
    who?: "turn" | "subagent" | "background";
    /** "background": how many commands, and whether only some of them have these settings (the loosest are shown) */
    count?: number;
    mixed?: boolean;
    /** a subagent's: its session (Stop stops just it) */
    subagentSessionId?: string;
  };
  /** the main agent is free and this many of its subagents still run (never saved: it can't outlive them) */
  backgroundSubagents?: number;
  /**
   * What the session left running to wake it later (background commands, monitors, workflows,
   * scheduled wakeups; shared/watchers.ts), not counting subagents. Ephemeral like
   * backgroundSubagents: it ends with the process.
   */
  watching?: Watcher[];
  /** Tether's `!` shell commands still running; ephemeral like backgroundSubagents */
  shellsRunning?: number;
  /** why the session can't run right now (the harness failed to start, isn't signed in, …); the chat shows it as a notice */
  error?: string;
}

/** One row in the sidebar and Home. */
export interface SessionSummary {
  retry?: RetryState;
  cost?: SessionCost;
  /** The latest source confirmed by the harness; never inferred from configured credentials. */
  billing?: Billing;
  /** Kept out of Recent; still available from session search. */
  archived?: boolean;
  /**
   * The session runs in a worktree Tether made for it (New worktree, SPEC §4): that repo's main
   * checkout, so a list can group it under its project.
   */
  worktreeOf?: string;
  /** with worktreeOf: the worktree's branch */
  worktreeBranch?: string;
  /** with worktreeOf: made by hand, not by Tether, so never removed by it (archiving asks nothing) */
  worktreeHandMade?: boolean;
  /** When it was pinned (ms): the Sidebar's Pinned group, in this order, listed however old. */
  pinned?: number;
  /** A pinned session its harness can't find (now): listed as it was last seen, until someone unpins it. */
  missing?: boolean;
  /** `${harness}:${nativeId}` */
  id: string;
  harness: HarnessId;
  nativeId: string;
  projectPath: string;
  title: string;
  mode: SessionMode;
  status: RunStatus;
  updatedAt: number;
  /** open requests, for the status dot and Home */
  requests?: number;
  /**
   * A turn ended and nobody has looked since (Home's inbox, SPEC §10): it finished, or it failed.
   * Shared by every device: opening the session on any of them clears it.
   */
  unread?: "finished" | "failed";
  /** a failed turn's error, with `unread: "failed"` */
  failure?: string;
  /** messages waiting in its queue (not counting scheduled ones) */
  queued?: number;
  /**
   * its queue is paused for you (after Stop, a failure or a restart), or a scheduled message came
   * due but waits for you: Home shows it as needing you
   */
  queuePaused?: boolean;
  /** the next scheduled message's time (ms): Home shows it, without counting it as needing you */
  scheduledAt?: number;
  /** LiveState.backgroundSubagents: the session is still working */
  backgroundSubagents?: number;
  /** LiveState.watching: the session waits on these to wake it (it isn't finished) */
  watching?: WatchingSummary;
  /** a subagent: the session that started it, and the tool call that did (SPEC §6a) */
  parentSessionId?: string;
  parentToolId?: string;
  /** a subagent: its kind, as the harness names it (e.g. "general-purpose") */
  agentType?: string;
  /** a fork (SPEC §16): the session it was made from, and the message it ends at */
  forkedFrom?: ForkedFrom;
  /** a side chat (SPEC §16a): the session it's beside. Left out of the lists; shown under that session */
  sideOf?: string;
  /** an agent on another of the person's computers started it (tether_start with `computer`, SPEC §9a) */
  startedFrom?: StartedFrom;
}

/** A folder sessions run in, as discovered from the harness stores (SPEC §4). */
export interface ProjectInfo {
  path: string;
  /** the folder's own name */
  name: string;
  harnesses: HarnessId[];
  /** the newest session's last activity */
  updatedAt: number;
  sessions: number;
}

/** A model as a picker shows it. */
export interface ModelOption {
  /** what to pass to setModel: an alias ("opus") or a full id */
  id: string;
  /** a human label: "Opus 5.5", "Default (Opus 5.5)" */
  label: string;
  description?: string;
  /** what the alias runs now */
  resolved?: string;
  /** effort levels it takes; absent: none */
  efforts?: string[];
}

export interface Choice {
  id: string;
  label: string;
  description?: string;
}

/** What `listModels` offers for a harness. */
export interface ModelList {
  models: ModelOption[];
  efforts: Choice[];
  permissionModes: Choice[];
}

/**
 * A session as a subscriber first sees it. `messages` is only the newest window (at most the
 * subscribe's `limit`), never the whole transcript, so opening a long session stays fast on a
 * phone. Older messages come page by page from `history` as the reader scrolls up. Pages are
 * cut by bytes too, and big parts arrive cut short (`limits.ts`: `newestPage`, `capMessage`); the
 * runner applies the same caps to every `msg` and `reset` event.
 */
export interface SessionSnapshot {
  session: SessionSummary;
  /** what its harness can do (SPEC §6) */
  capabilities: HarnessCapabilities;
  /** the newest messages, oldest first */
  messages: Msg[];
  /** there are messages before `messages[0]` (fetch them with `history`) */
  hasOlder: boolean;
  state: LiveState;
  /** the seq of the last event folded into this snapshot */
  seq: number;
}

/** How many messages a snapshot or a history page carries unless asked otherwise. */
export const TRANSCRIPT_PAGE = 50;

// ---------- session events (runner -> server -> subscribed browsers) ----------

export type SessionEvent =
  /**
   * `isNew`: a message appended at the end of the transcript. Without it, a replacement of a
   * message the browser may not have loaded (an older page): ignored if it isn't loaded.
   */
  | { type: "msg"; msg: Msg; isNew?: boolean }
  /** streamed text appended to a text or thinking part, or to a tool part's output */
  | { type: "delta"; msgId: string; part: number; text: string }
  | { type: "tool"; msgId: string; toolId: string; patch: Partial<ToolPart> }
  | { type: "state"; state: Partial<LiveState> }
  /** replace the transcript (after compaction): the newest window, as in a snapshot */
  | { type: "reset"; messages: Msg[]; hasOlder: boolean }
  /**
   * The real event was too big to send (shared/limits.ts, frame guard). It still takes its seq;
   * subscribers subscribe again for a fresh (capped) snapshot.
   */
  | { type: "resync" };

// Events always refer to messages by id. One that patches a message outside what the browser has
// loaded (an older page it never fetched) is simply skipped: the page carries the current text
// when it's fetched. shared/window.ts applies events to a loaded window this way.
