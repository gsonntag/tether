// Live mode (SPEC §4): driving a session through its harness's programmatic interface. A session
// goes live when you send it something (or create it), and back to stored after 5 idle minutes
// (never while its subagents or background tasks still run) or when its process ends.
//
// Each live session's driver reports through a Sink made here: transcript events go into the
// session's transcript and out with the next seq, status changes become turnStarted/turnEnded,
// permission requests go to the request desk (core/requests.ts), and subagents become child
// sessions (SPEC §6a).

import { FALLBACK_BACKOFF_MS, fallbackOrder, fallbackStepProblem, sameStep, type FallbackProgress, type FallbackChain, type FallbackHarness, type FallbackPresetEdit, type FallbackSetup, type FallbackStep } from "../../../shared/fallbackChain";
import { LEVELS, mapMode } from "../../../shared/move";
import { levelOf } from "./permissionLevel";
import { Commands, CONFIRM_TTL_MS } from "./commands";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { CredentialStore, redact, redactValue, type CredentialSnapshot } from "../credentials";
import type { ClaudeAccounts } from "../adapters/claude/accounts";
import { azureBlockReason, azureBlocksAnthropic } from "../../../shared/azurePolicy";
import { hasSourceModels, sourceLabel, isAccountSource, isCredentialSource, isSubscriptionSource, type AccountSource, isBillingSource, resolveSourceModel, type BillingSource, type CredentialSource, type SourceChoices, type SourceOption } from "../../../shared/credentials";
import { addSideCost, type CostLedger } from "../costs";
import type { SessionCost } from "../../../shared/costs";
import { withAttachments, type Attachment } from "../../../shared/attachments";
import { needsHarnessLogin, type HarnessLoginStatus } from "../../../shared/harnessLogin";
import { probeClaudeAccount } from "./harnessLogin";
import { samePlanIdentity } from "../adapters/claude/context";
import { FROM_TETHER, tetherOrigin } from "../../../shared/fromTether";
import { parseCommand } from "../../../shared/commands";
import { splitRestoreNote, withRestoreNote, withSubagentsNote, RESTORE_NOTE_TAG, SUBAGENTS_NOTE_TAG } from "../../../shared/restoreNote";
import { SIDE_KEEPS, SIDE_STAYS, sideCommandRefusal } from "../../../shared/sideChat";
import { modelIdProblem, reportedAt } from "../../../shared/labels";
import { sessionId as makeId, parseSessionId } from "../../../shared/ids";
import { MESSAGE_TEXT_MAX } from "../../../shared/limits";
import { PLAN_MODE } from "../../../shared/plan";
import { sourceSwitchBlockMessage, sourceSwitchBlocker } from "../../../shared/sourceSwitch";
import { AGENT_NAMES, HARNESS_LABELS, type Billing, type HarnessId, type LiveState, type ModelList, type PlanUsage, type Msg, type RequestAnswer } from "../../../shared/transcript";
import { QueueDeferred, SendCancelled, type Driver, type PlanIdentity, type SendHooks, type Sink, type StartOpts, type SubagentEnd, type SubagentStart } from "./adapter";
import { BufferedSink } from "./bufferedSink";
import type { GateCall, ToolGate } from "./toolGates";
import { AttachmentStore } from "./attachments";
import type { RequestBroker } from "./broker";
import { ReadState } from "./inbox";
import { MessageQueue } from "./queue";
import { RequestDesk } from "./requests";
import { Session, type ProvisionalHop } from "./session";
import { chosenOf, type SessionCore } from "./sessions";
import { Transcript } from "./transcript";
import { RetryControl } from "./retryControl";
import { lockWorktree } from "./worktreeLock";
import type { SendNote } from "./sendNotes";

/** How a message is sent (LiveControl.send). */
type SendOpts = {
  stop?: boolean;
  queued?: boolean;
  tether?: boolean;
  continued?: boolean;
  retryId?: string;
  fallback?: symbol;
  hopId?: symbol;
  continuedFallback?: boolean;
  clientId?: string;
  beforeEnqueue?: SendHooks["beforeEnqueue"];
  provisional?: boolean;
  /** a command Tether asked about first, confirmed (answerCommand): it goes to the harness */
  confirmed?: boolean;
};

/**
 * A message the person sent (typed, from their queue, or a retry of one after a rate limit): not
 * Tether's own, nor one a hop or a continue sends again.
 */
const personSend = (o: SendOpts) => !o.tether && !o.continued && !o.fallback && !o.hopId && !o.continuedFallback && !o.provisional;
/** The notes' lines in front of the text (the lines alone when there's no text). */
const withNotes = (notes: SendNote[], text: string) => {
  const lines = notes.map((n) => n.line).join("\n");
  return text.trim() ? `${lines}\n\n${text}` : lines;
};

/** A step-specific problem (permission rejection, signed-out account, pre-turn start failure) that backs off the step instead of cancelling the chain (R2). */
class FallbackStepProblemError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FallbackStepProblemError";
  }
}

/** A carry hop's continue was dropped at the last moment: the person's own message waits to go instead. */
class PersonFirstError extends Error {
  constructor() {
    super("The person's message waits to go next.");
    this.name = "PersonFirstError";
  }
}

class FallbackHandoffTimeoutError extends Error {
  constructor() {
    super("Background work is still running. Stop it, or send a message to try again.");
    this.name = "FallbackHandoffTimeoutError";
  }
}

/** Idle this long, a live session's process closes. */
export const IDLE_CLOSE_MS = 5 * 60_000;

/** What the quiet wait after a restart shows (SPEC §4). */
export const waitingText = (harness: HarnessId): string => `Waiting for ${AGENT_NAMES[harness]} from before the restart to finish…`;
const SETUP_TEXT = "The worktree's setup is still running.";
/** stopAll's runner-wide pause (RunnerConfig.paused): what is sent meanwhile waits in the queue. */
export const PAUSED_TEXT = "Tether was stopped from the desktop app. Nothing is sent until it is resumed.";
const SETUP_FAILED_TEXT = "The worktree's setup failed.";
/** What a send that waits in the queue keeps for when it goes: Run said on its question, the page that sent it. */
const queued = (o: SendOpts) => ({ ...(o.confirmed ? { confirmed: true } : {}), ...(o.clientId ? { clientId: o.clientId } : {}) });
const notice = (text: string, level: Msg["level"] = "info"): Msg => ({ id: `n-${randomUUID()}`, role: "notice", level, ts: Date.now(), parts: [{ type: "text", text }] });

/**
 * What terminal mode lends live control (terminal/control.ts sets it): a new session can start in
 * the TUI, and a handoff (or Back to Tether) under way can be waited for. While a handoff TUI drives,
 * a message waits in Tether's queue for Back to Tether; Tether types nothing into the TUI (SPEC §8).
 */
export interface TerminalSeam {
  startIn(s: Session): Promise<void>;
  /** a handoff to the TUI, or Back to Tether, under way finishes (whichever way) */
  settled(s: Session): Promise<void> | undefined;
  /** why the SDK may not drive the session now (its TUI drives, or is taking over) */
  blocked(s: Session): string | undefined;
}

/**
 * Crash-loop guards for the continue after a restart: a restart this soon after the last automatic
 * continue doesn't continue again (a runner crashing on the continue restarts within seconds), and
 * one turn is continued at most this many times without ending.
 */
export const AUTO_CONTINUE_GUARD_MS = 30_000;
export const AUTO_CONTINUE_MAX = 5;
/** What Tether tells the agent after a restart cut its turn off (marked as Tether's own). */
export const AUTO_CONTINUE_TEXT = `${FROM_TETHER}Tether: continue after restart. The runner restarted mid-turn; carry on where you left off, and check whether any command you were running finished.`;

/**
 * What Tether tells the agent on the fallback chain's next step when the plan ran out in a turn that
 * had already acted (ran a tool, took a steer). Resending the message could do that work twice, so
 * the agent is asked to carry on from where it stopped instead (SPEC §10).
 */
export const FALLBACK_CONTINUE_TEXT = `${FROM_TETHER}Tether: continue the task where it stopped. The plan ran out mid-turn and Tether switched to the next step of the fallback chain. Carry on from where you left off: first check the state of the files and whether any command you were running finished, and don't redo what is already done.`;

/**
 * What Tether tells the agent after a restart stopped its subagents (the runner's restart ends Claude
 * Code, and every subagent in it). `turnCut`: the main turn was cut off too.
 */
export function restartText(lost: readonly { title: string; agentType?: string }[], turnCut: boolean): string {
  if (!lost.length) return AUTO_CONTINUE_TEXT;
  const list = lost.map((a) => `- ${a.title}${a.agentType ? ` (${a.agentType})` : ""}`).join("\n");
  const head = turnCut ? AUTO_CONTINUE_TEXT : `${FROM_TETHER}Tether: continue after restart. The runner restarted while subagents were still working.`;
  return `${head}\nThe restart stopped these subagents before they finished; their results will not arrive:\n${list}\nStart again any whose work is still needed (in the background as before), then carry on.`;
}

/** A background subagent the plan limit stopped (SPEC §10): its main agent resumes it by `resumeId`. */
export interface StoppedSubagent {
  childId: string;
  title: string;
  agentType?: string;
  resumeId: string;
}

const oneLine = (t: string) => t.replace(/[\r\n\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
const stoppedName = (a: StoppedSubagent) => `${oneLine(a.title).slice(0, 120)}${a.agentType ? ` (${oneLine(a.agentType)})` : ""}, agent id ${a.resumeId}`;
const STOPPED_RESUME = "Their work so far is saved: resume any whose work is still needed with SendMessage to its agent id, rather than starting it again.";

/**
 * Tether's continue on the fallback chain's next step, with the background subagents the plan limit
 * stopped (SPEC §10). None: the plain continue.
 */
export function fallbackContinueText(stopped: readonly StoppedSubagent[]): string {
  if (!stopped.length) return FALLBACK_CONTINUE_TEXT;
  const list = stopped.map((a) => `- ${stoppedName(a)}`).join("\n");
  // Blank lines around the list: the transcript reads it as Markdown, and the line after stays its own.
  return `${FALLBACK_CONTINUE_TEXT}\n\nThe plan limit also stopped these background subagents before they finished:\n\n${list}\n\n${STOPPED_RESUME} Then carry on.`;
}

/** The same as one line in front of a message (shared/restoreNote.ts): your message resent, or your next one. */
export function stoppedSubagentsLine(stopped: readonly StoppedSubagent[]): string {
  return `${SUBAGENTS_NOTE_TAG} The plan limit stopped these background subagents before they finished: ${stopped.map(stoppedName).join("; ")}. ${STOPPED_RESUME}`;
}

/** A message without the stopped subagents' line in front (a restore's line stays). */
function withoutStopped<T extends { text: string }>(m: T): T {
  const n = splitRestoreNote(m.text);
  if (n.subagents === undefined) return m;
  return { ...m, text: n.note !== undefined ? withRestoreNote(`${RESTORE_NOTE_TAG} ${n.note}`, n.text) : n.text };
}

/** Tether's continue on a fallback step (with or without stopped subagents): the person's own message wins over it. */
const isFallbackContinue = (r: { text: string; tether?: boolean } | undefined) => !!r?.tether && r.text.startsWith(FALLBACK_CONTINUE_TEXT);

/** A turn whose answer is in the store: its last message (past Tether's notices) is the agent's, ending in text. */
export function turnFinished(msgs: readonly Msg[]): boolean {
  const last = [...msgs].reverse().find((m) => !(m.role === "notice"));
  if (!last || last.role !== "assistant" || last.streaming || last.error) return false;
  const p = last.parts.at(-1);
  return p?.type === "text" && !!p.text.trim();
}

export { SendCancelled };

/** How long a source change waits for the harness to answer the first message on it. */
const CARRY_ANSWER_MS = 30_000;

export class LiveControl {
  readonly retries: RetryControl;
  private readonly idleMs: number;
  terminal?: TerminalSeam;
  readonly desk: RequestDesk;
  readonly queue: MessageQueue;
  readonly read: ReadState;
  readonly attachments: AttachmentStore;
  readonly commands: Commands;
  /** shutting down: drivers close, but their open requests stay saved for the next start */
  private stopping = false;
  private readonly subscriptionRevisions = new Map<string, string>();
  /** Monotonic generation per (harness, source) login, incremented on login/account changes (Q2', O5'). */
  private readonly loginGen = new Map<string, number>();
  /** Cached background probe results for Claude extra accounts (G10'/O5', 60s TTL). */
  private readonly probeCache = new Map<AccountSource, { state: "signedIn" | "signedOut" | "unknown"; at: number; gen: number }>();
  private readonly probeInFlight = new Map<AccountSource, { gen: number; promise: Promise<void> }>();
  /** Hook notified when a background probe settles with a changed state (O5', wired in PR 3). */
  onProbeChanged?: (source: AccountSource) => void;
  /** Per-session handoff gate promises so queue.add on successor waits for handOver (Round 14). */
  private readonly handoffWaits = new Map<string, { promise: Promise<void>; release: () => void }>();
  /** Maps a provisional successor session back to its original session for interrupt routing (O1). */
  private readonly successorOf = new WeakMap<Session, Session>();
  /** Probe cache TTL (ms); configurable for tests. */
  probeCacheMs = 60_000;
  /** how long a cut-off session's store must be quiet before Tether continues it (tests shorten these) */
  quiet = { quietMs: 15_000, pollMs: 3_000, maxMs: 10 * 60_000 };
  /**
   * Sessions in the quiet wait after a restart: nothing may start Claude on them (send queues, the
   * queue stays held, Resume refuses) until `autoContinue` decides. Kept in runner.json as `running`
   * and `restartWait`, so a restart meanwhile comes back here.
   */
  private restartWaits = new Set<string>();
  /** sessions a module holds for a moment (a checkpoint restore), and why: sends queue meanwhile */
  private holds = new Map<string, string>();
  /** folders (real paths) a module holds, and why: every main session in one is held, stored or new */
  private heldFolders = new Map<string, string>();
  /** messages to subagents the main agent was asked to pass on (via-parent), by main session */
  private relays = new Map<string, { childId: string; nativeId: string; msgId: string; text: string }[]>();

  constructor(
    private core: SessionCore,
    broker: RequestBroker,
    private opts: {
      idleMs?: number;
      /** the most sessions live at once (TETHER_MAX_LIVE_SESSIONS); absent or 0: no limit */
      maxLive?: number;
      attachmentsDir?: string;
      credentials?: CredentialStore;
      claudeAccounts?: ClaudeAccounts;
      costs?: CostLedger;
      probeClaudeAccount?: (source: AccountSource) => Promise<HarnessLoginStatus>;
    } = {},
  ) {
    this.idleMs = opts.idleMs ?? IDLE_CLOSE_MS;
    this.retries = new RetryControl(core, {
      identity: (s) => this.retryIdentity(s),
      extended: (s) => s.state.retryThrottled === true && !isSubscriptionSource(this.sourceOf(s)),
      revision: (s) => core.adapter(s.summary.harness).storeRevision?.(s.summary.nativeId, s.summary.projectPath),
      blocked: (s) => s.state.mode === "terminal" || !!s.state.terminal || !!s.state.requests.length || !!this.terminal?.blocked(s) || !!core.o.prefs.get(s.id).nextSource || this.restartWaits.has(s.id),
      held: (s) => !!this.heldWhy(s.id) || this.pausedAll(),
      send: (s, r) => this.send(s.id, r.text, r.attachments, { tether: r.tether, retryId: r.id }),
      exhausted: (s, r, error) => {
        if (!this.canAdvanceFallback(s)) return false;
        void this.advanceFallback(s, undefined, r, false, false, false, error);
        return true;
      },
    });
    this.desk = new RequestDesk(core, broker, {
      send: (id, text) => this.send(id, text, [], { tether: true }),
      setPermissionMode: (id, mode) => this.setPermissionMode(id, mode),
      tell: (id, text) => this.tell(id, text),
      beforePlan: (id) => core.o.prefs.get(id).beforePlan,
    });
    this.queue = new MessageQueue(core, {
      send: (id, text, attachments, q) => this.send(id, text, attachments, { queued: true, ...(q?.confirmed ? { confirmed: true } : {}), ...(q?.clientId ? { clientId: q.clientId } : {}) }),
      waiting: (id) => this.restartWaits.has(id),
      paused: (id) => {
        const s = core.sessions.get(id);
        return this.pausedAll() || !!this.heldWhy(id) || (!!s && (this.fallingBack.has(s) || s.provisional || s.handoffGate));
      },
      settingUp: (id) => core.sessions.get(id)?.state.setup === "running",
      handoffWait: (id) => this.handoffWaits.get(id)?.promise,
    });
    this.read = new ReadState(core);
    this.commands = new Commands({
      core,
      models: (s) => this.listModels(s.summary.harness, s.id),
      setModel: (id, m) => this.setModel(id, m),
      setEffort: (id, e) => this.setEffort(id, e),
      setPermissionMode: (id, m) => this.setPermissionMode(id, m),
      fresh: (s, title) => this.freshSession(s, title),
      settled: (s) => {
        if (s.state.queue.length) this.queue.later(s.id);
      },
      fork: (s) => (this.forker ? this.forker(s.id) : Promise.reject(new Error("This runner can't fork sessions."))),
      driver: (s) => this.ensureDriver(s, false, true),
      source: (s) => s.state.billing?.label ?? sourceLabel(s.summary.harness, this.sourceOf(s)),
      version: async (s) => this.harnessVersion?.(s.summary.harness),
      // Only a Claude account changes the list (its own plugins); a key's or an unusable account's is the default's.
      credential: (harness, source) => {
        if (!isAccountSource(source)) return undefined;
        try {
          return this.credentialFor(harness, source);
        } catch {
          return undefined;
        }
      },
    });
    this.attachments = new AttachmentStore(opts.attachmentsDir ?? "/nonexistent-tether-attachments");
    AttachmentStore.current = this.attachments;
    const bus = core.o.bus;
    bus.on("message", ({ sessionId, msg }) => this.relayCheck(sessionId, msg.parts));
    bus.on("toolCall", ({ sessionId, tool }) => this.relayCheck(sessionId, [tool]));
    bus.on("turnEnded", ({ sessionId }) => this.relayTurnEnded(sessionId));
    // The terminal opened during the wait: you took over, so nothing is continued, then or later.
    bus.on("modeChanged", ({ sessionId, to }) => {
      const s = core.sessions.get(sessionId);
      if (s && to === "terminal" && s.retry) this.cancelRetrySession(s);
      if (to !== "terminal" || !s || !this.restartWaits.has(sessionId)) return;
      this.endWait(s);
      if (s.state.queueHeldBy === "restart") this.queue.hold(s, "terminal", { over: true });
    });
  }

  // ---------------- ops ----------------

  private retryIdentity(s: Session) {
    const source = this.sourceOf(s);
    const deployment = this.deploymentOf(s);
    const credential = isAccountSource(source) ? undefined : this.opts.credentials?.snapshot(source, deployment);
    const scope = createHash("sha256").update(JSON.stringify([s.summary.harness, source, isAccountSource(source) ? this.revisionOf(s) : credential?.revision, credential?.endpoint, deployment ?? s.state.model])).digest("hex");
    const fingerprint = createHash("sha256").update(JSON.stringify([scope, s.state.model, s.state.effort, s.state.permissionMode])).digest("hex");
    return { scope, fingerprint };
  }

  /**
   * Ends a retry chain before it recovers. A waiting chain's turn already ended as "recovering",
   * which listeners (peers) skipped: its real end is now, as a stop. A Tether
   * send that replaces the chain neither holds the queue nor ends the turn: its own turn's end does.
   */
  private cancelRetrySession(s: Session, o: { tether?: boolean; due?: "stopped" } = {}) {
    const waiting = (s.retry ?? this.core.o.prefs.get(s.id).retry)?.phase === "waiting";
    s.retrySuppressed = true;
    this.retries.clear(s);
    if (o.tether) return;
    // Scheduled messages due behind the retry wait for you: you stopped it, or it was cancelled.
    this.queue.hold(s, "stopped", { due: o.due ?? "retry" });
    if (waiting) this.core.o.bus.emit("turnEnded", { sessionId: s.id, stopped: true });
  }

  async cancelRetry(id: string) {
    const s = await this.core.open(id);
    if (s.retry?.phase === "sending") return this.interrupt(id);
    if (s.retry || this.core.o.prefs.get(id).retry) this.cancelRetrySession(s);
  }

  async retryNow(id: string) {
    await this.retries.now(await this.core.open(id));
  }

  credentialsChanged() {
    for (const s of this.core.sessions.values()) {
      if (s.retry && s.retry.fingerprint !== this.retryIdentity(s).fingerprint) this.cancelRetrySession(s);
    }
  }

  claudeAccountInUse(source: AccountSource) {
    return [...this.core.sessions.values()].some((s) => s.summary.harness === "claude" && (this.sourceOf(s) === source || s.state.billing?.source === source)
      && (s.sending || s.starting || s.driver?.busy() || sourceSwitchBlocker(s.state) === "background" ||
          s.state.mode === "terminal" || !!this.terminal?.blocked(s)));
  }

  async releaseClaudeAccount(source: AccountSource) {
    await Promise.all([...this.core.sessions.values()].filter((s) =>
      s.summary.harness === "claude" && s.driver && (this.sourceOf(s) === source || s.state.billing?.source === source)
    ).map((s) => this.release(s)));
  }

  private loginGenOf(harness: HarnessId, source: BillingSource = "subscription"): number {
    return this.loginGen.get(this.subscriptionScope(harness, source)) ?? 0;
  }

  harnessLoginChanged(harness: HarnessId, source: BillingSource = "subscription") {
    const scope = this.subscriptionScope(harness, source);
    this.subscriptionRevisions.set(scope, randomUUID());
    this.loginGen.set(scope, (this.loginGen.get(scope) ?? 0) + 1);
    if (harness === "claude") {
      if (isAccountSource(source)) {
        this.probeCache.delete(source);
        this.probeInFlight.delete(source);
      } else {
        this.probeCache.clear();
        this.probeInFlight.clear();
      }
    }
    this.core.clearPlan(harness, source);
    for (const s of this.core.sessions.values()) {
      if (s.summary.harness === harness && s.retry && this.sourceOf(s) === source) this.cancelRetrySession(s);
    }
  }

  /** Reconcile before timers and queues resume. Uncertain dispatches require a person to continue. */
  async restoreRetries() {
    for (const id of this.core.o.prefs.retrying()) {
      const saved = this.core.o.prefs.get(id).retry;
      let s: Session | undefined;
      try {
        s = await this.core.open(id);
        this.core.pin(s);
        await this.core.load(s);
        if (s.capabilities.persistent && !s.driver && s.state.mode !== "terminal") await this.ensureDriver(s, true);
        if (this.core.o.prefs.get(id).retry !== saved) continue;
        if (this.retries.restore(s, saved)) continue;
        this.retries.clear(s);
        const error = "Automatic retry stopped after the runner restarted. Check the conversation and send a message to continue.";
        s.apply({ type: "msg", msg: notice(error, "warning") });
        if (s.state.status === "idle") {
          this.queue.hold(s, "failed");
          this.read.set(id, { failure: error });
        }
      } catch {
        this.core.o.prefs.set(id, { retry: undefined, running: undefined, queueHeldBy: "failed" });
        this.core.o.prefs.flush();
        this.read.set(id, { failure: "The saved rate limit retry could not be restored. Send a message to continue." });
      } finally {
        if (s) this.core.unpin(s);
      }
    }
  }

  async newSession(args: { harness: HarnessId; projectPath: string; terminal?: boolean; createFolder?: boolean; source?: BillingSource } & StartOpts, background = false): Promise<{ sessionId: string }> {
    this.core.adapter(args.harness); // throws for a harness this runner can't drive, before anything is made
    if (args.terminal && !this.terminal) throw new Error("This runner has no terminal support (is tmux installed?).");
    const folder = this.core.folder(args.projectPath, args.createFolder === true);
    const opts: StartOpts = { model: args.model, effort: args.effort, permissionMode: args.permissionMode };
    const s = await this.createSession(args.harness, folder, opts, await this.sourceForNew(args.harness, args.source));
    this.core.touch(s);
    if (args.terminal) {
      // Its TUI creates it (SPEC §8): for a handoff harness, no SDK process at all; a shared TUI
      // joins Tether's own connection to the session, which starts first (terminal/control.ts).
      try {
        await this.terminal!.startIn(s);
      } catch (e) {
        await this.release(s).catch(() => {});
        this.core.book.remove([s.id]);
        this.core.sessions.delete(s.id);
        throw e;
      }
      return { sessionId: s.id };
    }
    // Started now, so a problem (not signed in, …) shows before anything is typed. A failure is
    // already in the session's state; the session still opens. `background` (a browser's
    // newSession): not waited for, so the session opens at once with its state saying it's starting
    // (a first message waits for the same start).
    const started = this.ensureDriver(s).catch(() => {});
    if (!background) await started;
    return { sessionId: s.id };
  }

  /**
   * Starts a turn. `stop`: Stop and send now (SPEC §9). A message you send releases a queue held
   * after Stop or a failed turn: it goes on after this turn (`queued`: the queue's own sends;
   * `tether`: sent on your behalf, which releases nothing; `continued`: the continue after a restart,
   * the one send that ends the quiet wait). During the wait everything else queues.
   */
  async send(id: string, text: string, attachments: Attachment[] = [], o: SendOpts = {}) {
    const prefs = this.core.o.prefs.get(id);
    // A message you send to an archived session brings it back into the lists once it's taken (SPEC
    // §10 Archiving): it's in use again. Not a closed side chat (it stays closed), nor the queue's own
    // sends. Under its worktree's lock (core/worktreeLock.ts): never while cleanup on archive removes
    // that worktree, and cleanup sees it unarchived after. A session that went on under another id
    // sends to that one, whose own send does this.
    if (o.queued || o.retryId || o.continued || !prefs.archived || prefs.sideOf) return this.sendNow(id, text, attachments, o);
    const s = await this.core.open(id);
    if (s.summary.parentSessionId || s.rebuilt || s.movedTo) return this.sendNow(id, text, attachments, o);
    const go = async () => {
      await this.sendNow(id, text, attachments, o);
      if (this.core.o.prefs.get(id).archived) await this.core.setArchived(s, false, undefined, "send: a message to it");
    };
    return prefs.worktree?.path ? lockWorktree(prefs.worktree.path, go) : go();
  }

  /**
   * A send that reaches a session during a hop (Q1/Q1'). The queue's own drain is deferred, its item
   * restored. A user send waits out a handoff in progress, then goes the normal way, so it follows the
   * session to the successor; during the rest of the hop it waits in the (gated) queue, unheld.
   */
  private async deferForHop(s: Session, id: string, text: string, attachments: Attachment[], o: SendOpts): Promise<void> {
    if (o.queued) throw new QueueDeferred();
    const handoff = this.handoffWaits.get(s.id)?.promise;
    if (handoff) {
      await handoff;
      // Behind whatever already waits (the queue drains a moment after the handoff), and queued when
      // the survivor is busy; otherwise sent the normal way.
      const to = await this.current(s);
      if (to.state.queue.length || to.sending || to.starting || to.state.status !== "idle" || to.provisional || to.handoffGate || this.fallingBack.has(to)) {
        await this.queue.add(to.id, text, attachments, queued(o));
        this.queue.later(to.id);
        return;
      }
      return this.sendNow(to.id, text, attachments, o);
    }
    await this.queue.add(id, text, attachments, queued(o));
  }

  /**
   * A message the person sent, with the lines modules want in front of it (a restore's note,
   * core/sendNotes.ts): what to hand the harness, and the notes to mark sent once it took it. Every
   * path a person's message takes asks here (a send, a steer into a running turn, the queue's drain,
   * a steer that starts the next turn beside background work, a source change's carry); one that
   * resends a message (a retry, a hop) or is Tether's own gets none.
   */
  private noted(id: string, text: string, o: SendOpts): { out: string; notes?: SendNote[] } {
    // A message that must start as it is keeps its start, and the notes wait for the next plain one:
    // a command (the harness's own, a skill) and a message with one of Tether's markers (a peer's, a
    // texted one, a command's output), which the harness and every reader know by its start.
    if (parseCommand(text) || tetherOrigin(text.trimStart())) return { out: text };
    // A message carrying them is on its way (a steer right behind a send): not twice.
    const notes = personSend(o) && !this.notesOut.has(id) ? [...(this.core.o.sendNotes?.pending(id) ?? []), ...this.stoppedNote(id)] : [];
    if (!notes.length) return { out: text };
    this.notesOut.add(id);
    return { out: withNotes(notes, text), notes };
  }

  /** Sessions with a message on its way that carries notes (noted). */
  private notesOut = new Set<string>();

  /**
   * Background subagents the plan limit stopped, by main session (SPEC §10): told to its agent by the
   * fallback's next message, else by the person's next one (a line in front, like a module's note).
   * One that starts again leaves the list.
   */
  private limitStopped = new Map<string, StoppedSubagent[]>();

  /** The line about them for the person's next message (noted), dropped once it went. */
  private stoppedNote(id: string): SendNote[] {
    const list = this.limitStopped.get(id);
    return list?.length ? [{ line: stoppedSubagentsLine(list), sent: () => this.takeStopped(id, list) }] : [];
  }

  /** Those were told to the agent (or started again): off the list. */
  private takeStopped(id: string, told: readonly { childId: string }[]) {
    const left = (this.limitStopped.get(id) ?? []).filter((a) => !told.some((t) => t.childId === a.childId));
    if (left.length) this.limitStopped.set(id, left);
    else this.limitStopped.delete(id);
  }

  /** The harness took the message that carried `notes`: their modules drop them. */
  private notesSent(notes: SendNote[] | undefined, id: string) {
    if (!notes) return;
    this.notesOut.delete(id);
    if (this.core.o.sendNotes) this.core.o.sendNotes.sent(notes, id);
    else for (const n of notes) n.sent();
  }

  /** The message that carried `notes` didn't go (or went and was marked): they wait for the next. */
  private notesBack(notes: SendNote[] | undefined, id: string) {
    if (notes) this.notesOut.delete(id);
  }

  /** The runner-wide pause (stopAll): kept in runner.json until resumeAll. */
  pausedAll(): boolean {
    return this.core.o.prefs.paused() === "stopped";
  }

  /** Steers and relays handed to a harness and not answered yet: stopAll lets them settle before it interrupts. */
  private steersOut = new Set<Promise<unknown>>();

  /** How many steers (or relays) are on their way into a harness now. */
  steersInFlight(): number {
    return this.steersOut.size;
  }

  /**
   * Hands a steer to the harness, unless the runner is paused (stopAll): the check and the call are
   * in one step, with nothing awaited between, so a pause set during the steer's earlier awaits
   * still stops it. Tracked until the harness answers. Undefined: paused, nothing was handed over.
   */
  private steerOut(go: () => Promise<void>): Promise<void> | undefined {
    if (this.pausedAll()) return undefined;
    const p = go();
    this.steersOut.add(p);
    const done = () => void this.steersOut.delete(p);
    p.then(done, done);
    return p;
  }

  /**
   * A send while the runner is paused (stopAll). The queue's own message stays in the queue where
   * it was (QueueDeferred); a fallback hop's, a retry's or a restart's continuation is cancelled
   * (each is gated on the pause too); anything else (yours, an agent's, a request's answer, a
   * relay) waits in the queue for resumeAll.
   */
  private async whilePaused(id: string, text: string, attachments: Attachment[], o: SendOpts): Promise<void> {
    if (o.queued) throw new QueueDeferred();
    if (o.retryId || o.fallback || o.hopId || o.continuedFallback || o.provisional || o.continued) throw new SendCancelled();
    await this.queue.add(id, text, attachments, queued(o));
  }

  private async sendNow(id: string, text: string, attachments: Attachment[] = [], o: SendOpts = {}) {
    if (!text?.trim() && !attachments.length) throw new Error("Type a message first.");
    if (text.length > MESSAGE_TEXT_MAX) throw new Error("That message is too long.");
    this.sideCommand(id, text);
    const s = await this.core.open(id);
    if (!o.queued && !o.tether && !o.confirmed) this.commands.refuseAttachments(s, text, attachments.length);
    // A command that costs money is asked about first (decision 4); an agent can't answer that, so
    // it can't run one: only the person can.
    const costly = o.tether ? this.commands.costly(s, text) : undefined;
    if (costly) throw new Error(`Only the person can run /${costly}: it costs money on their account, so Tether asks them first. Ask them to run it.`);
    if (!o.fallback && !o.continuedFallback && !o.retryId) this.cancelFallbackTimer(id);
    const ownHop = (!!o.fallback && this.fallingBack.get(s) === o.fallback) || (!!o.hopId && this.ownsHopLock(s, o.hopId));
    if (!ownHop && (this.fallingBack.has(s) || s.provisional || s.handoffGate)) return this.deferForHop(s, id, text, attachments, o);
    if (o.retryId && (s.retry?.id !== o.retryId || s.retry.phase !== "sending")) throw new SendCancelled();
    if (!o.retryId && (s.retry || this.core.o.prefs.get(id).retry)) {
      if (o.queued) throw new Error("A rate limit retry is waiting.");
      this.cancelRetrySession(s, { tether: o.tether });
    }
    // A subagent the harness lets you message: into its running turn (SPEC §6a).
    if (s.summary.parentSessionId) return this.steer(id, text, attachments);
    const to = s.rebuilt || s.movedTo ? await this.current(s) : s;
    if (to !== s) {
      await this.send(to.id, text, attachments, o);
      // After the send, so a message that didn't go stays in the box it was typed in.
      s.setState({ continuedIn: to.id });
      return;
    }
    // Moving to or from the terminal: the message goes wherever the session ends up, never to an
    // SDK process started beside a TUI, nor to a TUI that is quitting.
    const moving = this.terminal?.settled(s);
    if (moving) await moving;
    // The wait ended meanwhile (the terminal opened): there's nothing to continue any more.
    if (o.continued && !this.restartWaits.has(id)) return;
    // The TUI drives: the message waits in the queue, held until Back to Tether (SPEC §8, §9).
    // (A message of the queue going out as a handoff took over goes back to the front, as it was.)
    if (s.state.mode === "terminal") {
      if (o.queued) throw new Error("It's open in the terminal.");
      return void (await this.queue.add(id, text, attachments, queued(o)));
    }
    // Claude Code from before the restart may be running: nothing starts beside it. Held, whatever
    // the queue held before; it goes on once the wait ends.
    if (!o.continued && this.restartWaits.has(id)) {
      if (o.queued) throw new Error(waitingText(s.summary.harness));
      return void (await this.queue.add(id, text, attachments, queued(o)));
    }
    // Held by a module (a checkpoint restore changing the files): it waits in the queue till the release.
    const held = this.heldWhy(id);
    if (held) {
      if (o.queued) throw new Error(held);
      return void (await this.queue.add(id, text, attachments, queued(o)));
    }
    // The whole runner is paused (stopAll): nothing starts a turn. What is sent waits in the queue
    // (the queue's own message stays where it was); nothing is thrown away and it isn't an error.
    if (this.pausedAll()) return this.whilePaused(id, text, attachments, o);
    // A new worktree's setup runs, or failed (SPEC §4): nothing goes before it's done, or you say
    // Send anyway (Resume); what you send waits, held.
    if (!o.continued && s.state.setup) {
      if (o.queued) throw new Error(s.state.setup === "running" ? SETUP_TEXT : SETUP_FAILED_TEXT);
      return void (await this.queue.add(id, text, attachments, queued(o)));
    }
    if (o.stop && (s.state.status !== "idle" || s.sending)) {
      // Background work isn't in the way: the message starts the main agent's next turn beside it.
      if (!s.driver?.onlyBackground?.()) await this.interrupt(id);
      const until = this.core.now() + 15_000;
      while ((s.state.status !== "idle" || s.sending) && !s.driver?.onlyBackground?.() && this.core.now() < until) await Bun.sleep(100);
    }
    // Run said on a question that no longer stands (the session went on elsewhere, on a harness
    // where it isn't asked about, or a custom command took the name): not run, and said so.
    if (o.confirmed && !this.commands.costly(s, text)) {
      await this.core.load(s);
      s.apply({ type: "msg", msg: notice(`${text.trim().split(/\s/)[0]} didn't run: the session changed since you said Run. Type it again if you still want it.`, "warning") });
      return;
    }
    // A command Tether answers itself (the model, the terminal's): no turn. Also while only
    // background work runs: the main agent is free, and the command must never be steered to the
    // harness as text below. One asked about first and confirmed (answerCommand) goes to the
    // harness as typed.
    if ((s.state.status === "idle" || s.driver?.onlyBackground?.()) && !s.sending && !o.tether && !o.continued && !o.confirmed && this.commands.routed(s, text)) {
      const me = {};
      s.sending = me;
      let then: string | undefined;
      try {
        then = (await this.commands.run(s, text, { clientId: o.clientId }))?.then;
      } finally {
        s.sending = undefined;
      }
      // "/plan <text>": Plan mode is on; the text goes as a message of its own, as the command went
      // (from the queue: as the queue's).
      if (then) await this.sendNow(id, then, attachments, { clientId: o.clientId, ...(o.queued ? { queued: o.queued } : {}) });
      return;
    }
    if (!o.fallback && !o.continuedFallback && !o.retryId && s.state.status === "idle" && !s.sending && !s.starting &&
      !s.retrySuppressed && s.state.fallbackChain?.active !== undefined && !this.core.o.prefs.get(id).nextSource) {
      const { active, steps } = s.state.fallbackChain;
      const progress = this.core.o.prefs.get(id).fallbackProgress;
      if (progress && fallbackOrder(steps.length, active, progress, this.core.now(), true).length) {
        // The person's message goes on through the hop (as Tether's): its notes go in front of it
        // there, and are taken once the hop took it, wherever the handover moved them. Not
        // returning: the send below asks again.
        const { out, notes } = this.noted(id, text, o);
        try {
          if (await this.advanceFallback(s, undefined, { text: out, attachments, tether: o.tether }, false, true)) return this.notesSent(notes, id);
        } finally {
          this.notesBack(notes, id);
        }
      }
    }
    if (o.fallback && (this.fallingBack.get(s) !== o.fallback || s.retrySuppressed)) {
      throw new SendCancelled();
    }
    // Re-check fallback gate right at the claim point after any awaits (Round 14 note 1).
    const ownHopAtClaim = (!!o.fallback && this.fallingBack.get(s) === o.fallback) || (!!o.hopId && this.ownsHopLock(s, o.hopId));
    if (!ownHopAtClaim && (this.fallingBack.has(s) || s.provisional || s.handoffGate)) return this.deferForHop(s, id, text, attachments, o);
    const next = this.core.o.prefs.get(id).nextSource;
    if (next && s.state.status === "idle" && !s.sending) return this.carry(s, next, text, attachments, o);
    // Only background work runs: the main agent is free, and a steer starts its next turn.
    // (Not with a deployment waiting: that goes with the next process start.)
    // (Nor on a process that isn't current, a stale Codex host say: the next send restarts it.)
    if (!s.sending && s.driver?.steer && s.driver.onlyBackground?.() && !this.core.o.prefs.get(id).nextDeployment && this.revisionOf(s) === s.credentialRevision) {
      const d = s.driver;
      // Paused (stopAll) during the awaits above: it waits like any send made while paused.
      if (this.pausedAll()) return this.whilePaused(id, text, attachments, o);
      if (!o.queued && !o.tether && s.state.queueHeldBy !== "terminal") this.queue.release(s);
      s.limitHit = s.lastSend = undefined;
      // The person's message, though it goes as a steer: a restore's note goes with it.
      const { out, notes } = this.noted(id, text, o);
      try {
        await this.steerOut(() => d.steer!(withAttachments(out, attachments), attachments))!;
        return this.notesSent(notes, id);
      } finally {
        this.notesBack(notes, id);
      }
    }
    // Checked and claimed with no await in between, so two sends can't both start a turn.
    if (s.state.status !== "idle" || s.sending) throw new Error(`${AGENT_NAMES[s.summary.harness]} is still working. Stop it first, or wait for it to finish.`);
    if (!o.queued && !o.tether && s.state.queueHeldBy !== "terminal") this.queue.release(s);
    const me = {};
    s.sending = me;
    if (o.continued) {
      this.endWait(s, true);
      if (s.state.queueHeldBy === "restart") this.queue.release(s);
      s.apply({ type: "msg", msg: notice("The Tether runner restarted mid-turn; continuing.") });
    } else if (this.core.o.prefs.get(id).continues) this.core.o.prefs.set(id, { continues: undefined });
    // Running from now: starting Claude can take seconds, and Stop works meanwhile (cancelSend).
    s.setState({ error: undefined });
    this.status(s, "running");
    let pausedLate = false;
    let notes: SendNote[] | undefined;
    try {
      this.applyNextDeployment(s);
      await this.core.load(s);
      const d = await this.ensureDriver(s, false, true, o.hopId);
      if (o.retryId && (s.retry?.id !== o.retryId || s.retry.fingerprint !== this.retryIdentity(s).fingerprint)) throw new SendCancelled();
      // A credential change racing process startup is never allowed to send on the old source.
      this.checkCredential(s);
      // Stopped before the message went out (interrupt already set idle and freed the session):
      // the caller hears it wasn't sent (a queued message goes back, your text stays in the box).
      if (s.cancelSend === me) throw new SendCancelled();
      // Joined a turn another client (Codex's TUI) started: busy, as if it had been live all along.
      if (d.turnRunning?.()) {
        s.sending = undefined;
        throw new Error(`${AGENT_NAMES[s.summary.harness]} is still working on a turn started elsewhere. Stop it first, or wait for it to finish.`);
      }
      // A driver that pins the shown settings on the turn needs no confirmation first.
      if (!d.pinsSettings) await this.confirmSettings(s, d);
      if (s.cancelSend === me) throw new SendCancelled();
      // Again right before it goes: a turn may have started elsewhere meanwhile.
      if (d.turnRunning?.()) {
        s.sending = undefined;
        throw new Error(`${AGENT_NAMES[s.summary.harness]} is still working on a turn started elsewhere. Stop it first, or wait for it to finish.`);
      }
      // Paused (stopAll) while this send was on its way: it doesn't go (whilePaused, below). Nothing
      // is awaited from here to the harness, so a pause can't slip in after this check.
      if (this.pausedAll()) {
        pausedLate = true;
        throw new SendCancelled();
      }
      this.core.touch(s, { updatedAt: this.core.now() });
      // Handed to the harness from here: its turn starts (a change now is against that turn).
      s.sentOut = me;
      if (o.continued) {
        this.core.o.prefs.set(id, { autoContinuedAt: this.core.now(), continues: (this.core.o.prefs.get(id).continues ?? 0) + 1 });
        this.core.o.prefs.flush();
      }
      const shown: StartOpts = { ...(s.state.model ? { model: s.state.model } : {}), ...(s.state.effort ? { effort: s.state.effort } : {}), ...(s.state.permissionMode ? { permissionMode: s.state.permissionMode } : {}) };
      this.checkCredential(s);
      if (o.retryId && (s.retry?.id !== o.retryId || s.retrySuppressed || s.retry.fingerprint !== this.retryIdentity(s).fingerprint)) throw new SendCancelled();
      // A module's line for the agent (a restore's, core/sendNotes.ts) goes in front of a message the
      // person sent; one that resends a message (a retry, a hop) already has it in its text.
      const noted = this.noted(id, text, o);
      const out = noted.out;
      notes = noted.notes;
      // Without the notes: a retry asks for them again (none, once this send took them).
      s.lastSend = { text, attachments, ...(o.tether ? { tether: true } : {}) };
      s.retrySuppressed = false;
      s.turnActed = false;
      s.limitHit = undefined;
      s.rateHit = undefined;
      s.clientId = o.clientId;
      await d.send(withAttachments(out, attachments), attachments, shown, o.beforeEnqueue ? { beforeEnqueue: o.beforeEnqueue } : undefined);
      this.notesSent(notes, id);
      s.fresh = false;
      if (this.core.o.prefs.get(id).blank) this.core.o.prefs.set(id, { blank: undefined });
      if (o.continued) this.core.log(`${id}: continued the turn the restart cut off`);
    } catch (e) {
      if (s.sending === me) s.clientId = undefined;
      if (s.sending === me && e instanceof SendCancelled && s.state.status !== "idle") {
        s.stopped = true;
        this.status(s, "idle");
      }
      if (s.sending === me && !(e instanceof SendCancelled)) {
        if (o.provisional) {
          this.status(s, "idle");
          throw e;
        }
        this.markSourceSwitchFailed(s);
        s.turnError = redact((e as Error)?.message ?? String(e));
        const hit = (e as { rateLimit?: { retryAt?: number } })?.rateLimit;
        if (hit && typeof hit === "object") s.rateHit = hit;
        // Errors show in the chat. A failed start has said this already, and repeats don't add a row.
        s.apply({ type: "msg", msg: notice(s.turnError, "error") });
        s.setState({ error: s.turnError });
        this.status(s, "idle");
        if (s.retry?.phase === "waiting") return;
      }
      if (s.sending === me && !s.retry) s.lastSend = undefined;
      if (pausedLate) return this.whilePaused(id, text, attachments, o);
      throw e;
    } finally {
      if (s.sending === me) s.sending = undefined;
      if (s.sentOut === me) s.sentOut = undefined;
      if (s.cancelSend === me) s.cancelSend = undefined;
      this.notesBack(notes, id);
      if (s.state.status === "idle" && !s.retry) s.lastSend = undefined;
      // A send keeps a session in memory: it may go now (a start that failed).
      this.core.scheduleEvict(s);
    }
  }

  /**
   * A source change reaching its next message (capabilities.sourceCarry): the message goes to a new
   * thread on that source with the history, and that thread takes the session's place once the
   * harness has answered it. Until then nothing has changed: anything that fails leaves this thread,
   * its source and the message where they were, with the change still waiting. Nothing falls back.
   */
  private async carry(s: Session, source: BillingSource, text: string, attachments: Attachment[], o: SendOpts) {
    if (s.carrying) throw new Error(`${AGENT_NAMES[s.summary.harness]} is still working. Stop it first, or wait for it to finish.`);
    if (!this.carrier) throw new Error("This runner can't change a session's source.");
    s.carrying = true;
    this.core.pin(s);
    // A fallback's deferred carry (O2'): Stop on either thread cancels it, until the replacement.
    let cancelled = false;
    const hop: ProvisionalHop | undefined = s.fallbackCarrySnapshot && !s.provisionalHop
      ? { hopId: Symbol("fallback carry"), abort: () => { cancelled = true; } } : undefined;
    if (hop) s.provisionalHop = hop;
    const chain = s.state.fallbackChain;
    // Paused (stopAll) stops any carry: the new thread must not answer while nothing may be sent.
    const stopped = () => cancelled || this.pausedAll() || !!hop && (s.retrySuppressed || this.stopping || s.state.fallbackChain !== chain);
    // R6b'': the step's permission is checked again up to the replacement; lowered meanwhile, the step backs off.
    const permitted = () => {
      const mode = this.core.o.prefs.get(s.id).nextFallbackSettings?.permissionMode;
      return !hop || !mode || this.fallbackModeAllowed(s, mode);
    };
    const allowed = () => {
      if (!permitted()) throw new Error("The fallback step exceeds this session's current permissions.");
    };
    let n: Session | undefined;
    // The person's message goes to the new thread as Tether's (it starts that thread), so its notes
    // (a restore's, kept under this session) are put in front here, and taken once the new thread
    // answered it and took this one's place; a carry that fails leaves them here.
    const { out: carried, notes } = this.noted(s.id, text, o);
    // The hop's reservation (R6.3'): no other hop on this conversation until the carry ends.
    let releaseLock: (() => void) | undefined;
    try {
      if (hop) releaseLock = await this.acquireHopLock(this.hopKeys(s), hop.hopId);
      if (!o.queued && !o.tether && s.state.queueHeldBy !== "terminal") this.queue.release(s);
      const { nextModel, nextFallbackSettings } = this.core.o.prefs.get(s.id);
      if (nextFallbackSettings?.permissionMode && !this.fallbackModeAllowed(s, nextFallbackSettings.permissionMode)) {
        throw new Error("The fallback step exceeds this session's current permissions.");
      }
      if (this.pausedAll()) throw new SendCancelled();
      const id = await this.carrier(s.id, source, nextModel, nextFallbackSettings);
      n = await this.core.open(id);
      if (hop) {
        hop.successor = n;
        this.successorOf.set(n, s);
      }
      this.core.pin(n);
      try {
        if (stopped()) throw new SendCancelled();
        await this.core.load(n);
        const seen = new Set(n.transcript!.messages.map((m) => m.id));
        let refused: "stopped" | "permission" | undefined;
        try {
          // Checked again in the same step as the hand-over (O5): a Stop, a chain edit or a lower
          // permission during the load or the start means nothing goes out. A pause too.
          if (stopped()) throw new SendCancelled();
          await this.send(id, carried, attachments, {
            tether: true,
            beforeEnqueue: () => {
              refused = stopped() ? "stopped" : !permitted() ? "permission" : undefined;
              return !refused;
            },
          });
        } catch (e) {
          if (refused === "permission") allowed();
          throw e;
        }
        await this.answered(n, seen, () => { allowed(); return stopped(); });
        // Revalidated just before the replacement (R6b''): a Stop, a chain edit or a lower permission meanwhile leaves this thread.
        if (stopped()) throw new SendCancelled();
        allowed();
      } catch (e) {
        if (hop) {
          this.successorOf.delete(n);
          await this.interrupt(n.id).catch(() => {});
        }
        await this.close(n);
        await this.core.adapter(n.summary.harness).move?.discard?.(n.summary.nativeId).catch(() => {});
        this.core.dropFresh(n);
        throw e;
      } finally {
        this.core.unpin(n);
      }
      s.fallbackCarrySnapshot = undefined;
      if (hop) {
        if (s.provisionalHop === hop) s.provisionalHop = undefined;
        this.successorOf.delete(n);
        // Q1': both queues gated until the handover is done, then the survivor's drains.
        this.beginHandoffGate(s, n);
        try {
          await this.replaceWith(s, n);
        } finally {
          this.endHandoffGate(s, n);
          this.queue.later(n.id);
        }
      } else await this.replaceWith(s, n);
      // Taken once the new thread has this one's place (the handover moved them there): a handover
      // that fails leaves them for this thread's next message.
      this.notesSent(notes, s.id);
    } catch (e) {
      // Paused (stopAll) before the new thread answered: it was dropped above, and the message
      // waits in this session's queue (the queue's own stays where it was), so nothing completes
      // the source change without an answer.
      if (e instanceof SendCancelled && this.pausedAll() && !s.fallbackCarrySnapshot) {
        if (o.queued) throw new QueueDeferred();
        await this.queue.add(s.id, text, attachments, queued(o));
        return;
      }
      const snap = s.fallbackCarrySnapshot;
      if (snap) {
        s.fallbackCarrySnapshot = undefined;
        this.restoreCarrySnapshot(s, snap);
        // Stopped: restored, with no backoff on the step (only a failure backs off).
        if (e instanceof SendCancelled) throw e;
        const prefs = this.core.o.prefs.get(s.id);
        const progress: FallbackProgress = { ...prefs.fallbackProgress, steps: { ...prefs.fallbackProgress?.steps } };
        progress.steps[snap.index] = { ...progress.steps[snap.index], retryAt: this.core.now() + FALLBACK_BACKOFF_MS, why: "error" };
        this.core.o.prefs.set(s.id, { fallbackProgress: progress });
        this.core.o.prefs.flush();
      } else if (hop && e instanceof SendCancelled) {
        // A chain edit took the deferred carry away (and cleared what it had set): nothing to say.
        throw e;
      } else {
        this.markSourceSwitchFailed(s);
      }
      s.apply({ type: "msg", msg: notice(redact((e as Error)?.message ?? String(e)), "error") });
      throw e;
    } finally {
      if (hop && s.provisionalHop === hop) s.provisionalHop = undefined;
      if (hop && n) this.successorOf.delete(n);
      releaseLock?.();
      this.notesBack(notes, s.id);
      s.carrying = false;
      this.core.unpin(s);
    }
  }

  /** Back once the harness has answered, or says it won't. Slow isn't failed: its errors then show in the chat. */
  private async answered(n: Session, seen: Set<string>, cancelled?: () => boolean) {
    const until = this.core.now() + CARRY_ANSWER_MS;
    while (this.core.now() < until) {
      if (cancelled?.()) throw new SendCancelled();
      const fresh = (n.transcript?.messages ?? []).filter((m) => !seen.has(m.id));
      if (fresh.some((m) => m.role === "assistant" && !m.error && m.parts.length)) return;
      if (n.state.status === "idle" && !n.sending) {
        const said = fresh.find((m) => m.role === "notice" && m.level === "error");
        const failed = fresh.find((m) => typeof m.error === "string")?.error;
        if (said || failed || n.turnError) throw new Error(failed || said?.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(" ") || n.turnError);
        return;
      }
      await Bun.sleep(50);
    }
  }

  private carryCost(s: Session, n: Session) {
    const paid = n.state.billing?.kind === "apiKey" || n.state.billing?.kind === "provider";
    const costs = this.opts.costs;
    if (!costs) return;
    try {
      // Nothing in the ledger to carry: nothing was spent, unless it was and Tether can't say what.
      let cost = costs.carry(s.id, n.id);
      if (!cost && !s.fresh && !this.spendKnown(s)) {
        cost = costs.markUnknown(n.id, "earlier-usage");
        this.core.o.prefs.set(n.id, { metered: true });
      }
      if (cost && paid) n.setState({ cost });
    } catch {
      if (paid) n.setState({ cost: { estimated: true, complete: false, reasons: ["unsaved"] } });
      this.core.log("Couldn't carry this session's API cost to its new thread. Its total is unknown.");
    }
  }

  private async replaceWith(s: Session, n: Session) {
    const prefs = this.core.o.prefs;
    const { title, pinned, pinnedRow } = prefs.get(s.id);
    const kept = this.keptPrefs(s);
    // The pin goes with the conversation: the new thread takes the old one's place in Pinned.
    prefs.set(n.id, { movedTo: undefined, carried: undefined, carrying: undefined, ...(title ? { title } : {}), ...(pinned ? { pinned, pinnedRow } : {}), ...kept });
    const { forkedFrom, worktree: _, fallbackProgress: __, ...state } = kept;
    n.setState({ ...state, continuedIn: undefined, carried: undefined, retryThrottled: isSubscriptionSource(this.sourceOf(n)) ? undefined : !!kept.retryThrottled });
    n.movedTo = undefined;
    prefs.set(s.id, { movedTo: n.id, carried: true, projectPath: s.summary.projectPath, pinned: undefined, pinnedRow: undefined, nextSource: undefined, nextFallbackSettings: undefined, nextModel: undefined, nextBilling: undefined, nextDeployment: undefined, sourceSwitchFailed: undefined });
    this.core.moveSides(s.id, n.id);
    prefs.flush();
    s.movedTo = n.id;
    this.core.book.remove([s.id]);
    this.core.touch(n, { title: title ?? s.summary.title, ...(forkedFrom ? { forkedFrom } : {}) });
    this.core.book.upsert([n.summary]);
    this.carryCost(s, n);
    // What waits (scheduled messages too) goes on in the new thread, where the views go.
    await this.queue.handOver(s.id, n.id).catch((e) => this.core.log(`${s.id}: its queue stayed: ${e?.message ?? e}`));
    await this.close(s, true);
    s.setState({ continuedIn: n.id, carried: true, nextBilling: undefined, sourceSwitchFailed: undefined });
  }

  /**
   * The session to go on with, for an id that was opened again after it left memory: itself, unless
   * its harness can't start that id a second time. Then a new session takes over, in the same folder
   * with the same settings; views follow `continuedIn`.
   */
  async current(s: Session): Promise<Session> {
    if (s.movedTo) return this.current(await this.core.open(s.movedTo));
    if (!s.rebuilt || !s.fresh || s.driver || s.starting) return s;
    // A store appeared meanwhile: the id is taken, so it resumes.
    if (await this.core.hasStore(s)) {
      s.fresh = false;
      // Taken, maybe by only local commands (/exit in a TUI nobody used): its TUI going still checks that.
      // Still blank (no list shows such a store) until a real send clears it, so it opens again.
      s.freshTaken = true;
      return s;
    }
    if (!this.core.adapter(s.summary.harness).renew) return s;
    s.renewing ??= this.renew(s).finally(() => (s.renewing = undefined));
    return s.renewing;
  }

  private async renew(s: Session): Promise<Session> {
    const a = this.core.adapter(s.summary.harness);
    this.core.pin(s);
    try {
      const folder = this.core.folder(s.summary.projectPath);
      const { model, effort, permissionMode } = s.state;
      const source = this.sourceOf(s);
      const deployment = this.deploymentOf(s);
      const credential = this.credentialFor(s.summary.harness, source, deployment);
      const { nativeId, opts } = await a.renew!(folder, { ...(credential ? { credential } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(permissionMode ? { permissionMode } : {}) });
      const n = this.core.create(s.summary.harness, nativeId, folder, opts);
      const kept = this.keptPrefs(s);
      const { pinned, pinnedRow } = this.core.o.prefs.get(s.id);
      this.core.o.prefs.set(n.id, { source, ...(deployment ? { deployment } : {}), ...(pinned ? { pinned, pinnedRow } : {}), ...kept });
      const { forkedFrom, worktree: _, fallbackProgress: __, ...state } = kept;
      n.setState({ ...state, retryThrottled: isSubscriptionSource(source) ? undefined : !!kept.retryThrottled });
      this.core.touch(n, forkedFrom ? { forkedFrom } : {});
      try {
        await this.ensureDriver(n);
      } catch (e) {
        this.core.dropFresh(n);
        this.core.o.prefs.set(n.id, { blank: undefined });
        throw e;
      }
      s.movedTo = n.id;
      this.core.o.prefs.set(s.id, { blank: undefined, movedTo: n.id, pinned: undefined, pinnedRow: undefined });
      this.core.moveSides(s.id, n.id);
      return n;
    } finally {
      this.core.unpin(s);
    }
  }

  /**
   * The person's words to the agent, sent for them (a plan's notes or feedback): into the running
   * turn when the harness takes that, else as a new message.
   */
  async tell(id: string, text: string, attachments: Attachment[] = []) {
    const s = await this.core.open(id);
    if (s.state.status !== "idle" && s.capabilities.canSteer && s.driver?.steer && s.state.mode !== "terminal") return this.steer(id, text, attachments);
    return this.send(id, text, attachments);
  }

  /** A side chat (SPEC §16a) refuses `/` commands, whoever sends them. */
  sideCommand(id: string, text: string) {
    const why = this.core.o.prefs.get(id).sideOf ? sideCommandRefusal(text) : undefined;
    if (why) throw new Error(why);
  }

  /** Going into plan mode: the mode it leaves is kept, so approving a plan goes back to it. */
  private notePlanEntry(s: Session, mode: string | undefined) {
    const was = s.state.permissionMode;
    if (mode === PLAN_MODE && was && was !== PLAN_MODE && !s.summary.parentSessionId) this.core.o.prefs.set(s.id, { beforePlan: was });
  }

  /**
   * A message into the running turn (capabilities.canSteer), or into a subagent's own turn
   * (capabilities.subagents.steer "direct"). It can't be taken back once the harness has it.
   */
  async steer(id: string, text: string, attachments: Attachment[] = [], { clientId }: { clientId?: string } = {}) {
    if (!text?.trim() && !attachments.length) throw new Error("Type a message first.");
    if (text.length > MESSAGE_TEXT_MAX) throw new Error("That message is too long.");
    this.sideCommand(id, text);
    const s = await this.core.open(id);
    const parentId = s.summary.parentSessionId;
    // Paused (stopAll): a message to a subagent is refused (it has no queue); one to the main
    // session waits in its queue, as any send made while paused. Checked again right before the
    // harness gets it (steerOut), since a pause may land during the awaits in between.
    if (!parentId) this.commands.refuseAttachments(s, text, attachments.length);
    if (this.pausedAll()) {
      if (parentId) throw new Error(PAUSED_TEXT);
      return void (await this.queue.add(id, text, attachments, clientId ? { clientId } : {}));
    }
    if (parentId) {
      const how = s.capabilities.subagents.steer;
      if (!how) throw new Error("Subagents can't take messages here. Message the main session instead.");
      // Its main session's driver, however deep it is nested.
      const parent = this.rootOf(s);
      if (!s.childRunning || !parent?.driver) throw new Error("This subagent has finished. Message the main session instead.");
      if (how === "via-parent") return this.relay(parent, s, withAttachments(text, attachments));
      if (!parent.driver.steerSubagent) throw new Error("Subagents can't take messages here. Message the main session instead.");
      const d = parent.driver;
      const out = this.steerOut(() => d.steerSubagent!(s.summary.nativeId, withAttachments(text, attachments), attachments));
      if (!out) throw new Error(PAUSED_TEXT);
      return out;
    }
    // Diff, Copy, Usage, /status and the like: answered now, the turn goes on (SPEC §9 Commands).
    if (!parentId && s.state.status !== "idle" && this.commands.instant(s, text)) return void (await this.commands.run(s, text, { clientId }));
    if (!s.capabilities.canSteer) {
      // A command waits for the turn, as in the queue (SPEC §9 Commands), steering or not.
      if (s.state.status !== "idle" && (await this.commands.isCommand(s, text))) return void (await this.queue.add(id, text, attachments, clientId ? { clientId } : {}));
      throw new Error(`${AGENT_NAMES[s.summary.harness]} can't take a message while it works. Wait for it to finish.`);
    }
    // A send still on its way (Claude Code starting): this follows that message, into its turn.
    while (s.sending && s.sentOut !== s.sending) await Bun.sleep(20);
    if (s.state.mode === "terminal") return void (await this.queue.add(id, text, attachments, clientId ? { clientId } : {}));
    if (s.state.status === "idle" || !s.driver?.steer) throw new Error("Nothing is running to steer. Send it as a new message instead.");
    // A command waits for the turn, as in the queue (SPEC §9 Commands).
    if (await this.commands.isCommand(s, text)) return void (await this.queue.add(id, text, attachments, clientId ? { clientId } : {}));
    const d = s.driver;
    // The person's message into the turn (one Tether's own send started, say): a restore's note goes with it.
    const { out: text2, notes } = this.noted(id, text, {});
    const out = this.steerOut(() => d.steer!(withAttachments(text2, attachments), attachments));
    try {
      // Paused during the awaits above: it waits in the queue instead (the note stays for it).
      if (!out) return void (await this.queue.add(id, text, attachments, clientId ? { clientId } : {}));
      s.turnActed = true;
      await out;
      this.notesSent(notes, id);
    } finally {
      this.notesBack(notes, id);
    }
  }

  // ---------------- subagents steered through the main agent (SPEC §6a) ----------------

  /**
   * Asks the main agent to pass a message on to a running subagent (subagents.steer "via-parent").
   * The message shows in the subagent's view as yours, "sending" until the main agent's delivering
   * tool call is seen, or "failed" when its turn ends without one.
   */
  private async relay(parent: Session, child: Session, text: string) {
    const d = parent.driver!;
    if (!d.relayMessage) throw new Error("Subagents can't take messages here. Message the main session instead.");
    const ask = FROM_TETHER + d.relayMessage(child.summary.nativeId, text);
    const msgId = `n-relay-${randomUUID()}`;
    const entry = { childId: child.id, nativeId: child.summary.nativeId, msgId, text };
    const list = this.relays.get(parent.id) ?? [];
    list.push(entry);
    this.relays.set(parent.id, list);
    child.apply({ type: "msg", msg: { id: msgId, role: "user", ts: this.core.now(), relay: "sending", parts: [{ type: "text", text }] } });
    try {
      if (parent.state.status !== "idle" && d.steer) {
        const out = this.steerOut(() => d.steer!(ask));
        // Paused (stopAll): a relay has nowhere to wait; it fails, as one the main agent didn't pass on.
        if (!out) throw new Error(PAUSED_TEXT);
        await out;
      } else await this.send(parent.id, ask, [], { tether: true });
    } catch (e) {
      this.relayDone(parent.id, entry, "failed");
      throw e;
    }
  }

  /** A tool call of a main session's: one of its pending relays delivered? */
  private relayCheck(sessionId: string, parts: Msg["parts"]) {
    const list = this.relays.get(sessionId);
    const d = this.core.sessions.get(sessionId)?.driver;
    if (!list?.length || !d?.relayedBy) return;
    for (const p of parts) {
      if (p.type !== "tool") continue;
      const hit = list.find((r) => d.relayedBy!(r.nativeId, p, r.text));
      if (hit) this.relayDone(sessionId, hit, "delivered");
    }
  }

  /** The harness reports the main agent messaged a subagent: the oldest message pending for it went. */
  private relayed(sessionId: string, nativeId: string) {
    const hit = this.relays.get(sessionId)?.find((r) => r.nativeId === nativeId);
    if (hit) this.relayDone(sessionId, hit, "delivered");
  }

  /** The main agent's turn ended: what it didn't pass on (and isn't about to) wasn't delivered. */
  private relayTurnEnded(sessionId: string) {
    if (!this.relays.get(sessionId)?.length) return;
    // A relay that arrived as the turn ended starts a turn of its own: give it that turn.
    setTimeout(() => {
      const s = this.core.sessions.get(sessionId);
      if (s && s.state.status !== "idle") return;
      for (const r of [...(this.relays.get(sessionId) ?? [])]) this.relayDone(sessionId, r, "failed");
    }, 3000).unref?.();
  }

  private relayDone(parentId: string, r: { childId: string; msgId: string }, how: "delivered" | "failed") {
    const list = (this.relays.get(parentId) ?? []).filter((x) => x !== r);
    if (list.length) this.relays.set(parentId, list);
    else this.relays.delete(parentId);
    const c = this.core.sessions.get(r.childId);
    const m = c?.transcript?.get(r.msgId);
    if (c && m) c.apply({ type: "msg", msg: { ...m, relay: how } });
  }

  /** A status change made by the core itself (not the driver), with the same consequences. */
  private status(s: Session, status: LiveState["status"]) {
    const before = s.state.status;
    if (s.setState({ status })) this.statusChanged(s, before);
  }

  /** The commands left in background terminals with more access than what's shown (the header's note). */
  async stopBackground(id: string) {
    const s = await this.core.open(id);
    await s.driver?.stopBackground?.();
  }

  /** Ctrl+B for one subagent or command (SPEC §6a). `id`: the session whose transcript has the call. */
  async backgroundSubagent(id: string, toolId: string) {
    const s = await this.core.open(id);
    const root = s.summary.parentSessionId ? this.rootOf(s) : s;
    await root?.driver?.backgroundSubagent?.(toolId);
  }

  /** The main session a subagent runs under (nested ones too), which has the driver. */
  private rootOf(s: Session): Session | undefined {
    const known = s.rootId ? this.core.sessions.get(s.rootId) : undefined;
    if (known) return known;
    let at: Session | undefined = s;
    for (let i = 0; at?.summary.parentSessionId && i < 50; i++) at = this.core.sessions.get(at.summary.parentSessionId);
    return at;
  }

  /**
   * Holds an idle session (modules: a checkpoint restore): sends queue and the queue waits until the
   * release, which lets it go on. Refused unless it's idle with nothing being sent.
   */
  /** why the session is held, when it is (shell commands and the terminal refuse meanwhile) */
  heldWhy(id: string): string | undefined {
    const own = this.holds.get(id);
    if (own || !this.heldFolders.size) return own;
    const s = this.core.sessions.get(id);
    if (!s || s.summary.parentSessionId) return undefined;
    const p = realOf(s.summary.projectPath);
    for (const [root, why] of this.heldFolders) if (overlaps(p, root)) return why;
    return undefined;
  }

  /**
   * Holds every main session whose folder is in `folder` or holds it (its agent can edit it there),
   * loaded or not, and any made there meanwhile (a checkpoint restore changing a repo's files): as
   * `hold`. Refused while one of them is working.
   */
  holdFolder(folder: string, why: string): () => void {
    const root = realOf(folder);
    if (this.heldFolders.has(root)) throw new Error(this.heldFolders.get(root));
    const inside = (s: Session) => !s.summary.parentSessionId && overlaps(realOf(s.summary.projectPath), root);
    for (const s of this.core.sessions.values()) {
      if (inside(s) && (s.state.status !== "idle" || s.sending || s.starting)) throw new Error(`“${s.summary.title || AGENT_NAMES[s.summary.harness]}” is working.`);
    }
    this.heldFolders.set(root, why);
    return () => {
      if (this.heldFolders.get(root) !== why) return;
      this.heldFolders.delete(root);
      for (const s of this.core.sessions.values()) if (inside(s)) this.queue.later(s.id);
    };
  }

  hold(id: string, why: string): () => void {
    const s = this.core.sessions.get(id);
    if (s && (s.state.status !== "idle" || s.sending || s.starting)) throw new Error(`${AGENT_NAMES[s.summary.harness]} is working.`);
    if (this.holds.has(id)) throw new Error(this.holds.get(id));
    this.holds.set(id, why);
    return () => {
      if (this.holds.get(id) !== why) return;
      this.holds.delete(id);
      this.queue.later(id);
    };
  }

  /**
   * Stop. `whilePaused` (stopAll): only while the runner is still paused, checked after each await
   * before anything is stopped, so a resumeAll meanwhile stops nothing more.
   */
  async interrupt(id: string, o?: { whilePaused?: boolean }) {
    const s = await this.core.open(id);
    if (o?.whilePaused && !this.pausedAll()) return;
    if (s.retry) this.cancelRetrySession(s, { due: "stopped" });
    this.cancelFallbackTimer(id);
    const hopOwner = this.successorOf.get(s);
    if (hopOwner) {
      hopOwner.retrySuppressed = true;
      hopOwner.provisionalHop?.abort("cancelled");
      if (hopOwner.state.queue.length) this.queue.hold(hopOwner, "stopped");
    }
    const hop = s.provisionalHop;
    if (this.fallingBack.has(s) || hop) s.retrySuppressed = true;
    if (hop) {
      hop.abort("cancelled");
      if (hop.successor && hop.successor !== s) await this.interrupt(hop.successor.id, o).catch(() => {});
      if (o?.whilePaused && !this.pausedAll()) return;
      // Stopped during provisional startup while idle: hold waiting queue items "stopped" so they
      // don't drain on the exhausted source after abort, while leaving session state otherwise untouched.
      if (s.state.status === "idle" && !s.sending && !s.summary.parentSessionId) {
        if (s.state.queue.length) this.queue.hold(s, "stopped");
        return;
      }
    }
    const parentId = s.summary.parentSessionId;
    if (parentId) {
      // A subagent: stop just it (SPEC §6a). Its main session's process runs it, however deep it is nested.
      this.desk.cancel((r) => r.sessionId === id);
      const parent = this.rootOf(s);
      if (!s.childRunning || !parent?.driver?.stopSubagent) return;
      await parent.driver.stopSubagent(s.summary.nativeId);
      return;
    }
    // The TUI drives: Tether runs nothing to stop there (Esc in the terminal does).
    if (s.state.mode === "terminal") return;
    // Whatever it asked is moot now (the harness stops waiting too).
    this.desk.stop(id);
    // Stop keeps the queue, held, until you send (SPEC §9).
    this.queue.hold(s, "stopped");
    if (s.state.status !== "idle" || s.sending) s.stopped = true;
    // Saved now: a restart before the stop takes effect must not continue a turn you stopped.
    if (this.core.o.prefs.get(id).running || this.core.o.prefs.get(id).continues) {
      this.core.o.prefs.set(id, { running: undefined, continues: undefined, restartWait: undefined });
      this.core.o.prefs.flush();
    }
    // Stopped before the harness has the message (it may still be starting): it never goes out.
    if (s.sending && (!s.driver || s.sentOut !== s.sending)) {
      // Free at once: a send right after this goes ahead (on the same start).
      s.cancelSend = s.sending;
      s.sending = undefined;
      return this.status(s, "idle");
    }
    await s.driver?.interrupt();
  }

  /**
   * A model from the menu or typed (SPEC §10 "Other model or deployment…"). Refused: the chat says
   * why and the model stays as it was. While a source change waits for the next message, the pick is
   * for the new source: held (`nextModel`) for the thread the change starts, never sent to the source
   * being left (a deployment name to the ChatGPT daemon, or a model id to an Azure process).
   */
  async setModel(id: string, model: string) {
    const parsed = parseSessionId(id);
    // From a page that still lists it.
    if (model === "default" && parsed) model = this.core.adapter(parsed.harness).unset?.model ?? model;
    try {
      const problem = modelIdProblem(model);
      if (problem) throw new Error(`That model name won't do. ${problem}`);
      const next = this.core.o.prefs.get(id).nextSource;
      if (next) return await this.holdNextModel(id, next, model);
      await this.setting(id, { model }, (d) => d.setModel(model));
    } catch (e) {
      const s = await this.core.open(id).catch(() => undefined);
      if (s && !s.summary.parentSessionId) {
        await this.core.load(s).catch(() => {});
        s.apply({ type: "msg", msg: notice(redact((e as Error)?.message ?? String(e)), "error") });
      }
      throw e;
    }
  }

  /** A model for the source a pending change goes to: its new thread starts on it. */
  private async holdNextModel(id: string, source: BillingSource, model: string) {
    const s = await this.core.open(id);
    if (s.summary.parentSessionId) throw new Error("Change settings on the main session. A subagent keeps the settings it started with.");
    if (hasSourceModels(source) && model !== "default" && !this.sourceModels(s.summary.harness, source).some((d) => d.name === model)) throw new Error(source === "azure" ? `${model} isn't a deployment in Settings, Azure. The model is unchanged.` : "Choose a configured model in Settings, Bedrock.");
    // A source with configured models keeps the pick in nextDeployment.
    const picked = model === "default" ? undefined : model;
    const patch = hasSourceModels(source) ? { nextDeployment: picked } : { nextModel: picked };
    this.core.o.prefs.set(id, patch);
    this.core.o.prefs.flush();
    s.setState(patch);
  }

  async setEffort(id: string, effort: string) {
    await this.setting(id, { effort }, (d) => d.setEffort?.(effort) ?? Promise.resolve());
  }

  /**
   * /clear, /new (SPEC §9 Commands): a new session in the same folder, with the same harness,
   * source, model, effort and mode, started now; the old one stays. In a worktree it's one more of
   * its users, as a fork is. `title`: its name.
   */
  async freshSession(s: Session, title?: string): Promise<string> {
    const prefs = this.core.o.prefs.get(s.id);
    if (prefs.sideOf || s.summary.sideOf) throw new Error("A side chat can't start a new session. Use /clear in the main session.");
    const { effort, permissionMode } = s.state;
    // What its next send would run on: a source change waiting (and its model), a deployment picked mid-turn.
    const source = prefs.nextSource ?? this.sourceOf(s);
    const model = prefs.nextDeployment && hasSourceModels(source) ? prefs.nextDeployment : prefs.nextSource && prefs.nextModel ? prefs.nextModel : s.state.model;
    const { sessionId } = await this.newSession({ harness: s.summary.harness, projectPath: s.summary.projectPath, source, ...(model && model !== "default" ? { model } : {}), ...(effort ? { effort } : {}), ...(permissionMode ? { permissionMode } : {}) }, true);
    const n = await this.core.open(sessionId);
    const rec = prefs.worktree;
    if (rec) this.core.setWorktree(n, { path: rec.path, branch: rec.branch, repo: rec.repo, joined: true, ...(rec.handMade ? { handMade: true } : {}) });
    if (title) {
      this.core.o.prefs.set(sessionId, { title });
      this.core.o.prefs.flush();
      this.core.touch(n, { title });
    }
    return sessionId;
  }

  async setPermissionMode(id: string, mode: string) {
    // A side chat (SPEC §16a) stays in its harness's read-only mode.
    if (this.core.o.prefs.get(id).sideOf) {
      const s = await this.core.open(id);
      if (mode !== s.capabilities.readOnlyMode) throw new Error(SIDE_STAYS);
    }
    await this.setting(id, { permissionMode: mode }, (d) => d.setPermissionMode(mode));
  }

  /** A person answers a request (SPEC §7); the first answer wins. */
  async answerRequest(_sessionId: string, requestId: string, a: RequestAnswer) {
    this.desk.answer(requestId, a);
  }

  async listModels(harness: HarnessId, sessionId?: string): Promise<ModelList> {
    const s = sessionId ? this.core.sessions.get(sessionId) : undefined;
    const credential = s ? this.opts.credentials?.snapshot(this.sourceOf(s), this.deploymentOf(s)) : undefined;
    return this.core.adapter(s?.summary.harness ?? harness).listModels(s?.driver, credential);
  }

  /**
   * At start: sessions whose harness kept their turn going while the runner was away
   * (capabilities.persistent) are joined again, so their requests and status reach Tether.
   */
  async rejoin() {
    // Cut off before its first message reached a store: there's no turn to go on with.
    for (const id of this.core.o.prefs.running()) if (this.core.o.prefs.get(id).blank) this.core.o.prefs.set(id, { running: undefined });
    const persistent = (id: string) => {
      const harness = parseSessionId(id)?.harness;
      return !!harness && !!this.core.o.adapters.find((a) => a.id === harness)?.capabilities.persistent;
    };
    // Turns that were running, and sessions with requests saved from before the restart.
    // A turn a restart cut off (its harness didn't keep it going): on Home, for you to pick up.
    // Recorded once: `running` becomes `cutOff` (the session's notice still goes in when it's read),
    // so a later restart doesn't bring it back after you marked it read.
    // A turn a restart cut off goes on by itself (SPEC §4): Tether resumes the session with a short
    // message of its own, again after each restart that cuts the continued turn off too. Not for a
    // session waiting on you (its saved request is asked again), nor when it looks like a crash loop:
    // a restart within AUTO_CONTINUE_GUARD_MS of the last automatic continue, or a turn continued
    // AUTO_CONTINUE_MAX times without ending. Those fall back to Failed on Home and a held queue.
    const waiting = new Set(this.desk.broker.sessions(true));
    const continuing: string[] = [];
    for (const id of this.core.o.prefs.running())
      if (!persistent(id) && parseSessionId(id) && !this.core.o.prefs.get(id).retry) {
        const p = this.core.o.prefs.get(id);
        const why = waiting.has(id)
          ? "it's waiting for you"
          : p.autoContinuedAt && this.core.now() - p.autoContinuedAt < AUTO_CONTINUE_GUARD_MS
            ? `it was continued ${Math.round((this.core.now() - p.autoContinuedAt) / 1000)}s ago`
            : (p.continues ?? 0) >= AUTO_CONTINUE_MAX
              ? `its turn was already continued ${p.continues} times`
              : undefined;
        if (!why) {
          // `running` stays until the wait resolves: a restart meanwhile comes back here.
          this.core.o.prefs.set(id, { cutOff: undefined, restartWait: p.restartWait ?? this.core.now() });
          this.restartWaits.add(id);
          this.queue.notCutOff(id);
          continuing.push(id);
          continue;
        }
        this.core.log(`${id}: not continuing the turn the restart cut off: ${why}`);
        this.read.set(id, { failure: "The runner restarted mid-turn." });
        this.core.o.prefs.set(id, { running: undefined, cutOff: true, restartWait: undefined, liveSubagents: undefined });
      }
    this.core.o.prefs.flush();

    const ids = [...new Set([...this.core.o.prefs.running(), ...this.desk.broker.sessions(true)])].filter(persistent);
    // Awaited (the queue is restored after this): a queued message never jumps ahead of the continue.
    await Promise.all([...ids.map((id) => this.rejoinOne(id)), ...continuing.map((id) => this.autoContinue(id))]);
  }

  /**
   * Continues a turn a runner restart cut off: Tether's notice in the transcript, then Tether's own
   * message (marked, so it reads as Tether's) asking the agent to carry on. The session's settings go
   * with it as with any send. If it can't, the session falls back to Failed and a held queue.
   */
  private async autoContinue(id: string) {
    let s: Session | undefined;
    try {
      s = await this.core.open(id);
      this.core.pin(s);
      if (this.storeQuiet(s)) return await this.continueOnceQuiet(s);
      await this.core.load(s);
      // Still being written: the rest happens in the background once it's quiet (rejoin, and the
      // queues it restores, don't wait for this session). The same notice after another restart.
      if (this.restartWaits.has(id)) {
        s.apply({ type: "msg", msg: { ...notice(waitingText(s.summary.harness)), id: `n-wait-${id}-${this.core.o.prefs.get(id).restartWait}` } });
        s.setState({ restartWait: true });
        this.queue.hold(s, "restart");
      }
      void this.continueOnceQuiet(s);
    } catch (e) {
      this.continueFailed(id, s, e);
      if (s) this.core.unpin(s);
    }
  }

  /**
   * Waits for the session's store, then ends the wait one way or another: Claude Code from before
   * the restart may still be running the turn (the runner crashed and left it behind), so it waits
   * until the store has been quiet a while, so two processes never drive one session. A process
   * silent longer than that (a long tool call) can still overlap: production's systemd unit ends
   * leftover children on a restart anyway.
   */
  private async continueOnceQuiet(s: Session) {
    const id = s.id;
    const on = () => this.restartWaits.has(id);
    try {
      const quiet = await this.waitQuiet(s);
      // Stopping: `running` stays saved, and the next start waits on.
      if (this.stopping || !on()) return;
      if (!quiet) {
        this.read.set(id, { failure: `Couldn't tell whether ${AGENT_NAMES[s.summary.harness]} from before the restart was still working.` });
        s.apply({ type: "msg", msg: notice(`Couldn't tell whether ${AGENT_NAMES[s.summary.harness]} from before the restart was still working. Send a message to carry on.`, "warning") });
        this.queue.hold(s, "restart", { due: "restart" });
        return this.endWait(s);
      }
      await this.terminal?.settled(s);
      await this.core.syncFromStore(s);
      await this.core.load(s);
      if (!on()) return;
      // The turn finished after all (the store has its answer after the last prompt), or you pressed
      // Stop meanwhile: nothing to continue, and what waited for the store goes on.
      const lost = this.core.o.prefs.get(id).liveSubagents ?? [];
      const finished = turnFinished(s.transcript?.messages ?? []);
      if (!this.core.o.prefs.get(id).running || (finished && !lost.length)) {
        this.endWait(s);
        if (s.state.queueHeldBy === "restart") this.queue.release(s);
        this.core.log(`${id}: the cut-off turn had finished or was stopped; not continued`);
        return this.queue.later(id);
      }
      // Paused (stopAll): not continued, as if you had pressed Stop. What waits stays held.
      if (this.pausedAll()) {
        this.endWait(s);
        this.core.o.prefs.set(id, { running: undefined, continues: undefined, liveSubagents: undefined });
        this.core.o.prefs.flush();
        this.queue.hold(s, "stopped");
        s.apply({ type: "msg", msg: notice("The cut-off turn wasn't continued: Tether was stopped from the desktop app.") });
        this.core.log(`${id}: paused (stopAll); the cut-off turn isn't continued`);
        return;
      }
      this.core.o.prefs.set(id, { liveSubagents: undefined });
      if (lost.length) this.core.log(`${id}: the restart stopped ${lost.length} subagent(s); asking for them again`);
      await this.send(id, restartText(lost, !finished), [], { tether: true, continued: true });
    } catch (e) {
      this.continueFailed(id, s, e);
    } finally {
      this.core.unpin(s);
    }
  }

  /** The wait is over. `running` stays saved only for a turn that goes on from here. */
  private endWait(s: Session, turnGoesOn = false) {
    this.restartWaits.delete(s.id);
    s.setState({ restartWait: undefined });
    this.core.o.prefs.set(s.id, { restartWait: undefined, liveSubagents: undefined, ...(turnGoesOn ? {} : { running: undefined }) });
    this.core.o.prefs.flush();
    this.core.touch(s);
  }

  private continueFailed(id: string, s: Session | undefined, e: any) {
    const why = String(e?.message ?? e).replace(/[.\s]+$/, "");
    this.core.log(`${id}: couldn't continue after the restart: ${why}`);
    // You pressed Stop as it went out, or a turn got there first: nothing went wrong.
    if (e instanceof SendCancelled || /still working/i.test(why)) {
      if (s && this.restartWaits.has(id)) {
        this.endWait(s, true);
        if (s.state.queueHeldBy === "restart") this.queue.release(s);
      }
      return;
    }
    this.restartWaits.delete(id);
    this.core.o.prefs.set(id, { running: undefined, restartWait: undefined, liveSubagents: undefined });
    this.core.o.prefs.flush();
    s?.setState({ restartWait: undefined });
    this.read.set(id, { failure: `Couldn't continue after the restart: ${why}.` });
    if (s) {
      // One notice: a failed start already said why in the transcript.
      if (!s.state.error) s.apply({ type: "msg", msg: notice(`Couldn't continue after the restart: ${why}. Send a message to continue.`, "warning") });
      this.queue.hold(s, "restart", { due: "restart" });
      this.core.touch(s);
    }
  }

  /** The session's store hasn't changed for `quiet.quietMs` (or the harness can't say). */
  private storeQuiet(s: Session): boolean {
    const at = this.core.adapter(s.summary.harness).storeChangedAt?.(s.summary.nativeId, s.summary.projectPath);
    return at === undefined || this.core.now() - at >= this.quiet.quietMs;
  }

  /**
   * Waits, checking every `quiet.pollMs`, until the store is quiet: false `quiet.maxMs` after the wait
   * began (across restarts). Gives up looking if the wait ends or the runner stops.
   */
  private async waitQuiet(s: Session): Promise<boolean> {
    const until = (this.core.o.prefs.get(s.id).restartWait ?? this.core.now()) + this.quiet.maxMs;
    while (!this.storeQuiet(s)) {
      if (this.core.now() >= until) return false;
      if (this.stopping || !this.restartWaits.has(s.id)) return true;
      await Bun.sleep(this.quiet.pollMs);
    }
    return true;
  }

  /** Rejoins one session, trying again a few times (the harness's daemon may be slow or restarting). */
  private async rejoinOne(id: string) {
    for (let attempt = 0; ; attempt++) {
      try {
        const s = await this.core.open(id);
        await this.core.load(s);
        // A session that was live before the restart is never refused by the live-session limit.
        await this.ensureDriver(s, !!this.opts.credentials, false);
        this.core.log(`rejoined ${id}`);
        // It finished while the runner was away.
        if (s.state.status === "idle" && !s.driver?.busy()) this.core.o.prefs.set(id, { running: undefined });
        break;
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        if (attempt >= this.rejoinRetries.length || /isn't on this runner|isn't a session id/.test(msg)) {
          // Not rejoined: its saved requests stay as they are (nothing says they were answered).
          this.core.log(`couldn't rejoin ${id}: ${msg}`);
          this.core.o.prefs.set(id, { running: undefined });
          return;
        }
        this.core.log(`couldn't rejoin ${id} yet (${msg}); trying again`);
        await Bun.sleep(this.rejoinRetries[attempt]!);
      }
    }
    // The harness asks again what it still waits on, right after the rejoin. A saved request it
    // doesn't ask again was answered elsewhere (its own TUI) while Tether was away; an answer given
    // here for one it never asks again is dropped too.
    await Bun.sleep(this.reaskMs);
    let n = 0;
    this.desk.cancel((_r, chain, restored) => restored && chain.at(-1) === id && ++n > 0, "elsewhere");
    this.desk.broker.forgetPredecided(id);
    if (n) {
      const s = this.core.sessions.get(id);
      if (s) {
        await this.core.load(s).catch(() => {});
        s.apply({ type: "msg", msg: notice(n === 1 ? "A request was answered elsewhere while Tether was away." : `${n} requests were answered elsewhere while Tether was away.`) });
      }
    }
  }

  /** Pauses between rejoin attempts. */
  rejoinRetries = [5_000, 20_000, 60_000, 180_000];

  /** How long a rejoined harness has to ask again what it still waits on. */
  reaskMs = 5000;

  /** Closes every live session (runner shutdown): their harnesses flush their stores. */
  async closeAll() {
    // What's open now is asked again after the restart: it stays saved.
    this.stopping = true;
    this.retries.stop();
    for (const timer of this.fallbackTimers.values()) clearTimeout(timer);
    this.fallbackTimers.clear();
    this.queue.stop();
    this.desk.broker.freeze();
    await Promise.all([...this.core.sessions.values()].filter((s) => s.driver).map((s) => this.close(s)));
  }

  // ---------------- lifecycle ----------------

  private async setting(id: string, patch: StartOpts, apply: (d: Driver) => Promise<void>) {
    const s = await this.core.open(id);
    if (s.retry) this.cancelRetrySession(s);
    if (s.summary.parentSessionId) throw new Error("Change settings on the main session. A subagent keeps the settings it started with.");
    // A handoff TUI drives (SPEC §8), or is being started: it takes no settings from Tether, so a
    // change here would only pretend.
    if ((s.state.mode === "terminal" || this.terminal?.blocked(s)) && s.capabilities.terminal === "handoff") {
      const hint = this.core.adapter(s.summary.harness).terminalSettingsHint;
      throw new Error(`${HARNESS_LABELS[s.summary.harness]} is open in the terminal. Change it there${hint ? ` (${hint})` : ""}.`);
    }
    // One change at a time per session: each waits for the harness to take it (or not) before the next.
    const run = (s.settingChain ?? Promise.resolve()).catch(() => {}).then(() => this.applySetting(s, patch, apply));
    s.settingChain = run;
    return run;
  }

  private async applySetting(s: Session, patch: StartOpts, apply: (d: Driver) => Promise<void>) {
    const id = s.id;
    const before = this.core.o.prefs.get(id);
    const source = this.sourceOf(s);
    const providerModel = patch.model !== undefined && hasSourceModels(source);
    if (providerModel) {
      const deployment = this.sourceModels(s.summary.harness, source).find((d) => d.name === patch.model);
      if (!deployment) throw new Error(source === "azure" ? `${patch.model} isn't a deployment in Settings, Azure. The model is unchanged.` : "Choose a configured model in Settings, Bedrock.");
      if (s.state.terminal || s.state.mode === "terminal") throw new Error(source === "azure" ? "Close the terminal before changing the Azure deployment." : "Close the terminal before changing the Bedrock model.");
      // Its process is priced for the deployment it started on: a turn running there keeps it, and
      // the new one waits for the next send, which restarts the process priced for that one.
      // A process whose gateway pins its deployment (Bedrock; Claude on Azure) can't switch in place either.
      if (this.turnBusy(s) || (this.pinsDeployment(s.summary.harness, source) && s.driver)) return this.holdDeployment(s, patch.model!);
      this.holdDeployment(s, undefined);
    }
    const shown: StartOpts = Object.fromEntries(Object.keys(patch).map((k) => [k, (s.state as any)[k]]));
    this.core.o.prefs.set(id, { projectPath: s.summary.projectPath, ...patch, ...(providerModel ? { deployment: patch.model } : {}) });
    s.rolledBack = undefined;
    this.noteTurnSettings(s, patch);
    if (patch.permissionMode) this.notePlanEntry(s, patch.permissionMode);
    s.setState(patch);
    // Starting with the old settings right now: applied as soon as it's up.
    const d = s.driver ?? (s.starting ? await s.starting.catch(() => undefined) : undefined);
    if (!d) return patch.permissionMode ? this.lookForRunning(s) : undefined;
    try {
      await withTimeout(apply(d), this.settingMs, "didn't answer");
      // A harness that confirms settings itself (capabilities.persistent): shown as applied only
      // once it reports them (the report clears the pref, see the sink).
      if (s.capabilities.persistent) {
        const keys = Object.keys(patch) as ("model" | "effort" | "permissionMode")[];
        const until = this.core.now() + this.confirmMs;
        while (keys.some((k) => this.core.o.prefs.get(id)[k] !== undefined) && this.core.now() < until) await Bun.sleep(50);
        if (keys.some((k) => this.core.o.prefs.get(id)[k] !== undefined)) throw new Error("it didn't confirm the change");
      }
    } catch (e: any) {
      // Not applied: what every device shows, and what the next start sends, go back to how they
      // were, so nothing runs with settings other than those shown. A late confirmation still
      // counts (the sink says so).
      const undo = Object.fromEntries(Object.keys(patch).map((k) => [k, (before as any)[k]]));
      this.core.o.prefs.set(id, { ...undo, ...(providerModel ? { deployment: before.deployment } : {}) });
      s.rolledBack = patch;
      this.rollBackTurnSettings(s, shown);
      s.setState(shown);
      throw new Error(`${HARNESS_LABELS[s.summary.harness]} didn't take that setting (${e?.message ?? e}). It's unchanged.`);
    }
  }

  /** A turn runs, or is being started: its process and settings are in use. */
  private turnBusy(s: Session): boolean {
    return !!(s.sending || s.starting || s.carrying || s.state.status !== "idle" || s.driver?.turnRunning?.());
  }

  /**
   * A source model picked while a turn ran, kept (across restarts too) until the next send
   * applies it. The one it runs on now, or undefined, cancels it.
   */
  private holdDeployment(s: Session, deployment: string | undefined) {
    const next = deployment && deployment !== this.deploymentOf(s) ? deployment : undefined;
    if (next === this.core.o.prefs.get(s.id).nextDeployment) return;
    this.core.o.prefs.set(s.id, { nextDeployment: next });
    this.core.o.prefs.flush();
    s.setState({ nextDeployment: next });
  }

  /**
   * At a send, before the process is checked: a held deployment becomes the session's deployment and
   * model. Its credential revision differs, so ensureDriver restarts the idle process priced for it.
   */
  private applyNextDeployment(s: Session) {
    const next = this.core.o.prefs.get(s.id).nextDeployment;
    if (!next) return;
    const go = hasSourceModels(this.sourceOf(s)) ? { deployment: next, model: next } : {};
    this.core.o.prefs.set(s.id, { ...go, nextDeployment: undefined });
    this.core.o.prefs.flush();
    s.setState({ ...(go.model ? { model: go.model } : {}), nextDeployment: undefined });
  }

  /**
   * The mode of a stored session changed: what it left running (a command in a background terminal)
   * keeps its old settings, so the session joins again to say so, with no turn started. The join
   * applies the mode too. Nothing left running: it stays stored, and the change waits for the next
   * send. A join that fails leaves it at that.
   */
  private async lookForRunning(s: Session) {
    const a = this.core.adapter(s.summary.harness);
    if (s.fresh || !(await a.backgroundRuns?.(s.summary.nativeId).catch(() => false))) return;
    await this.core.load(s);
    await this.ensureDriver(s).catch(() => {});
  }

  /**
   * A setting changes while a turn runs on a harness where that counts from the next turn
   * (capabilities.settingsApply "nextTurn"): the turn's own value is kept beside it, so it shows
   * honestly ("Read only from the next turn") until the turn ends. Only for a turn that really runs
   * (not a send still starting one), and only when the harness doesn't report the running turn's
   * settings itself (capabilities.persistent: it does, as `turnSettings`, knowing them exactly).
   */
  private noteTurnSettings(s: Session, patch: StartOpts) {
    if (s.capabilities.settingsApply !== "nextTurn" || s.capabilities.persistent || s.state.status === "idle" || (s.sending && s.sentOut !== s.sending) || s.summary.parentSessionId) return;
    const turn = { ...s.state.turnSettings };
    for (const k of ["model", "effort", "permissionMode"] as const) {
      const v = patch[k];
      if (v === undefined || v === s.state[k]) continue;
      if (!(k in turn) && s.state[k] !== undefined) turn[k] = s.state[k];
      // Changed back to what the turn runs with: nothing differs any more.
      if (turn[k] === v) delete turn[k];
    }
    s.setState({ turnSettings: Object.keys(turn).length ? turn : undefined });
  }

  /** A change rolled back: the turn's own values are what shows again. */
  private rollBackTurnSettings(s: Session, shown: StartOpts) {
    // A harness that reports the turn's settings itself keeps them right.
    if (!s.state.turnSettings || s.capabilities.persistent) return;
    const turn = { ...s.state.turnSettings };
    for (const k of Object.keys(shown) as ("model" | "effort" | "permissionMode")[]) if (turn[k] === shown[k]) delete turn[k];
    s.setState({ turnSettings: Object.keys(turn).length ? turn : undefined });
  }

  /** How long a live setting change may take before it counts as failed (and is rolled back). */
  settingMs = 30_000;
  /** How long a send waits for the harness to confirm a setting it hasn't confirmed yet. */
  confirmMs = 10_000;

  /**
   * Before a live send, on a harness that confirms settings itself (capabilities.persistent): a
   * setting made in Tether that it hasn't confirmed yet (its pref is still pending) is applied again
   * and waited for. A turn never runs with settings other than those shown: if it can't be
   * confirmed, the change is dropped, the session shows what the harness last confirmed, and this
   * send fails saying so (the next one goes out on the confirmed settings).
   */
  private async confirmSettings(s: Session, d: Driver) {
    if (!s.capabilities.persistent) return;
    const pending = () => {
      const p = this.core.o.prefs.get(s.id);
      return (["model", "effort", "permissionMode"] as const).filter((k) => p[k] !== undefined);
    };
    const keys = pending();
    if (!keys.length) return;
    const p = this.core.o.prefs.get(s.id);
    try {
      for (const k of keys) {
        const v = p[k]!;
        await withTimeout(k === "model" ? d.setModel(v) : k === "effort" ? (d.setEffort?.(v) ?? Promise.resolve()) : d.setPermissionMode(v), this.settingMs, "didn't answer");
      }
      const until = this.core.now() + this.confirmMs;
      while (pending().length && this.core.now() < until) await Bun.sleep(50);
    } catch {}
    const left = pending();
    if (!left.length) return;
    // Given up on: it goes, and the session shows what the harness last confirmed.
    const back: StartOpts = Object.fromEntries(left.map((k) => [k, s.confirmed?.[k]]));
    this.core.o.prefs.set(s.id, Object.fromEntries(left.map((k) => [k, undefined])));
    s.rolledBack = Object.fromEntries(left.map((k) => [k, p[k]]));
    const label = (k: (typeof left)[number]) => (k === "permissionMode" ? "mode" : k);
    const was = left.map((k) => `${label(k)} ${back[k] ?? "as it was"}`).join(", ");
    if (Object.values(back).some((v) => v !== undefined)) s.setState(Object.fromEntries(Object.entries(back).filter(([, v]) => v !== undefined)));
    throw new Error(`${HARNESS_LABELS[s.summary.harness]} didn't confirm your new ${left.map(label).join(" and ")}, so it's back to ${was} and nothing was sent. Send again to go ahead with that, or change it again.`);
  }

  /**
   * Hands a live session over (to its TUI, SPEC §8 handoff): the driver closes so the harness
   * flushes its store, its open requests are cancelled (the TUI asks again) and its subagents end.
   * The mode is left to the caller.
   */
  async release(s: Session, retire = false) {
    await this.waitForHop(s);
    if (!this.stopping && s.retry) this.cancelRetrySession(s);
    const d = s.driver ?? (s.starting ? await s.starting.catch(() => undefined) : undefined);
    clearTimeout(s.idleTimer);
    this.desk.cancel((_r, chain) => chain.at(-1) === s.id);
    for (const c of this.core.sessions.values()) if (c !== s && c.summary.parentSessionId && c.childRunning && this.rootOf(c) === s) this.childEnded(c);
    if (!d) return;
    // Its exit isn't news: onExit checks that it's still the session's driver.
    if (s.driver === d) s.driver = undefined;
    try {
      await d.close();
    } catch {}
    if (retire) await d.retire?.();
  }

  /** Live again on the same session (Back to Tether, SPEC §8). */
  resumeLive(s: Session): Promise<Driver> {
    return this.ensureDriver(s, !!this.opts.credentials && !!s.state.terminal && !!s.capabilities.persistent);
  }

  /**
   * Why this session may not go live now (the runner's live-session limit is reached), or
   * undefined. Subagents don't count and are never refused.
   */
  private overLiveLimit(s: Session): string | undefined {
    const max = this.opts.maxLive ?? 0;
    if (max <= 0 || this.exemptFromLimit(s)) return undefined;
    let live = 0;
    for (const x of this.core.sessions.values()) if (x !== s && (x.driver || x.starting) && !this.exemptFromLimit(x)) live++;
    if (live < max) return undefined;
    return `This runner already has ${live} live sessions, its limit (TETHER_MAX_LIVE_SESSIONS=${max}). Stop one, or wait for one to go idle (${Math.round(this.idleMs / 60_000)} min after its turn ends), then send again.`;
  }

  private exemptFromLimit(s: Session): boolean {
    return !!s.summary.parentSessionId;
  }

  /** The session's driver, starting or resuming the harness when it isn't live. */
  private async ensureDriver(s: Session, observe = false, limited = true, hopId?: symbol): Promise<Driver> {
    if (this.hasHopLock(s, hopId)) await this.waitForHop(s, hopId);
    if (s.driver) {
      if (observe) return s.driver;
      if (this.revisionOf(s) === s.credentialRevision) return s.driver;
      // A running turn finishes on its original process and source. No new message can go to it
      // after a change; idle processes are closed before starting again, on the session's source
      // with its key as it is now. With its key unset that start stops, saying so.
      if (s.driver.busy() || s.driver.turnRunning?.() || s.state.terminal) throw new Error("Credentials changed. Wait for this process to finish and close its terminal before sending.");
      s.starting ??= this.release(s, true).then(() => this.startDriver(s)).finally(() => { s.starting = undefined; this.core.scheduleEvict(s); });
      return s.starting;
    }
    // Two processes must never drive one session (SPEC §8 handoff).
    const blocked = this.terminal?.blocked(s);
    if (blocked) throw new Error(blocked);
    const full = s.starting || observe || !limited ? undefined : this.overLiveLimit(s);
    if (full) throw new Error(full);
    s.starting ??= this.startDriver(s, observe).finally(() => {
      s.starting = undefined;
      this.core.scheduleEvict(s);
      // A queue let go while it started (a worktree's setup ended, Resume), or a scheduled message
      // that came due meanwhile, couldn't drain then (drain decides what may go).
      if (s.state.queue.length) this.queue.later(s.id);
    });
    return s.starting;
  }

  /**
   * What you set in Tether. The rest is the harness's own (its config, or the session's settings it
   * keeps itself), never overwritten by what Tether merely showed.
   */
  chosen(s: Session, observe = false): StartOpts {
    const credential = observe ? undefined : this.credentialFor(s.summary.harness, this.sourceOf(s), this.deploymentOf(s));
    const prefs = this.core.o.prefs.get(s.id);
    return { ...chosenOf(this.core.adapter(s.summary.harness), prefs), ...(this.pinsDeployment(s.summary.harness, credential?.source) ? { model: credential!.deployment } : {}), ...(prefs.sideOf ? { readOnly: true } : {}), ...(credential ? { credential } : {}) };
  }

  /**
   * What a session draws from: what's saved with it, else what its harness has on record, which is
   * then saved. A subagent draws from its main session. Keys set later never change the answer.
   */
  sourceOf(s: Session): BillingSource {
    const main = s.summary.parentSessionId;
    const id = main ?? s.id;
    const saved = this.core.o.prefs.get(id).source;
    if (saved) return saved;
    const nativeId = main ? parseSessionId(main)?.nativeId : s.summary.nativeId;
    const recorded = (nativeId ? this.core.adapter(s.summary.harness).billing?.recorded?.(nativeId, s.summary.projectPath) : undefined) ?? "subscription";
    this.core.o.prefs.set(id, { source: recorded });
    return recorded;
  }

  /**
   * The provider model saved with the session. Older sessions use a configured match or the first entry.
   * A removed pinned model stops the session at its next send.
   */
  deploymentOf(s: Session): string | undefined {
    const source = this.sourceOf(s);
    if (!this.opts.credentials || !hasSourceModels(source)) return undefined;
    const id = s.summary.parentSessionId ?? s.id;
    const prefs = this.core.o.prefs.get(id);
    if (prefs.deployment) return prefs.deployment;
    const deployment = this.pickSourceModel(s.summary.harness, source, prefs.model ?? s.state.model);
    if (deployment) this.core.o.prefs.set(id, { deployment, ...(this.pinsDeployment(s.summary.harness, source) ? { model: deployment } : {}) });
    return deployment;
  }

  /**
   * Whether a session's process is started on its deployment as its model, by a gateway that sends
   * every request there whatever model it names: Bedrock, and Claude on Azure (its Foundry gateway).
   */
  private pinsDeployment(harness: HarnessId, source?: BillingSource): boolean {
    return source === "bedrock" || (source === "azure" && (harness === "claude" || harness === "opencode"));
  }

  private sourceModels(harness: HarnessId, source: BillingSource): NonNullable<SourceOption["deployments"]> {
    if (source === "azure") {
      const settings = this.opts.credentials?.azure();
      if (!settings) return [];
      const block = azureBlocksAnthropic(settings);
      // While the block is on an Anthropic deployment isn't offered at all; Codex speaks only Responses.
      return settings.deployments.filter((d) => !(block && azureBlockReason({ endpoint: d.endpoint ?? settings.endpoint, deployment: d.name, model: d.model })) && !(harness === "codex" && d.api === "chat"))
        .map((d) => ({ name: d.name, ...(d.model ? { model: d.model } : {}), ...(d.api === "chat" ? { api: d.api } : {}) }));
    }
    if (source === "bedrock") return this.opts.credentials?.bedrock()?.models.filter((m) => m.harness === harness).map((m) => ({ name: m.id, ...(m.alias ? { model: m.alias } : {}) })) ?? [];
    return [];
  }

  private pickSourceModel(harness: HarnessId, source: BillingSource, model?: string): string | undefined {
    const list = this.sourceModels(harness, source);
    if (harness === "opencode" && source === "azure" && model?.startsWith("azure/")) {
      const deployment = resolveSourceModel(list, model.slice(6));
      if (!deployment) throw new Error(`${model} doesn't name a configured Azure deployment.`);
      return deployment;
    }
    const selected = source === "bedrock" ? resolveSourceModel(list, model) : list.find((d) => d.name === model)?.name;
    return selected ?? list[0]?.name;
  }

  forSource(harness: HarnessId, source: BillingSource, opts: StartOpts): StartOpts {
    if (!hasSourceModels(source) || !this.opts.credentials) return opts;
    const model = opts.sourceModel ?? this.pickSourceModel(harness, source, opts.model);
    return { ...opts, model };
  }

  private subscriptionScope(harness: HarnessId, source: BillingSource) {
    return `${harness}:${source}`;
  }

  private subscriptionRevision(harness: HarnessId, source: BillingSource) {
    return this.subscriptionRevisions.get(this.subscriptionScope(harness, source)) ?? source;
  }

  /** What a session's process must have been started with to be current. */
  private revisionOf(s: Session): string | undefined {
    const source = this.sourceOf(s);
    if (isAccountSource(source)) {
      const accounts = this.opts.claudeAccounts;
      return accounts?.read(source) && !accounts.signingIn.has(source) ? this.subscriptionRevision(s.summary.harness, source) : undefined;
    }
    return (source === "subscription" ? this.subscriptionRevisions.get(this.subscriptionScope(s.summary.harness, source)) : undefined)
      ?? this.opts.credentials?.snapshot(source, this.deploymentOf(s))?.revision;
  }

  private labelOf(harness: HarnessId, source: BillingSource): string {
    const adapter = this.core.o.adapters.find((a) => a.id === harness);
    return adapter?.billing?.label(source).label ?? (isAccountSource(source) ? `Claude plan · ${source.slice(8, 16)}` : source);
  }

  /** The source as it is now: a missing key stops here, naming the source. Nothing stands in for it. */
  credentialFor(harness: HarnessId, source: BillingSource, deployment?: string): CredentialSnapshot | undefined {
    const store = this.opts.credentials;
    if (isAccountSource(source)) {
      const accounts = this.opts.claudeAccounts;
      const identity = harness === "claude" ? accounts?.read(source) : undefined;
      if (!store || !accounts || !identity || accounts.signingIn.has(source)) {
        throw new Error("The chosen Claude subscription account is unavailable. Check Accounts or change Source. Nothing was sent.");
      }
      const { accountId, email, organization } = identity;
      const configDir = accounts.configDir(source);
      return { source, revision: this.subscriptionRevision(harness, source), file: store.file, claudeAccount: {
        configDir, accountId, email, organization, identityFile: accounts.identityFile(source),
      } };
    }
    if (!store) return undefined;
    if (source === "bedrock" && !this.sourceModels(harness, source).some((m) => m.name === deployment)) {
      throw new Error("This session needs a configured model for its harness in Settings, Bedrock.");
    }
    const credential = store.snapshot(source, hasSourceModels(source) ? deployment ?? "" : undefined);
    if (credential?.source === "azure" && credential.api === "chat" && harness === "codex") {
      throw new Error(`Azure deployment ${deployment} uses Chat Completions, which Codex can't use. Pick a Responses deployment, or change it in Settings, Azure. Nothing was sent.`);
    }
    if (credential) return credential;
    const change = this.core.adapter(harness).capabilities.sourceSwitch ? "change the session's Source" : "use Move to continue on another source";
    if (source === "azure" && deployment && !store.azure().deployments.some((d) => d.name === deployment)) {
      throw new Error(`This session's Azure deployment ${deployment} was removed. Add it again in Settings, Azure, or ${change}. Nothing was sent.`);
    }
    const problem = source === "azure" ? store.azureProblem(deployment) : undefined;
    if (problem) throw new Error(`${problem} Nothing was sent.`);
    throw new Error(`This session uses ${this.labelOf(harness, source)}, which isn't set. Set it in ${source === "azure" ? "Settings, Azure" : source === "bedrock" ? "Settings, Bedrock" : "Credentials"}, or ${change}. Nothing was sent.`);
  }

  /** The sources that exist for a harness now: its login, if it reports one, and keys that are set. */
  async sources(harness: HarnessId): Promise<SourceChoices> {
    const billing = this.core.adapter(harness).billing;
    if (!billing || !this.opts.credentials) return { options: [] };
    const status = this.opts.credentials.status();
    const login = await billing.loggedIn().catch(() => false);
    const ready = (source: CredentialSource) => {
      if (source === "bedrock") return !!this.opts.credentials?.snapshot(source) && this.sourceModels(harness, source).length > 0;
      if (source === "azure") return this.sourceModels(harness, source).some((d) => !!this.opts.credentials?.snapshot("azure", d.name));
      return status[source].set;
    };
    const listedExtras = harness === "claude" ? (this.opts.claudeAccounts?.list() ?? [])
      .filter(({ source }) => !this.opts.claudeAccounts?.signingIn.has(source)) : [];
    const extras = listedExtras.map(({ source }) => source);
    const primary = harness === "claude" && login && listedExtras.length
      ? await billing.primaryIdentity?.().catch(() => undefined)
      : undefined;
    const extraIdentities = new Map(listedExtras.map(({ source, identity }) => [source, identity]));
    const options: SourceOption[] = [...(login ? ["subscription" as const] : []), ...extras, ...billing.keys.filter(ready)].map((source) => {
      const sameAccountAs = primary && isAccountSource(source) && extraIdentities.get(source)?.accountId === primary.accountId
        ? ("subscription" as const)
        : undefined;
      const probe = harness === "claude" && isAccountSource(source) ? this.cachedProbe(source) : undefined;
      return {
        source,
        billing: billing.label(source),
        ...(hasSourceModels(source) ? { deployments: this.sourceModels(harness, source) } : {}),
        ...(sameAccountAs ? { sameAccountAs } : {}),
        ...(probe ? { probe } : {}),
      };
    });
    const last = this.core.o.prefs.lastSubscription(harness);
    const fallback = options.find((o) => o.source === last)?.source ?? options[0]?.source;
    return { options, ...(fallback ? { default: fallback } : {}) };
  }

  /**
   * Without an explicit source, use the last selected Claude login or the primary subscription.
   */
  async sourceForNew(harness: HarnessId, asked: unknown): Promise<BillingSource> {
    if (asked === undefined) {
      const last = this.core.o.prefs.lastSubscription(harness);
      return harness === "claude" && isAccountSource(last) && this.opts.claudeAccounts?.read(last) && !this.opts.claudeAccounts.signingIn.has(last) ? last : "subscription";
    }
    if (isAccountSource(asked)) {
      this.credentialFor(harness, asked);
      return asked;
    }
    const a = this.core.adapter(harness);
    if (!isBillingSource(asked) || (asked !== "subscription" && (!isCredentialSource(asked) || !a.billing?.keys.includes(asked)))) throw new Error(`${HARNESS_LABELS[harness]} can't use that source.`);
    return asked;
  }

  /** A new native id on a source: a key's thread is made on its own private process. */
  async newNativeId(harness: HarnessId, folder: string, opts: StartOpts, source: BillingSource): Promise<string> {
    opts = this.forSource(harness, source, opts);
    const credential = this.credentialFor(harness, source, opts.model);
    return this.core.adapter(harness).newId(folder, { ...opts, ...(credential ? { credential } : {}) });
  }

  /** A new session, its source saved with it before anything can start it. */
  async createSession(harness: HarnessId, folder: string, opts: StartOpts, source: BillingSource): Promise<Session> {
    opts = this.forSource(harness, source, opts);
    const s = this.core.create(harness, await this.newNativeId(harness, folder, opts, source), folder, opts);
    const accountBilling = isAccountSource(source) ? this.core.adapter(harness).billing?.label(source) : undefined;
    if (accountBilling) {
      s.setState({ nextBilling: accountBilling, plan: this.core.planFor(harness, source) });
    }
    this.core.o.prefs.set(s.id, { source, ...(accountBilling ? { nextBilling: accountBilling } : {}), ...(hasSourceModels(source) && opts.model ? { deployment: opts.model } : {}) });
    if (accountBilling) this.core.o.prefs.flush();
    if (isSubscriptionSource(source) && harness === "claude") this.core.o.prefs.setLastSubscription(harness, source);
    if (!isSubscriptionSource(source)) s.setState({ retryThrottled: false });
    return s;
  }

  /** Makes the thread a source change goes to, on the move module's export and import. */
  /** the fork module's whole-session fork (runner.ts), for /fork */
  forker?: (id: string) => Promise<string>;
  /** the installed version of a harness, for /status (runner.ts) */
  harnessVersion?: (harness: HarnessId) => Promise<string | undefined>;

  /**
   * Run or Cancel on a command Tether asked about first (SPEC §9 Commands, decision 4): the notice
   * says which, once; Run sends the command as typed, past the question, as a send would.
   */
  async answerCommand(id: string, msgId: string, run: boolean, clientId?: string) {
    const s = await this.core.open(id);
    await this.core.load(s);
    const m = s.transcript?.get(msgId) ?? s.overlay.find((n) => n.msg.id === msgId)?.msg;
    const a = m?.action;
    if (!m || a?.kind !== "confirm") throw new Error("That question isn't in this session.");
    if (a.answer) throw new Error(a.answer === "run" ? "It already ran." : "It was cancelled.");
    // A question stands a while, and only until the session moves on: Run on an old one is refused
    // (it's cancelled), so what it asked about is asked again.
    const msgs = s.transcript?.messages ?? [];
    const at = msgs.findIndex((x) => x.id === msgId);
    const later = at >= 0 && msgs.slice(at + 1).some((x) => x.role === "user" && !x.tetherCommand && !x.shell);
    const stale = run && (later || Date.now() - m.ts > CONFIRM_TTL_MS);
    const answered: Msg = { ...m, action: { ...a, answer: run && !stale ? "run" : "cancel" } };
    if (s.transcript?.get(msgId)) s.apply({ type: "msg", msg: answered });
    const i = s.overlay.findIndex((n) => n.msg.id === msgId);
    if (i >= 0) s.overlay[i] = { ...s.overlay[i]!, msg: answered };
    this.core.notices.update(s.id, answered);
    this.core.notices.flush();
    if (stale) throw new Error(`That question is out of date. Type ${a.text.trim().split(/\s/)[0]} again to run it.`);
    if (!run) return;
    // Busy: it waits its turn in the queue, and goes as confirmed then (queue item `confirmed`).
    if (s.state.status !== "idle" || s.sending) return void (await this.queue.add(id, a.text, [], { confirmed: true, ...(clientId ? { clientId } : {}) }));
    await this.send(id, a.text, [], { confirmed: true, ...(clientId ? { clientId } : {}) });
  }

  carrier?: (id: string, source: BillingSource, model?: string, settings?: StartOpts, extra?: { provisional?: boolean }) => Promise<string>;
  fallbackMover?: (id: string, harness: HarnessId, source: BillingSource, settings: StartOpts, extra?: { archiveOnly?: boolean }) => Promise<{ sessionId: string; history?: string; after?: string; native?: boolean }>;
  fallbackArchive?: (from: string, to: string, after?: string) => Promise<string>;
  private fallingBack = new WeakMap<Session, symbol>();
  /** Per-session and per-native-id lock held from before old-driver teardown through commit or abort cleanup (R6.3'). */
  private hopLocks = new Map<string, { promise: Promise<void>; release: () => void; hopId: symbol }>();

  private hopKeys(s: Session): string[] {
    const nativeKey = `${s.summary.harness}:${s.summary.nativeId}`;
    return s.id === nativeKey ? [s.id] : [s.id, nativeKey];
  }

  private hasHopLock(s: Session, hopId?: symbol): boolean {
    return this.hopKeys(s).some((k) => {
      const lock = this.hopLocks.get(k);
      return !!lock && lock.hopId !== hopId;
    });
  }

  private ownsHopLock(s: Session, hopId: symbol): boolean {
    return this.hopKeys(s).some((k) => this.hopLocks.get(k)?.hopId === hopId);
  }

  private beginHandoffGate(...sessions: Session[]) {
    for (const s of new Set(sessions)) {
      if (s.handoffGate) continue;
      s.handoffGate = true;
      let release!: () => void;
      const promise = new Promise<void>((r) => (release = r));
      this.handoffWaits.set(s.id, { promise, release });
    }
  }

  private endHandoffGate(...sessions: Session[]) {
    for (const s of new Set(sessions)) {
      if (!s.handoffGate) continue;
      s.handoffGate = false;
      const entry = this.handoffWaits.get(s.id);
      if (entry) {
        this.handoffWaits.delete(s.id);
        entry.release();
      }
    }
  }

  private startProbe(source: AccountSource): Promise<void> {
    const gen = this.loginGenOf("claude", source);
    const existing = this.probeInFlight.get(source);
    if (existing && existing.gen === gen) return existing.promise;
    let entry!: { gen: number; promise: Promise<void> };
    const promise = this.probeAccount(source)
      .then((res): "signedIn" | "signedOut" | "unknown" =>
        res.state === "signedIn" ? "signedIn" : res.state === "signedOut" ? "signedOut" : "unknown",
      )
      .catch((): "unknown" => "unknown")
      .then((next) => {
        // Drop completions from an older login/account generation (O5').
        if (this.loginGenOf("claude", source) !== gen) return;
        const prev = this.probeCache.get(source)?.state ?? "unknown";
        this.probeCache.set(source, { state: next, at: this.core.now(), gen });
        if (next !== prev) this.onProbeChanged?.(source);
      })
      .finally(() => {
        if (this.probeInFlight.get(source) === entry) this.probeInFlight.delete(source);
      });
    entry = { gen, promise };
    this.probeInFlight.set(source, entry);
    return promise;
  }

  /** Reads cached extra-account probe state (60s TTL, G10'/O5'); triggers background refresh when stale. */
  private cachedProbe(source: AccountSource): "signedIn" | "signedOut" | "unknown" {
    const gen = this.loginGenOf("claude", source);
    const cached = this.probeCache.get(source);
    const fresh = !!cached && cached.gen === gen && this.core.now() - cached.at < this.probeCacheMs;
    if (!fresh) void this.startProbe(source);
    return cached && cached.gen === gen ? cached.state : "unknown";
  }

  /** Awaits a fresh or in-flight probe for an extra Claude account without duplicate subprocess spawns. */
  private async ensureProbe(source: AccountSource): Promise<"signedIn" | "signedOut" | "unknown"> {
    const gen = this.loginGenOf("claude", source);
    const cached = this.probeCache.get(source);
    if (cached && cached.gen === gen && this.core.now() - cached.at < this.probeCacheMs) return cached.state;
    await this.startProbe(source);
    const settled = this.probeCache.get(source);
    return settled && settled.gen === this.loginGenOf("claude", source) ? settled.state : "unknown";
  }

  /** Restores hop-owned fields from a deferred no-resend carry snapshot when nothing newer overwrote them (O2'). */
  private restoreCarrySnapshot(s: Session, snap: NonNullable<Session["fallbackCarrySnapshot"]>) {
    const p = this.core.o.prefs.get(s.id);
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const prefPatch: Record<string, unknown> = {};
    const statePatch: Record<string, unknown> = {};
    if (same(p.nextSource, snap.written.nextSource)) prefPatch.nextSource = snap.before.nextSource;
    if (same(p.nextFallbackSettings, snap.written.nextFallbackSettings)) prefPatch.nextFallbackSettings = snap.before.nextFallbackSettings;
    if (same(p.nextModel, snap.written.nextModel)) {
      prefPatch.nextModel = snap.before.nextModel;
      statePatch.nextModel = snap.before.nextModel;
    }
    if (same(p.nextBilling, snap.written.nextBilling)) {
      prefPatch.nextBilling = snap.before.nextBilling;
      statePatch.nextBilling = snap.before.nextBilling;
    }
    if (same(p.nextDeployment, snap.written.nextDeployment)) {
      prefPatch.nextDeployment = snap.before.nextDeployment;
      statePatch.nextDeployment = snap.before.nextDeployment;
    }
    if (same(p.lastKey, snap.written.lastKey)) {
      prefPatch.lastKey = snap.before.lastKey;
      statePatch.lastKey = snap.before.lastKey;
    }
    if (same(p.sourceSwitchFailed, snap.written.sourceSwitchFailed)) {
      prefPatch.sourceSwitchFailed = snap.before.sourceSwitchFailed;
      statePatch.sourceSwitchFailed = snap.before.sourceSwitchFailed;
    }
    if (s.state.fallbackChain && same(s.state.fallbackChain.steps, snap.chain.steps) && s.state.fallbackChain.active === snap.written.active) {
      const nextChain = snap.before.active === undefined
        ? (({ active: _, ...rest }) => rest)(s.state.fallbackChain)
        : { ...s.state.fallbackChain, active: snap.before.active };
      prefPatch.fallbackChain = nextChain;
      statePatch.fallbackChain = nextChain;
    }
    if (Object.keys(prefPatch).length) {
      this.core.o.prefs.set(s.id, prefPatch as any);
      this.core.o.prefs.flush();
    }
    if (Object.keys(statePatch).length) s.setState(statePatch as any);
  }

  private async waitForHop(s: Session, hopId?: symbol): Promise<void> {
    const keys = this.hopKeys(s);
    while (true) {
      const lock = keys.map((k) => this.hopLocks.get(k)).find((l) => l && l.hopId !== hopId);
      if (!lock) return;
      await lock.promise;
    }
  }

  private async acquireHopLock(keys: string[], hopId: symbol): Promise<() => void> {
    const unique = [...new Set(keys)];
    while (true) {
      const existing = unique.map((k) => this.hopLocks.get(k)).find((l) => l && l.hopId !== hopId);
      if (!existing) break;
      await existing.promise;
    }
    let release!: () => void;
    const promise = new Promise<void>((r) => (release = r));
    const owned: string[] = [];
    for (const k of unique) {
      if (this.hopLocks.get(k)?.hopId === hopId) continue;
      this.hopLocks.set(k, { promise, release, hopId });
      owned.push(k);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const k of owned) {
        if (this.hopLocks.get(k)?.hopId === hopId) this.hopLocks.delete(k);
      }
      release();
    };
  }

  /** A queued source remains pending after its first start fails, across views and runner restarts. */
  private markSourceSwitchFailed(s: Session) {
    if (!s.state.nextBilling || s.state.sourceSwitchFailed) return;
    this.core.o.prefs.set(s.id, { sourceSwitchFailed: true });
    this.core.o.prefs.flush();
    s.setState({ sourceSwitchFailed: true });
  }

  /** `queued`: the fallback's own switch, during which the queue is gated and goes on to the new source (Q1). */
  private switchBlocker(s: Session, queued = false) {
    const blocker = sourceSwitchBlocker(s.state);
    return queued && blocker === "queue" ? undefined : blocker;
  }

  private assertSourceSwitchIdle(s: Session, queued = false) {
    if (s.state.mode === "terminal" || s.state.terminal || this.terminal?.blocked(s)) throw new Error(sourceSwitchBlockMessage("terminal"));
    const blocker = this.switchBlocker(s, queued);
    if (blocker) throw new Error(sourceSwitchBlockMessage(blocker));
    if (s.sending || s.starting || s.carrying) throw new Error(sourceSwitchBlockMessage("turn"));
  }

  /** From the next process start, which confirms it (only with capabilities.sourceSwitch). */
  async setSource(id: string, asked: unknown, sourceModel?: string, fallback?: { chain: FallbackChain; index: number; settings: StartOpts }) {
    const s = await this.core.open(id);
    if (!fallback && this.fallingBack.has(s)) throw new Error("The fallback chain is switching this session.");
    if (s.retry) this.cancelRetrySession(s);
    const harness = s.summary.harness;
    if (s.summary.parentSessionId) throw new Error("A subagent uses its main session's source.");
    if (s.summary.sideOf) throw new Error(SIDE_KEEPS.source);
    if (!s.capabilities.sourceSwitch) throw new Error("Use Move to change this session's source.");
    if (!isBillingSource(asked)) throw new Error("That isn't a source.");
    this.assertSourceSwitchIdle(s, !!fallback);
    const choice = (await this.sources(harness)).options.find((o) => o.source === asked);
    this.assertSourceSwitchIdle(s, !!fallback);
    if (!choice) throw new Error(`${this.labelOf(harness, asked)} isn't available.`);
    if (sourceModel && !choice.deployments?.some(({ name }) => name === sourceModel)) {
      throw new Error(asked === "azure" ? `Azure deployment ${sourceModel} isn't available.` : "That model is unavailable on the requested source.");
    }
    if (!fallback && this.fallingBack.has(s)) throw new Error("The fallback chain is switching this session.");
    const own = this.sourceOf(s);
    const carries = !!s.capabilities.sourceCarry && asked !== own;
    if (fallback) {
      if (s.retrySuppressed || s.state.fallbackChain !== fallback.chain || this.stopping) throw new SendCancelled();
      if (!fallback.settings.permissionMode || !this.fallbackModeAllowed(s, fallback.settings.permissionMode)) {
        throw new FallbackStepProblemError("The fallback step exceeds this session's current permissions.");
      }
    }
    const busy = this.switchBlocker(s, !!fallback);
    if (busy || s.sending || s.starting || s.carrying) throw new Error(sourceSwitchBlockMessage(busy ?? "turn"));
    // Manual billing-chip switch clears active fallback step so the next message won't return over the pick (G10).
    if (!fallback) s.fallbackCarrySnapshot = undefined;
    const clearedActive = !fallback && s.state.fallbackChain?.active !== undefined
      ? (({ active: _, ...rest }) => rest)(s.state.fallbackChain)
      : undefined;
    const fallbackChain = fallback ? { ...fallback.chain, active: fallback.index } : clearedActive;
    const progress = fallbackChain ? { fallbackChain } : {};
    const lastKey = isCredentialSource(asked) ? asked : isCredentialSource(own) ? own : undefined;
    if (lastKey) {
      this.core.o.prefs.set(id, { lastKey });
      s.setState({ lastKey });
    }
    if (asked === own && !fallback) {
      // Thought better of it: the thread never left.
      if (s.capabilities.sourceCarry) {
        const pendingDeployment = this.core.o.prefs.get(id).nextSource ? { nextDeployment: undefined } : {};
        this.core.o.prefs.set(id, { ...progress, nextSource: undefined, nextFallbackSettings: undefined, nextModel: undefined, nextBilling: undefined, sourceSwitchFailed: undefined, ...pendingDeployment });
        this.core.o.prefs.flush();
        s.setState({ ...progress, nextBilling: undefined, nextModel: undefined, sourceSwitchFailed: undefined, ...pendingDeployment });
      } else if (clearedActive) {
        this.core.o.prefs.set(id, { fallbackChain: clearedActive });
        this.core.o.prefs.flush();
        s.setState({ fallbackChain: clearedActive });
      }
      return;
    }
    // A deployment held for the next send belongs to the source being left.
    if (this.core.o.prefs.get(id).nextDeployment) {
      this.core.o.prefs.set(id, { nextDeployment: undefined });
      s.setState({ nextDeployment: undefined });
    }
    const next = this.core.adapter(harness).billing!.label(asked);
    if (carries) {
      // A model picked for another pending source doesn't go with this one.
      const nextModel = fallback ? (hasSourceModels(asked) ? undefined : fallback.settings.model)
        : this.core.o.prefs.get(id).nextSource === asked ? this.core.o.prefs.get(id).nextModel : undefined;
      const nextFallbackSettings = fallback && { effort: fallback.settings.effort, permissionMode: fallback.settings.permissionMode };
      this.core.o.prefs.set(id, { ...progress, nextSource: asked, nextFallbackSettings, nextModel, nextBilling: next, nextDeployment: sourceModel, sourceSwitchFailed: undefined });
      this.core.o.prefs.flush();
      s.setState({ ...progress, nextBilling: next, nextModel, nextDeployment: sourceModel, sourceSwitchFailed: undefined });
      return this.core.touch(s);
    }
    const confirmed = s.state.billing?.label === next.label && s.state.billing?.source === next.source;
    // Where its API cost starts is decided now, while what it was on until now is still what's confirmed.
    let cost: SessionCost | undefined;
    if (isCredentialSource(asked)) {
      try { cost = this.startCost(s); }
      catch { cost = { estimated: true, complete: false, reasons: ["unsaved"] }; this.core.log("Couldn't save this session's API cost coverage. Its total is unknown."); }
    }
    // A fallback step names its model; a source with its own model list takes the step's model from that list.
    const model = fallback ? (hasSourceModels(asked) ? sourceModel ?? fallback.settings.model : fallback.settings.model)
      : hasSourceModels(asked)
        ? sourceModel ?? this.pickSourceModel(harness, asked, this.core.o.prefs.get(id).model ?? s.state.model)
        : hasSourceModels(own) ? this.core.adapter(harness).unset?.model ?? "default" : undefined;
    const sourceSettings = model ? { model, deployment: hasSourceModels(asked) ? model : undefined } : {};
    const settings = fallback?.settings;
    this.core.o.prefs.set(id, { ...progress, ...settings, source: asked, nextBilling: confirmed ? undefined : next, sourceSwitchFailed: undefined, ...sourceSettings });
    this.core.o.prefs.flush();
    if (!fallback && harness === "claude" && isSubscriptionSource(asked)) this.core.o.prefs.setLastSubscription(harness, asked);
    s.setState({ ...progress, ...settings, ...(isAccountSource(asked) || isAccountSource(own) ? { plan: this.core.planFor(harness, asked) } : {}), nextBilling: confirmed ? undefined : next, sourceSwitchFailed: undefined, retryThrottled: isSubscriptionSource(asked) ? undefined : this.core.o.prefs.get(id).retryThrottled === true, ...(model ? { model, modelResolved: undefined } : {}), ...(cost ? { cost } : {}) });
    if (settings && s.driver && asked === own) s.credentialRevision = undefined;
    this.core.touch(s);
  }

  /**
   * Whether Tether knows what a session spent on an API so far: what the ledger holds, or nothing,
   * because until now its confirmed source was the plan and it never had an entry that's gone since.
   */
  private spendKnown(s: Session, before: Billing | undefined = s.state.billing): boolean {
    if (this.opts.costs?.has(s.id)) return true;
    return !this.core.o.prefs.get(s.id).metered && before?.kind === "plan";
  }

  /**
   * A session's API cost from its first time on a key (SPEC "API session dollars"): whole when its
   * earlier API spend is known (spendKnown, or a new session's nothing), else partial, `earlier-usage`.
   * `before` is the source confirmed until now. Once it has an entry, that stands.
   */
  startCost(s: Session, before: Billing | undefined = s.state.billing): SessionCost | undefined {
    const costs = this.opts.costs;
    if (!costs || s.summary.parentSessionId) return undefined;
    if (costs.has(s.id)) return costs.get(s.id);
    return this.beginCost(s.id, s.fresh || this.spendKnown(s, before));
  }

  /**
   * What a side query spent on the session's key (git actions' generated text, Adapter.ask): added to
   * one running report of its own in the session's API ledger (SPEC "API session dollars"). A query
   * whose spend wasn't reported leaves that report, and so the total, partial.
   */
  async sideCost(id: string, spent: SessionCost) {
    const costs = this.opts.costs;
    if (!costs) return;
    // Looked up now, not when the query started: the session may have been unloaded or reloaded since.
    const s = this.core.sessions.get(id) ?? (await this.core.open(id).catch(() => undefined));
    if (!s) {
      try {
        costs.report(id, "side-queries", addSideCost(costs.reportOf(id, "side-queries"), spent));
      } catch {}
      return;
    }
    if (s.summary.parentSessionId) return;
    try {
      this.startCost(s);
      const cost = costs.report(s.id, "side-queries", addSideCost(costs.reportOf(s.id, "side-queries"), spent));
      s.setState({ cost });
    } catch {
      this.core.log("Couldn't persist a side query's API cost. The session's total is unknown.");
    }
    this.core.touch(s);
  }

  /** A new entry, and a note in the session's prefs that it had one. */
  beginCost(id: string, known: boolean): SessionCost | undefined {
    const cost = this.opts.costs?.begin(id, known);
    if (cost) this.core.o.prefs.set(id, { metered: true });
    return cost;
  }

  private async fallbackSession(id: string) {
    const s = await this.core.open(id);
    if (s.summary.parentSessionId || s.summary.sideOf) throw new Error("Set the fallback chain on the main session.");
    return s;
  }

  async fallbackCatalog(s: Session, harness: HarnessId): Promise<FallbackHarness> {
    const target = this.core.o.adapters.find((a) => a.id === harness);
    // A harness Tether only shows (capabilities.transcriptOnly) can't take a session over either.
    if (!target || target.capabilities.transcriptOnly || !await target.available().catch(() => false)) return { harness, sources: [], unavailable: true };
    const [choices, models] = await Promise.all([
      this.sources(harness),
      target.listModels(harness === s.summary.harness ? s.driver : undefined).catch(() => undefined),
    ]);
    const own = this.core.adapter(s.summary.harness);
    const mode = this.core.o.prefs.get(s.id).permissionMode ?? s.state.permissionMode;
    const ceiling = levelOf(own, mode) ?? LEVELS.readOnly;
    const permitted = (models?.permissionModes ?? []).flatMap(({ id }) => {
      const level = levelOf(target, id);
      return level !== undefined && level <= ceiling ? [{ mode: id, level }] : [];
    });
    const defaultMode = permitted.find((entry) => harness === own.id && entry.mode === mode)?.mode ??
      (permitted.length ? mapMode(ceiling, permitted) : undefined);
    const sources = target.billing ? choices.options : [{ source: "subscription" as const, billing: { kind: "plan" as const, label: `${HARNESS_LABELS[harness]} login` } }];
    return { harness, sources, defaultMode, models: models && {
      ...models, permissionModes: models.permissionModes.filter(({ id }) => permitted.some((entry) => entry.mode === id)),
    } };
  }

  async fallbackSetup(id: string): Promise<FallbackSetup> {
    const s = await this.fallbackSession(id);
    const { fallbackPresets, lastFallbackOrder } = this.core.o.prefs.fallbackOrders();
    return {
      chain: s.state.fallbackChain ?? { enabled: false, steps: lastFallbackOrder },
      saved: !!s.state.fallbackChain,
      presets: fallbackPresets,
      harnesses: await Promise.all(this.core.o.adapters.map(({ id }) => this.fallbackCatalog(s, id))),
    };
  }

  async setFallbackChain(id: string, enabled: boolean, steps: FallbackStep[], continueOnReset = false): Promise<FallbackChain> {
    const s = await this.fallbackSession(id);
    const order = this.cleanFallbackSteps(steps);
    if (typeof enabled !== "boolean" || (enabled && !order.length)) throw new Error("Add a step before enabling the fallback chain.");
    const old = s.state.fallbackChain;
    const active = enabled && old?.enabled && JSON.stringify(old.steps) === JSON.stringify(order) ? old.active : undefined;
    const chain = redactValue({ enabled, steps: order, ...(continueOnReset === true ? { continueOnReset: true } : {}), ...(active === undefined ? {} : { active }) });
    if (this.core.o.prefs.get(id).nextFallbackSettings && (!enabled || active === undefined)) {
      s.fallbackCarrySnapshot = undefined;
      const cleared = { nextBilling: undefined, nextModel: undefined, nextDeployment: undefined, sourceSwitchFailed: undefined };
      this.core.o.prefs.set(id, { ...cleared, nextSource: undefined, nextFallbackSettings: undefined });
      s.setState(cleared);
    }
    if (!enabled || !continueOnReset || active === undefined) this.cancelFallbackTimer(id);
    if (!enabled || JSON.stringify(old?.steps) !== JSON.stringify(order)) this.core.o.prefs.set(id, { fallbackProgress: undefined });
    this.core.o.prefs.setFallbackOrder(id, chain);
    s.setState({ fallbackChain: chain });
    // Discard any in-flight provisional hop now that the chain changed (R1''', R6b'').
    if (s.provisionalHop) s.provisionalHop.abort("cancelled");
    return chain;
  }

  editFallbackPreset(edit: FallbackPresetEdit) {
    const { fallbackPresets } = this.core.o.prefs.fallbackOrders();
    if (edit.action !== "save" && edit.action !== "rename" && edit.action !== "delete") throw new Error("Unknown preset action.");
    if (edit.action !== "save" && !fallbackPresets.some(({ id }) => id === edit.id)) throw new Error("Preset unavailable.");
    const name = edit.action === "delete" ? "" : redact(typeof edit.name === "string" ? edit.name.trim().slice(0, 80) : "");
    if (edit.action !== "delete" && !name) throw new Error("Enter a preset name.");
    const next = edit.action === "save"
      ? [...fallbackPresets, { id: randomUUID(), name, steps: redactValue(this.cleanFallbackSteps(edit.steps)) }]
      : edit.action === "delete"
        ? fallbackPresets.filter(({ id }) => id !== edit.id)
        : fallbackPresets.map((preset) => preset.id === edit.id ? { ...preset, name } : preset);
    this.core.o.prefs.setFallbackPresets(next);
    return next;
  }

  private cleanFallbackSteps(steps: FallbackStep[]): FallbackStep[] {
    const text = (value: unknown): value is string => typeof value === "string" && !!value.trim() && value.length <= 200;
    if (!Array.isArray(steps) || steps.length > 50) throw new Error("Choose up to 50 fallback steps.");
    return steps.map((step) => {
      if (!step || !Object.hasOwn(HARNESS_LABELS, step.harness) || !isBillingSource(step.source) || !text(step.model) ||
        (step.effort !== undefined && !text(step.effort)) || (step.permissionMode !== undefined && !text(step.permissionMode))) {
        throw new Error("Each fallback step needs a harness, source and model.");
      }
      const { harness, source, model, effort, permissionMode } = step;
      return { harness, source, model, ...(effort ? { effort } : {}), ...(permissionMode ? { permissionMode } : {}) };
    });
  }

  async setRetryThrottled(id: string, on: boolean) {
    const s = await this.core.open(id);
    if (s.summary.parentSessionId || s.summary.sideOf || isSubscriptionSource(this.sourceOf(s))) {
      throw new Error("Extended throttle retries require a main session using an API key.");
    }
    this.core.o.prefs.set(id, { retryThrottled: on || undefined });
    this.core.o.prefs.flush();
    s.setState({ retryThrottled: on });
    if (!on && s.retry?.extended && s.retry.phase === "waiting") this.cancelRetrySession(s);
  }

  /** What a session's successor on another id keeps (a fork's link back too, SPEC §16; its worktree record, SPEC §4). */
  keptPrefs(s: Session) {
    const { retryThrottled, lastKey, fallbackChain, fallbackProgress, forkedFrom, sideOf, worktree } = this.core.o.prefs.get(s.id);
    // A side chat's successor is one too, read-only (SPEC §16a): failing closed.
    // The worktree goes on with the conversation: cleanup counts the successor as its user (the old id, moved on, no more).
    // Not a Keep: that was the person's answer on archiving the old id.
    const withoutKeep = ({ keep: _keep, ...rec }: NonNullable<typeof worktree>) => rec;
    return { ...(retryThrottled === true ? { retryThrottled } : {}), ...(lastKey ? { lastKey } : {}), ...(fallbackChain ? { fallbackChain } : {}), ...(fallbackProgress ? { fallbackProgress } : {}), ...(forkedFrom ? { forkedFrom } : {}), ...(sideOf ? { sideOf } : {}), ...(worktree ? { worktree: withoutKeep(worktree) } : {}) };
  }

  private fallbackModeAllowed(s: Session, mode: string, harness = s.summary.harness): boolean {
    const adapter = this.core.adapter(s.summary.harness);
    const target = levelOf(this.core.adapter(harness), mode);
    const current = this.core.o.prefs.get(s.id).permissionMode ?? s.state.permissionMode;
    return target !== undefined && target <= (levelOf(adapter, current) ?? LEVELS.readOnly);
  }

  /**
   * Starts a provisional driver for a fallback hop (R6): all events go to a BufferedSink and nothing
   * is written to state, prefs or s.driver until enqueued (with resend) or startup ready (no resend).
   * On pre-turn failure or cancellation, discards silently (G3) with R2's cancellation vs step-problem split.
   */
  private async provisionalStart(params: {
    origin: Session;
    target: Session;
    hopId: symbol;
    chain: FallbackChain;
    index: number;
    step: FallbackStep;
    settings: StartOpts;
    sourceModel?: string;
    resume: boolean;
    /**
     * `unless`: asked once the process is up, before the send (true: the hop commits sending nothing),
     * and again where the harness takes it (true then: nothing went, the start is undone, and it
     * throws PersonFirstError for the caller to start again with nothing to send)
     */
    send?: { text: string; attachments: Attachment[]; tether?: boolean; releaseQueue?: boolean; unless?: () => boolean };
    onCommitBeforeReplay: (driver: Driver, opts: StartOpts) => void;
    onCommitAfterReplay?: (driver: Driver) => Promise<void> | void;
    onAbort?: () => Promise<void> | void;
  }): Promise<void> {
    const { origin, target, hopId, chain, index, step, settings, sourceModel, resume, onCommitBeforeReplay, onCommitAfterReplay, onAbort } = params;
    const harness = target.summary.harness;
    const a = this.core.adapter(harness);
    const deployment = hasSourceModels(step.source) ? sourceModel ?? settings.model : undefined;
    let credential: CredentialSnapshot | undefined;
    try {
      credential = this.credentialFor(harness, step.source, deployment);
    } catch (e: any) {
      throw new FallbackStepProblemError(redact(e?.message ?? String(e)));
    }
    const model = hasSourceModels(step.source) ? sourceModel ?? settings.model : settings.model;
    const startGen = this.loginGenOf(harness, step.source);
    let opts: StartOpts = {
      ...(model ? { model } : {}),
      ...(settings.effort ? { effort: settings.effort } : {}),
      ...(settings.permissionMode ? { permissionMode: settings.permissionMode } : {}),
      ...(this.core.o.prefs.get(target.id).sideOf ? { readOnly: true } : {}),
      ...(credential ? { credential } : {}),
      provisional: true,
    };
    if (a.unset && (!opts.model || !opts.effort)) {
      const known = await a.defaults(target.summary.projectPath, target.summary.nativeId).catch(() => ({}) as StartOpts);
      opts = {
        model: opts.model ?? known.model ?? a.unset.model,
        effort: opts.effort ?? known.effort ?? a.unset.effort,
        ...opts,
      };
    }

    const sink = new BufferedSink((id) => target.transcript?.get(id));
    let driver: Driver | undefined;
    let aborted: "cancelled" | "permission" | undefined;
    let committed = false;
    let enqueued = false;
    let gateReason: "cancelled" | "permission" | "stale" | "person" | undefined;

    const checkGate = (): "cancelled" | "permission" | undefined => {
      if (aborted === "cancelled" || origin.retrySuppressed || this.stopping || this.pausedAll() || origin.state.fallbackChain !== chain || origin.provisionalHop?.hopId !== hopId) {
        return "cancelled";
      }
      if (aborted === "permission" || !settings.permissionMode || !this.fallbackModeAllowed(origin, settings.permissionMode, step.harness)) {
        return "permission";
      }
      return undefined;
    };

    let closing: Promise<void> | undefined;
    const abort = (reason: "cancelled" | "permission" = "cancelled") => {
      if (committed || aborted) return;
      aborted = reason;
      sink.discard();
      if (driver) {
        const d = driver;
        driver = undefined;
        closing = d.close().catch(() => {});
      }
    };

    origin.provisionalHop = { hopId, abort, ...(target !== origin ? { successor: target } : {}) };
    if (target !== origin) this.successorOf.set(target, origin);
    origin.setState({ switching: { step: index } });
    const releaseTargetLock = await this.acquireHopLock(this.hopKeys(target), hopId);

    const failBeforeCommit = async (reason?: "cancelled" | "permission", err?: unknown): Promise<never> => {
      sink.discard();
      const d = driver;
      driver = undefined;
      if (d) await d.close().catch(() => {});
      // An abort's close finishes before the token and the reservation are released (O2').
      await closing;
      await onAbort?.();
      // Dropped for the person's message, unless a Stop, a chain edit or a permission change came too.
      const finalReason = reason ?? (gateReason === "person" ? checkGate() ?? gateReason : gateReason ?? checkGate());
      if (finalReason === "person") throw new PersonFirstError();
      if (finalReason === "cancelled" || (err instanceof SendCancelled && finalReason !== "permission" && finalReason !== "stale")) {
        throw new SendCancelled();
      }
      if (finalReason === "stale") {
        throw new FallbackStepProblemError("Account login changed during startup.");
      }
      if (finalReason === "permission") {
        throw new FallbackStepProblemError("The fallback step exceeds this session's current permissions.");
      }
      throw new FallbackStepProblemError(redact((err as Error)?.message ?? String(err ?? "Provisional start failed.")));
    };

    let commitPromise: Promise<void> | undefined;
    const sendToken = {};
    try {
      const initialGate = checkGate();
      if (initialGate) await failBeforeCommit(initialGate);

      // Teardown target's old driver without mutating target.state (leaves state byte-identical on abort).
      if (target.driver) {
        const oldDriver = target.driver;
        target.driver = undefined;
        clearTimeout(target.idleTimer);
        await oldDriver.close().catch(() => {});
      }

      const postTeardownGate = checkGate();
      if (postTeardownGate) await failBeforeCommit(postTeardownGate);

      try {
        driver = resume
          ? await a.resume(target.summary.nativeId, target.summary.projectPath, opts, sink)
          : await a.start(target.summary.projectPath, target.summary.nativeId, opts, sink);
      } catch (e) {
        await failBeforeCommit(undefined, e);
      }

      // Q2': login/account generation changed during async startup lookup -> fail as stale.
      if (this.loginGenOf(harness, step.source) !== startGen) {
        await failBeforeCommit(undefined, new Error("Account login changed during startup."));
      }

      if (origin.provisionalHop?.hopId === hopId) origin.provisionalHop.driver = driver;
      const postStartGate = checkGate();
      if (postStartGate) await failBeforeCommit(postStartGate);
      // The last moment before anything goes: a message the person left waiting since goes instead.
      const send = params.send?.unless?.() ? undefined : params.send;

      const installDriver = (d: Driver) => {
        target.unwatch?.();
        target.unwatch = undefined;
        // O4 + Q2': flush adapter-side writes only at commit and only if generation is still current.
        if (this.loginGenOf(harness, step.source) === startGen) d.commit?.();
        const subscriptionRevision = step.source === "subscription" ? this.subscriptionRevisions.get(this.subscriptionScope(harness, "subscription")) : undefined;
        target.driver = d;
        target.credentialRevision = subscriptionRevision ?? d.credentialRevision ?? opts.credential?.revision;
        d.onExit = (error) => {
          if (target.driver !== d) return;
          if (error) target.apply({ type: "msg", msg: notice(error, "error") });
          this.toStored(target, error);
        };
        this.setMode(target, "live", { error: undefined, continuedIn: undefined, starting: undefined });
        this.scheduleIdle(target);
      };

      if (!send) {
        try {
          await driver!.ready?.();
        } catch (e) {
          await failBeforeCommit(undefined, e);
        }
        const readyGate = checkGate();
        if (readyGate) await failBeforeCommit(readyGate);
        if (this.loginGenOf(harness, step.source) !== startGen) {
          await failBeforeCommit(undefined, new Error("Account login changed during startup."));
        }
        committed = true;
        if (origin.provisionalHop?.hopId === hopId) origin.provisionalHop = undefined;
        origin.setState({ switching: undefined });
        this.beginHandoffGate(origin, target);
        try {
          if (this.fallingBack.get(origin) === hopId) this.fallingBack.delete(origin);
          target.provisional = false;
          onCommitBeforeReplay(driver!, opts);
          installDriver(driver!);
          sink.commit(this.sink(target, step.source, () => driver!.accountIdentity, startGen));
          await onCommitAfterReplay?.(driver!);
        } finally {
          this.endHandoffGate(origin, target);
          this.queue.later(target.id);
        }
        if (target.deferTurnEnd) target.deferTurnEnd = false;
        for (const fn of target.deferredTurnEnds.splice(0)) fn();
        return;
      }

      const shown: StartOpts = {
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.effort ? { effort: opts.effort } : {}),
        ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
      };
      try {
        await driver!.send(withAttachments(send.text, send.attachments), send.attachments, shown, {
          beforeEnqueue: () => {
            if (this.loginGenOf(harness, step.source) !== startGen) {
              gateReason = "stale";
              return false;
            }
            const problem = checkGate();
            if (problem) {
              gateReason = problem;
              return false;
            }
            if (send.unless?.()) {
              gateReason = "person";
              return false;
            }
            return true;
          },
          onEnqueued: () => {
            // Discarded while the harness was taking the turn (Codex answers turn/start later): the
            // driver is closed and nothing commits.
            if (aborted || !driver) return;
            enqueued = true;
            committed = true;
            if (origin.provisionalHop?.hopId === hopId) origin.provisionalHop = undefined;
            origin.setState({ switching: undefined });
            this.beginHandoffGate(origin, target);
            let delegated = false;
            try {
              if (this.fallingBack.get(origin) === hopId) this.fallingBack.delete(origin);
              target.provisional = false;
              if (target !== origin) target.deferTurnEnd = true;
              target.sending = sendToken;
              target.sentOut = sendToken;
              target.lastSend = { text: send.text, attachments: send.attachments, ...(send.tether ? { tether: true } : {}) };
              target.retrySuppressed = false;
              target.turnActed = false;
              target.limitHit = undefined;
              target.rateHit = undefined;
              target.fresh = false;
              if (this.core.o.prefs.get(target.id).blank) this.core.o.prefs.set(target.id, { blank: undefined });
              if (send.releaseQueue && target.state.queueHeldBy !== "terminal") this.queue.release(target);
              onCommitBeforeReplay(driver!, opts);
              installDriver(driver!);
              // O5: transition to running only at commit (before replaying the buffered sink).
              if (target.state.status !== "running") this.status(target, "running");
              sink.commit(this.sink(target, step.source, () => driver!.accountIdentity, startGen));
              delegated = true;
              commitPromise = Promise.resolve().then(() => onCommitAfterReplay?.(driver!)).finally(() => {
                this.endHandoffGate(origin, target);
                this.queue.later(target.id);
              });
            } finally {
              if (!delegated) {
                this.endHandoffGate(origin, target);
                this.queue.later(target.id);
              }
            }
          },
        });
      } catch (e) {
        if (!enqueued) {
          await failBeforeCommit(undefined, e);
        }
        // Failure AFTER enqueued: never discard and never resend (R1').
        if (commitPromise) await commitPromise;
        if (target.sending === sendToken && !(e instanceof SendCancelled)) {
          this.markSourceSwitchFailed(target);
          target.turnError = redact((e as Error)?.message ?? String(e));
          const hit = (e as { rateLimit?: { retryAt?: number } })?.rateLimit;
          if (hit && typeof hit === "object") target.rateHit = hit;
          target.apply({ type: "msg", msg: notice(target.turnError, "error") });
          target.setState({ error: target.turnError });
          this.status(target, "idle");
        }
        return;
      }
    } finally {
      if (commitPromise) await commitPromise;
      if (enqueued) {
        if (target.sending === sendToken) target.sending = undefined;
        if (target.sentOut === sendToken) target.sentOut = undefined;
        if (target.cancelSend === sendToken) target.cancelSend = undefined;
        if (target.state.status === "idle" && !target.retry) target.lastSend = undefined;
        if (target !== origin && target.deferTurnEnd) {
          target.deferTurnEnd = false;
          const deferred = target.deferredTurnEnds.splice(0);
          for (const fn of deferred) fn();
        }
        this.core.scheduleEvict(target);
      }
      if (origin.provisionalHop?.hopId === hopId) origin.provisionalHop = undefined;
      if (target !== origin) this.successorOf.delete(target);
      if (origin.state.switching) origin.setState({ switching: undefined });
      releaseTargetLock();
    }
  }

  /**
   * Fallback carry hop (R6b', R6b''): keeps answer-gated replacement semantics while registering the
   * successor as provisional from carrier() through replaceWith(), with R2 cancellation/permission split
   * and R6.4 beforeEnqueue gate.
   */
  private async carryFallback(params: {
    origin: Session;
    hopId: symbol;
    chain: FallbackChain;
    index: number;
    step: FallbackStep;
    settings: StartOpts;
    sourceModel?: string;
    progress: FallbackProgress;
    sent: NonNullable<Session["lastSend"]>;
    /** asked before the new thread is made, before the send and where the harness takes it: true drops the carry (PersonFirstError) */
    unless?: () => boolean;
    onCommitted: () => void;
  }): Promise<void> {
    const { origin, hopId, chain, index, step, settings, sourceModel, progress, sent, unless, onCommitted } = params;
    if (!this.carrier) throw new Error("This runner can't change a session's source.");
    let aborted: "cancelled" | "permission" | undefined;
    let successor: Session | undefined;
    let gateReason: "cancelled" | "permission" | "person" | undefined;
    let committed = false;

    const checkGate = (): "cancelled" | "permission" | undefined => {
      if (aborted === "cancelled" || origin.retrySuppressed || this.stopping || this.pausedAll() || origin.state.fallbackChain !== chain || origin.provisionalHop?.hopId !== hopId) {
        return "cancelled";
      }
      if (aborted === "permission" || !settings.permissionMode || !this.fallbackModeAllowed(origin, settings.permissionMode, step.harness)) {
        return "permission";
      }
      return undefined;
    };

    const abort = (reason: "cancelled" | "permission" = "cancelled") => {
      if (committed || aborted) return;
      aborted = reason;
      if (successor) void this.interrupt(successor.id).catch(() => {});
    };

    origin.provisionalHop = { hopId, abort };
    origin.setState({ switching: { step: index } });
    let releaseSuccessorLock: (() => void) | undefined;
    try {
      const initialGate = checkGate();
      if (initialGate === "cancelled") throw new SendCancelled();
      if (initialGate === "permission") throw new FallbackStepProblemError("The fallback step exceeds this session's current permissions.");
      if (unless?.()) throw new PersonFirstError();

      const nextModel = hasSourceModels(step.source) ? undefined : settings.model;
      const carrySettings: StartOpts = {
        effort: settings.effort,
        permissionMode: settings.permissionMode,
        ...(hasSourceModels(step.source) && sourceModel ? { sourceModel, model: sourceModel } : {}),
      };
      let id: string;
      try {
        id = await this.carrier(origin.id, step.source, nextModel, carrySettings, { provisional: true });
      } catch (e) {
        const reason = checkGate();
        if (reason === "cancelled" || e instanceof SendCancelled) throw new SendCancelled();
        if (reason === "permission") throw new FallbackStepProblemError("The fallback step exceeds this session's current permissions.");
        throw new FallbackStepProblemError(redact((e as Error)?.message ?? String(e)));
      }
      const n = await this.core.open(id);
      successor = n;
      // G3'': provisional successor stays quiet (global side effects held) until replacement commit.
      n.provisional = true;
      this.successorOf.set(n, origin);
      if (origin.provisionalHop?.hopId === hopId) origin.provisionalHop.successor = n;
      releaseSuccessorLock = await this.acquireHopLock(this.hopKeys(n), hopId);
      this.core.pin(n);
      try {
        const postCarrierGate = checkGate();
        if (postCarrierGate) {
          gateReason = postCarrierGate;
          throw new SendCancelled();
        }
        await this.core.load(n);
        if (unless?.()) throw new PersonFirstError();
        const seen = new Set(n.transcript!.messages.map((m) => m.id));
        await this.send(id, sent.text, sent.attachments, {
          tether: true,
          provisional: true,
          hopId,
          beforeEnqueue: () => {
            const p = checkGate();
            if (p) {
              gateReason = p;
              return false;
            }
            if (unless?.()) {
              gateReason = "person";
              return false;
            }
            return true;
          },
        });
        await this.answered(n, seen, () => !!checkGate());
        // Just before replaceWith(), revalidate (R6b'').
        const preReplaceGate = checkGate();
        if (preReplaceGate) {
          gateReason = preReplaceGate;
          throw new SendCancelled();
        }
      } catch (e) {
        n.heldSideEffects.length = 0;
        n.deferredTurnEnds.length = 0;
        this.successorOf.delete(n);
        await this.interrupt(n.id).catch(() => {});
        await this.close(n);
        await this.core.adapter(n.summary.harness).move?.discard?.(n.summary.nativeId).catch(() => {});
        this.core.dropFresh(n);
        const finalReason = gateReason === "person" ? checkGate() ?? "person" : gateReason ?? checkGate();
        if (finalReason === "person" || (e instanceof PersonFirstError && !finalReason)) throw new PersonFirstError();
        if (finalReason === "cancelled" || (e instanceof SendCancelled && finalReason !== "permission")) throw new SendCancelled();
        if (finalReason === "permission") throw new FallbackStepProblemError("The fallback step exceeds this session's current permissions.");
        throw new FallbackStepProblemError(redact((e as Error)?.message ?? String(e)));
      } finally {
        this.core.unpin(n);
      }

      committed = true;
      if (origin.provisionalHop?.hopId === hopId) origin.provisionalHop = undefined;
      origin.setState({ switching: undefined });
      this.beginHandoffGate(origin, n);
      if (this.fallingBack.get(origin) === hopId) this.fallingBack.delete(origin);
      n.provisional = false;
      try {
        delete progress.steps[index]?.retryAt;
        delete progress.steps[index]?.why;
        const lastKey = isCredentialSource(step.source) ? step.source : isCredentialSource(this.sourceOf(origin)) ? this.sourceOf(origin) : undefined;
        this.core.o.prefs.set(origin.id, {
          fallbackChain: { ...chain, active: index },
          fallbackProgress: progress,
          ...(lastKey ? { lastKey } : {}),
        });
        this.core.o.prefs.flush();
        origin.setState({ fallbackChain: { ...chain, active: index }, ...(lastKey ? { lastKey } : {}) });
        if (!sent.tether && origin.state.queueHeldBy !== "terminal") this.queue.release(origin);
        onCommitted();
        await this.replaceWith(origin, n);
      } finally {
        this.endHandoffGate(origin, n);
        this.queue.later(n.id);
      }
      for (const fn of n.heldSideEffects.splice(0)) fn();
      for (const fn of n.deferredTurnEnds.splice(0)) fn();
    } finally {
      if (origin.provisionalHop?.hopId === hopId) origin.provisionalHop = undefined;
      if (successor) this.successorOf.delete(successor);
      if (origin.state.switching) origin.setState({ switching: undefined });
      releaseSuccessorLock?.();
    }
  }

  private async returnToFallback(params: {
    origin: Session;
    hopId: symbol;
    chain: FallbackChain;
    index: number;
    step: FallbackStep;
    settings: StartOpts;
    progress: FallbackProgress;
    sourceModel?: string;
    /** what goes to the returning thread: the message to resend, Tether's continue, or nothing */
    sent: Session["lastSend"];
    /** asked just before the send: true drops it (provisionalStart's `unless`) */
    unless?: () => boolean;
    waking: boolean;
    returning: boolean;
    onSay: (text: string) => void;
    onCommitted: () => void;
  }): Promise<boolean> {
    const { origin: s, hopId, chain, index, step, settings, progress, sourceModel, sent, unless, waking, returning, onSay, onCommitted } = params;
    let dropped = false;
    const previous = progress.steps[index];
    if (!previous?.sessionId || previous.sessionId === s.id || !this.fallbackArchive) return false;
    const prefs = this.core.o.prefs;
    const old = await this.core.open(previous.sessionId).catch(() => undefined);
    if (!old || old.summary.harness !== step.harness || this.sourceOf(old) !== step.source ||
      old.state.status !== "idle" || old.state.terminal || old.driver?.busy() || !old.movedTo) return false;
    if (s.retrySuppressed || this.stopping || s.state.fallbackChain !== chain) throw new SendCancelled();
    if (!settings.permissionMode || !this.fallbackModeAllowed(s, settings.permissionMode, step.harness)) {
      throw new FallbackStepProblemError("The fallback step exceeds this session's current permissions.");
    }
    if (await this.core.adapter(old.summary.harness).noStore?.(old.summary.nativeId).catch(() => true)) return false;
    // In the returning thread's own moved folder: the only one its agent may read without asking.
    const file = await this.fallbackArchive(s.id, old.id, previous.after).catch(() => undefined);
    if (!file) return false;
    if (s.retrySuppressed || this.stopping || s.state.fallbackChain !== chain) throw new SendCancelled();
    const model = hasSourceModels(step.source) ? sourceModel ?? settings.model : settings.model;
    const note = `Another agent worked on this; read ${file} and continue.`;
    // A restore's line for the agent (shared/restoreNote.ts) stays first, where readers look for it.
    // Stopped subagents' line doesn't go: they're this session's, not the one returned to (SPEC §10).
    const noted = sent ? splitRestoreNote(sent.text) : undefined;
    // Tether's continue keeps its marker in front, where readers look for it.
    const prompt = !sent ? undefined : isFallbackContinue(sent) ? `${sent.text}\n\n${note}`
      : noted?.note !== undefined ? withRestoreNote(`${RESTORE_NOTE_TAG} ${noted.note}`, `${note}\n\n${noted.text}`) : `${note}\n\n${noted!.text}`;
    const wasRebuilt = old.rebuilt;
    this.core.pin(old);
    try {
      // `withPrompt` false: the person's message came in as the prompt was going, and goes instead.
      const go = (withPrompt: boolean) => this.provisionalStart({
        origin: s,
        target: old,
        hopId,
        chain,
        index,
        step,
        settings,
        sourceModel,
        resume: true,
        send: prompt && withPrompt ? { text: prompt, attachments: sent!.attachments, tether: true, unless: () => (dropped = !!unless?.()) } : undefined,
        onCommitBeforeReplay: () => {
          // Prepare historical session settings and flags only at commit (R6a).
          prefs.set(old.id, { ...settings, model, ...(hasSourceModels(step.source) && model ? { deployment: model } : {}) });
          old.setState({ ...settings, model });
          old.fresh = old.rebuilt = false;
          if (wasRebuilt) old.transcript = null;
        },
        onCommitAfterReplay: async () => {
          delete progress.steps[index]?.retryAt;
          delete progress.steps[index]?.why;
          prefs.set(s.id, { fallbackChain: { ...chain, active: index }, fallbackProgress: progress });
          onSay(`Returned to ${this.labelOf(step.harness, step.source)}.`);
          await this.replaceWith(s, old);
          old.apply({ type: "msg", msg: notice(note) });
          if (waking) this.core.o.bus.emit("fallbackStatus", { sessionId: old.id, status: "resumed" });
          onCommitted();
          if ((!prompt || dropped) && !returning) this.core.o.bus.emit("fallbackStatus", { sessionId: old.id, status: "waiting" });
        },
      });
      await go(true).catch((e) => {
        if (!(e instanceof PersonFirstError)) throw e;
        dropped = true;
        return go(false);
      });
      return true;
    } finally {
      this.core.unpin(old);
    }
  }

  private fallbackTimers = new Map<string, ReturnType<typeof setTimeout>>();
  fallbackResetDelay = 60_000;
  /** Cap for waiting on background work during a fallback handoff (B5). */
  fallbackHandoffMaxMs = 30 * 60_000;

  restoreFallbackTimers() {
    for (const id of this.core.o.prefs.ids((p) => p.fallbackResumeAt !== undefined && !!p.fallbackChain?.enabled &&
      !!p.fallbackChain.continueOnReset && !p.movedTo && !p.archived)) this.armFallbackTimer(id);
  }

  private cancelFallbackTimer(id: string) {
    clearTimeout(this.fallbackTimers.get(id));
    this.fallbackTimers.delete(id);
    const prefs = this.core.o.prefs;
    if (prefs.get(id).fallbackResumeAt === undefined) return;
    prefs.set(id, { fallbackResumeAt: undefined });
    prefs.flush();
  }

  private scheduleFallbackTimer(id: string, at: number) {
    this.core.o.prefs.set(id, { fallbackResumeAt: at });
    this.core.o.prefs.flush();
    this.armFallbackTimer(id);
  }

  private armFallbackTimer(id: string) {
    clearTimeout(this.fallbackTimers.get(id));
    const at = this.core.o.prefs.get(id).fallbackResumeAt;
    if (this.stopping || at === undefined) return;
    const timer = setTimeout(() => void this.wakeFallback(id, at).catch((e) => this.core.log(
      `${id}: couldn't continue the fallback chain: ${redact((e as Error).message)}`)), Math.min(2 ** 31 - 1, Math.max(0, at - this.core.now())));
    timer.unref?.();
    this.fallbackTimers.set(id, timer);
  }

  private async wakeFallback(id: string, at: number) {
    const prefs = this.core.o.prefs;
    if (this.stopping || prefs.get(id).fallbackResumeAt !== at) return;
    if (this.core.now() < at) return this.armFallbackTimer(id);
    const s = await this.core.open(id).catch(() => undefined);
    if (this.stopping || prefs.get(id).fallbackResumeAt !== at) return;
    if (!s || s.movedTo || prefs.get(id).archived || !s.state.fallbackChain?.continueOnReset) return this.cancelFallbackTimer(id);
    if (sourceSwitchBlocker(s.state) || s.sending || s.starting || s.driver?.busy() || s.retry || this.heldWhy(id)) {
      this.scheduleFallbackTimer(id, this.core.now() + this.fallbackResetDelay);
      return;
    }
    this.cancelFallbackTimer(id);
    s.retrySuppressed = false;
    const continued = await this.advanceFallback(s, undefined, { text: "continue", attachments: [], tether: true }, false, true, true);
    if (!continued && !s.retrySuppressed && !s.movedTo && s.state.fallbackChain?.continueOnReset) {
      this.scheduleFallbackTimer(id, this.core.now() + FALLBACK_BACKOFF_MS + this.fallbackResetDelay);
    }
  }

  private fallbackExhausted(s: Session, chain: FallbackChain, progress: FallbackProgress) {
    const times: number[] = [];
    const entries = chain.steps.map((step, index) => {
      const retryAt = progress.steps[index]?.retryAt;
      if (retryAt && retryAt > this.core.now()) times.push(retryAt);
      const label = this.labelOf(step.harness, step.source);
      return `${index + 1}. ${HARNESS_LABELS[step.harness]} · ${label} · ${step.model} — ${retryAt ? `retry after ${new Date(retryAt).toISOString()}` : "no reset known"}`;
    });
    this.core.o.prefs.set(s.id, { fallbackProgress: progress });
    this.core.o.prefs.flush();
    const text = "Used every available source.";
    s.apply({ type: "msg", msg: notice([text, ...entries].join("\n"), "warning") });
    s.setState({ error: text });
    this.holdAfterFailedHop(s);
    // The turn's own end (with fallbackPending) was already reported: no second turnEnded.
    this.core.o.bus.emit("fallbackStatus", { sessionId: s.id, status: "exhausted" });
    if (chain.continueOnReset && times.length) this.scheduleFallbackTimer(s.id, Math.min(...times) + this.fallbackResetDelay);
  }

  /**
   * The turn's end skipped the queue's "failed" hold because a hop followed (Q1). The hop didn't
   * get the session anywhere, so what waits is held as after any failed turn: it would only fail
   * the same way on the exhausted source.
   */
  private holdAfterFailedHop(s: Session) {
    if (s.state.queue.length && !s.state.queueHeld) this.queue.hold(s, "failed");
  }

  private canAdvanceFallback(s: Session, hit?: { resetsAt?: number }) {
    const prefs = this.core.o.prefs.get(s.id);
    return !this.pausedAll() && !!s.state.fallbackChain?.enabled && (!!s.capabilities.sourceSwitch || !!this.fallbackMover && !!s.capabilities.move) && !prefs.nextSource && !s.summary.parentSessionId &&
      !prefs.sideOf && !this.fallingBack.has(s) && (!hit || isSubscriptionSource(this.sourceOf(s)));
  }

  private hasBackgroundWork(s: Session): boolean {
    const blocker = sourceSwitchBlocker(s.state);
    return blocker === "background" || !!s.state.backgroundSubagents || s.shellsRunning > 0 || !!s.driver?.busy();
  }

  private async probeAccount(source: AccountSource): Promise<HarnessLoginStatus> {
    if (this.opts.probeClaudeAccount) return this.opts.probeClaudeAccount(source);
    if (!this.opts.claudeAccounts) return { state: "signedOut" };
    return probeClaudeAccount(this.opts.claudeAccounts, source);
  }

  private async claudeIdentityFor(source: BillingSource): Promise<PlanIdentity | undefined> {
    if (isAccountSource(source)) {
      const id = this.opts.claudeAccounts?.read(source);
      return id ? { accountId: id.accountId, email: id.email, organization: id.organization } : undefined;
    }
    if (source === "subscription") {
      return this.core.o.adapters.find((a) => a.id === "claude")?.billing?.primaryIdentity?.().catch(() => undefined);
    }
    return undefined;
  }

  /** Identity-matched Claude plan usage for B1 skip decisions (R5', G4). Untagged windows are ignored. */
  private async claudePlanForSkip(source: BillingSource): Promise<PlanUsage | undefined> {
    const targetIdentity = await this.claudeIdentityFor(source);
    if (!targetIdentity) return undefined;
    const direct = this.core.planEntryFor("claude", source);
    if (direct?.identity && samePlanIdentity(direct.identity, targetIdentity)) return direct.plan;
    // Share a full window across two source IDs only when accountId, email, and normalized org all match (R5').
    for (const entry of this.core.allPlanEntries("claude")) {
      if (entry.identity && samePlanIdentity(entry.identity, targetIdentity)) return entry.plan;
    }
    return undefined;
  }

  private async waitForFallbackHandoff(s: Session, chain: FallbackChain) {
    const adapter = this.core.adapter(s.summary.harness);
    const deadline = this.core.now() + this.fallbackHandoffMaxMs;
    s.setState({ fallbackWaiting: true });
    try {
      while (!s.retrySuppressed && !this.stopping && s.state.fallbackChain === chain) {
        if (s.state.mode === "terminal" || s.state.terminal || this.terminal?.blocked(s)) throw new Error("Close the terminal first.");
        // Queued messages (a waited-on `!` shell's too, G10') don't block: the queue is gated during
        // the hop (Q1) and goes on to the successor. "queue" is the blocker's last check.
        const found = sourceSwitchBlocker(s.state);
        const blocker = found === "queue" ? undefined : found;
        if (blocker === "terminal") throw new Error("Close the terminal first.");
        if (!blocker && !s.sending && !s.starting && !s.carrying && !s.state.requests.length && s.state.status === "idle" &&
          !s.driver?.busy() && !s.state.backgroundSubagents && !s.shellsRunning &&
          !await adapter.backgroundRuns?.(s.summary.nativeId).catch(() => true)) return;
        if (this.core.now() >= deadline) throw new FallbackHandoffTimeoutError();
        await Bun.sleep(250);
      }
      throw new SendCancelled();
    } finally {
      s.setState({ fallbackWaiting: undefined });
    }
  }

  private async moveFallback(params: {
    origin: Session;
    hopId: symbol;
    chain: FallbackChain;
    start: number;
    index: number;
    step: FallbackStep;
    settings: StartOpts;
    sourceModel?: string;
    progress: FallbackProgress;
    resetsAt?: number;
    sent: Session["lastSend"];
    waking: boolean;
    onCommitted: () => void;
  }): Promise<void> {
    const { origin: s, hopId, chain, start, index, step, settings, sourceModel, progress, resetsAt, sent, waking, onCommitted } = params;
    if (!this.fallbackMover) throw new Error("The Move module is unavailable on this runner.");
    if (s.retrySuppressed || this.stopping || s.state.fallbackChain !== chain) throw new SendCancelled();
    if (!settings.permissionMode || !this.fallbackModeAllowed(s, settings.permissionMode, step.harness)) {
      throw new FallbackStepProblemError("The fallback step exceeds this session's current permissions.");
    }
    const attempt = async (archiveOnly: boolean): Promise<{ native?: boolean }> => {
      let mover: { sessionId: string; history?: string; after?: string; native?: boolean };
      try {
        mover = await this.fallbackMover!(s.id, step.harness, step.source, settings, archiveOnly ? { archiveOnly: true } : undefined);
      } catch (e) {
        if (e instanceof SendCancelled || s.retrySuppressed || this.stopping || s.state.fallbackChain !== chain) throw new SendCancelled();
        throw new FallbackStepProblemError(redact((e as Error)?.message ?? String(e)));
      }
      const next = await this.core.open(mover.sessionId);
      next.provisional = true;
      const discardSuccessor = async () => {
        next.heldSideEffects.length = 0;
        next.deferredTurnEnds.length = 0;
        next.provisional = false;
        await this.close(next, true);
        await this.core.adapter(step.harness).move?.discard?.(next.summary.nativeId).catch(() => {});
        this.core.dropFresh(next);
      };
      if (s.retrySuppressed || this.stopping || s.state.fallbackChain !== chain) {
        await discardSuccessor();
        throw new SendCancelled();
      }
      if (!settings.permissionMode || !this.fallbackModeAllowed(s, settings.permissionMode, step.harness)) {
        await discardSuccessor();
        throw new FallbackStepProblemError("The fallback step exceeds this session's current permissions.");
      }
      const last = progress.lastUserText;
      const note = mover.history ? `Read the conversation and work history at ${mover.history}.` : undefined;
      // A restore's line the message carried (shared/restoreNote.ts) goes first, not in the quote.
      const restored = sent ? splitRestoreNote(sent.text).note : undefined;
      const opening = [
        restored !== undefined ? `${RESTORE_NOTE_TAG} ${restored}` : undefined,
        "Continue the task where it stopped.",
        note,
        last ? "Last user message:\n" + last.split("\n").map((line) => "> " + line).join("\n") : undefined,
      ].filter(Boolean).join("\n\n").slice(0, MESSAGE_TEXT_MAX);

      this.core.pin(next);
      try {
        await this.provisionalStart({
          origin: s,
          target: next,
          hopId,
          chain,
          index,
          step,
          settings,
          sourceModel,
          resume: !next.fresh,
          send: { text: opening, attachments: sent?.attachments ?? [], tether: true },
          onCommitBeforeReplay: () => {},
          onCommitAfterReplay: async () => {
            delete progress.steps[index]?.retryAt;
            delete progress.steps[index]?.why;
            if (progress.steps[start] && mover.after) progress.steps[start]!.after = mover.after;
            this.core.o.prefs.set(s.id, { fallbackChain: { ...chain, active: index }, fallbackProgress: progress });
            const from = this.labelOf(s.summary.harness, this.sourceOf(s));
            const when = resetsAt ? `, resets ${new Date(resetsAt).toISOString()}` : "";
            const link = (text: string, sessionId: string): Msg => ({ ...notice(text), link: { sessionId, label: "Open session" } });
            s.apply({ type: "msg", msg: { ...link(`Moved to this ${HARNESS_LABELS[step.harness]} session · ${from} hit a usage limit${when}.`, next.id), ...(resetsAt ? { resetsAt } : {}) } });
            next.apply({ type: "msg", msg: link(`Continued from this ${HARNESS_LABELS[s.summary.harness]} session.`, s.id) });
            await this.replaceWith(s, next);
            if (waking) this.core.o.bus.emit("fallbackStatus", { sessionId: next.id, status: "resumed" });
            onCommitted();
          },
          onAbort: discardSuccessor,
        });
        return mover;
      } catch (e) {
        if (!archiveOnly && mover.native && e instanceof FallbackStepProblemError &&
          !needsHarnessLogin(e.message) && !/exceeds this session's current permissions|unavailable|Credentials|Accounts/i.test(e.message)) {
          this.core.log(`Fallback native import into ${step.harness} failed to start (${e.message}); falling back to archive move.`);
          await attempt(true);
          return mover;
        }
        throw e;
      } finally {
        this.core.unpin(next);
      }
    };
    await attempt(false);
  }

  /** Advance in order after an exhausted plan or the end of rate-limit recovery. */
  /** `ended`: why the turn ended, told to the person when the chain stops and waits on them. */
  private async advanceFallback(s: Session, hit: { resetsAt?: number } | undefined, sent: Session["lastSend"], acted: boolean, returning = false, waking = false, ended?: string): Promise<boolean> {
    const prefs = this.core.o.prefs.get(s.id);
    const chain = s.state.fallbackChain;
    const harness = s.summary.harness;
    if (!chain || !this.canAdvanceFallback(s, hit)) return false;
    const source = this.sourceOf(s);
    const matchesCurrent = (step: FallbackStep) => step.harness === harness && step.source === source &&
      step.model === s.state.model && (!step.effort || step.effort === s.state.effort) &&
      (!step.permissionMode || step.permissionMode === s.state.permissionMode);
    const start = chain.active ?? chain.steps.findIndex(matchesCurrent);
    const cause = waking ? "Fallback chain resumed." : returning ? "Higher-priority source available." : hit ? "Plan limit reached." : "Rate limit retries exhausted.";
    let resetsAt: number | undefined;
    const say = (text: string, level: Msg["level"] = "info") => s.apply({
      type: "msg", msg: { ...notice(`${cause} ${text}`, level), ...(resetsAt ? { resetsAt } : {}) },
    });
    const sayRaw = (text: string, level: Msg["level"] = "info") => s.apply({
      type: "msg", msg: { ...notice(text, level), ...(resetsAt ? { resetsAt } : {}) },
    });
    const hopNoticeText = (index: number, label: string, verb: string, tail: string) => {
      const target = `step ${index + 1} · ${label}`;
      if (waking) return `Fallback chain resumed. ${verb} ${target}.${tail}`;
      if (returning) return `Higher-priority source available. ${verb} ${target}.${tail}`;
      if (hit) return `${start >= 0 ? `Step ${start + 1} hit` : "Hit"} its limit. ${verb} ${target}.${tail}`;
      return `Rate limit retries exhausted${start >= 0 ? ` on step ${start + 1}` : ""}. ${verb} ${target}.${tail}`;
    };
    // The turn end before this carried fallbackPending, so push waits for this instead.
    const waiting = (error = ended) => {
      if (!returning) this.core.o.bus.emit("fallbackStatus", { sessionId: s.id, status: "waiting", ...(error ? { error } : {}) });
    };
    const reservation = Symbol();
    this.fallingBack.set(s, reservation);
    s.fallbackCarrySnapshot = undefined;
    this.core.pin(s);
    let releaseHopLock: (() => void) | undefined;
    let switchedSource = false;
    try {
      // A turn can end before its send has returned.
      const until = this.core.now() + 5000;
      while ((s.sending || s.starting) && this.core.now() < until) await Bun.sleep(20);
      if (hit) resetsAt = await this.planReset(harness, s, hit);
      if (s.state.fallbackChain !== chain || this.sourceOf(s) !== source || s.retrySuppressed || this.stopping) {
        if (!waking && !s.retrySuppressed && !this.stopping) waiting();
        return false;
      }
      const progress: FallbackProgress = { ...prefs.fallbackProgress, steps: { ...prefs.fallbackProgress?.steps } };
      if (sent && !sent.tether) progress.lastUserText = splitRestoreNote(sent.text).text;
      if (returning && !waking && start >= 0) {
        progress.steps[start] = { sessionId: s.id, after: s.transcript?.messages.at(-1)?.id };
      }
      if (!returning) {
        const retryAt = hit ? (resetsAt ?? this.core.now() + FALLBACK_BACKOFF_MS) : this.core.now() + FALLBACK_BACKOFF_MS;
        const why = hit ? (resetsAt ? "limit" as const : "limit-unknown-reset" as const) : "error" as const;
        let touched = false;
        if (start >= 0) {
          progress.steps[start] = { ...progress.steps[start], retryAt, why, sessionId: s.id, after: s.transcript?.messages.at(-1)?.id };
          touched = true;
        }
        // B2 + G10: share backoff on a plan-limit hit with sibling steps on the same (harness, source, model), even when start === -1.
        if (hit) {
          const currentModel = s.state.model;
          for (let i = 0; i < chain.steps.length; i++) {
            if (i === start) continue;
            const other = chain.steps[i]!;
            if (other.harness === harness && other.source === source && other.model === currentModel) {
              progress.steps[i] = { ...progress.steps[i], retryAt, why };
              touched = true;
            }
          }
        }
        if (touched) {
          this.core.o.prefs.set(s.id, { fallbackProgress: progress });
          this.core.o.prefs.flush();
        }
      }
      const indexes = fallbackOrder(chain.steps.length, waking ? -1 : start, progress, this.core.now(), returning && !waking)
        .filter((index) => waking ? progress.steps[index]?.retryAt !== undefined : index > start || progress.steps[index]?.retryAt !== undefined);
      const catalogs = new Map<HarnessId, FallbackHarness>();
      const plans = new Map<string, PlanUsage | undefined>();
      for (const index of indexes) {
        const step = chain.steps[index]!;
        const cross = step.harness !== harness || !s.capabilities.sourceSwitch;
        const catalog = catalogs.get(step.harness) ?? await this.fallbackCatalog(s, step.harness);
        catalogs.set(step.harness, catalog);
        if (s.state.fallbackChain !== chain || this.sourceOf(s) !== source || s.retrySuppressed || this.stopping) {
          if (!waking && !s.retrySuppressed && !this.stopping) waiting();
          return false;
        }
        if (fallbackStepProblem(step, catalog)) {
          // G10: back off unavailable steps even when returning so probes don't run on every message.
          progress.steps[index] = { ...progress.steps[index], retryAt: this.core.now() + FALLBACK_BACKOFF_MS, why: "error" };
          this.core.o.prefs.set(s.id, { fallbackProgress: progress });
          this.core.o.prefs.flush();
          continue;
        }
        if (isSubscriptionSource(step.source)) {
          const planKey = `${step.harness}\0${step.source}`;
          if (!plans.has(planKey)) {
            if (step.harness === "claude") plans.set(planKey, await this.claudePlanForSkip(step.source));
            else if (step.source === "subscription") plans.set(planKey, await this.core.refreshPlan(step.harness));
            else plans.set(planKey, this.core.planFor(step.harness, step.source));
          }
          const now = this.core.now();
          const resets = this.planWindows(step.harness, step.model, plans.get(planKey)).flatMap((w) =>
            w?.resetsAt && w.resetsAt > now && w.resetsAt < 8.64e15 ? [w.resetsAt] : []);
          if (resets.length) {
            progress.steps[index] = { ...progress.steps[index], retryAt: Math.max(...resets), why: "limit" };
            this.core.o.prefs.set(s.id, { fallbackProgress: progress });
            this.core.o.prefs.flush();
            continue;
          }
        }
        // R2 + O6: shared sameStep compares harness and treats empty effort/mode as resolved defaults.
        if (!waking && sameStep(
          step,
          { harness, source, model: s.state.model ?? "", effort: s.state.effort, permissionMode: s.state.permissionMode },
          { effort: s.state.effort, permissionMode: catalog.defaultMode },
        )) continue;
        // Azure steps name a deployment; a Bedrock step's model resolves to one of its configured models.
        const sourceModel = step.source === "azure" ? step.model
          : step.source === "bedrock" ? resolveSourceModel(this.sourceModels(step.harness, "bedrock"), step.model) : undefined;
        if (step.source === "bedrock" && !sourceModel) {
          progress.steps[index] = { ...progress.steps[index], retryAt: this.core.now() + FALLBACK_BACKOFF_MS, why: "error" };
          this.core.o.prefs.set(s.id, { fallbackProgress: progress });
          this.core.o.prefs.flush();
          continue;
        }
        if (s.state.fallbackChain !== chain || this.sourceOf(s) !== source || s.retrySuppressed || this.stopping) {
          if (!waking && !s.retrySuppressed && !this.stopping) waiting();
          return false;
        }
        // B8 + R1 + G10 + O5: reuse fresh/in-flight probe for extra Claude account before committing or closing old driver.
        if (step.harness === "claude" && isAccountSource(step.source)) {
          const probeState = await this.ensureProbe(step.source);
          if (s.state.fallbackChain !== chain || this.sourceOf(s) !== source || s.retrySuppressed || this.stopping) {
            if (!waking && !s.retrySuppressed && !this.stopping) waiting();
            return false;
          }
          if (probeState === "signedOut") {
            progress.steps[index] = { ...progress.steps[index], retryAt: this.core.now() + FALLBACK_BACKOFF_MS, why: "error" };
            this.core.o.prefs.set(s.id, { fallbackProgress: progress });
            this.core.o.prefs.flush();
            continue;
          }
        }
        const settings = { model: step.model, effort: step.effort, permissionMode: step.permissionMode ?? catalog.defaultMode };
        const needsReturn = index < start && progress.steps[index]?.sessionId !== s.id && !!progress.steps[index]?.sessionId;
        if (cross || needsReturn || this.hasBackgroundWork(s)) await this.waitForFallbackHandoff(s, chain);
        // Background subagents the plan limit stopped, told to an agent that can resume them: this
        // session's own, on a step of the same harness (not a move, a carry to a new thread or a
        // return to another session). Otherwise they wait for the person's next message here.
        const here = !cross && !needsReturn && !(s.capabilities.sourceCarry && step.source !== source);
        const stopped = here ? this.limitStopped.get(s.id) ?? [] : [];
        // Sent again elsewhere, an earlier hop's word on them (in its continue, or a line in front of
        // your message) doesn't go: the plain continue, your message without the line.
        // Here, an earlier continue sent again lists the ones stopped since (the earlier ones it named went then).
        const prior = !sent ? sent
          : isFallbackContinue(sent) ? (here ? (stopped.length ? { ...sent, text: fallbackContinueText(stopped) } : sent) : { ...sent, text: FALLBACK_CONTINUE_TEXT })
          : here ? sent : withoutStopped(sent);
        // Asking it to carry on where it stopped: the turn acted, or it was already Tether's continue.
        const continuing = acted || isFallbackContinue(sent);
        // What the step is sent: the message again if the turn didn't act; if it did, resending could
        // do its work twice, so Tether's continue. A move always sends its own "Continue the task
        // where it stopped". Stopped subagents: listed in the continue, a line in front of a plain
        // message of the person's (one with a marker or a command keeps its start; the line waits),
        // and a continue of their own when there was nothing to send.
        const lined = !!stopped.length && !!sent && !acted && !sent.tether && !parseCommand(sent.text) && !tetherOrigin(sent.text.trimStart());
        let resend: Session["lastSend"] = prior && !acted ? (lined ? { ...prior, text: withSubagentsNote(stoppedSubagentsLine(stopped), prior.text) } : prior)
          : (sent && acted) || stopped.length ? { text: fallbackContinueText(stopped), attachments: [], tether: true } : undefined;
        const told = lined || (!!stopped.length && isFallbackContinue(resend));
        const subs = `${stopped.length} background subagent${stopped.length === 1 ? "" : "s"} the limit stopped`;
        // The person's own message wins over Tether's continue: one waiting in an unheld queue goes
        // next instead. Asked now and again at the last moment before the continue would go.
        let yielded = false;
        const personFirst = () => {
          if (!isFallbackContinue(resend) || !s.state.queue.length || s.state.queueHeld) return false;
          resend = undefined;
          yielded = true;
          return true;
        };
        personFirst();
        const tail = () => resend
          ? isFallbackContinue(resend)
            ? continuing || !told ? ` The turn already acted, so Tether asked it to continue where it stopped${told ? ` and resume the ${subs}` : ""}.` : ` Tether asked it to resume the ${subs}.`
            : told ? ` Resending your message, with a note on the ${subs}.` : " Resending your message."
          : yielded ? ` ${continuing ? "The turn already acted. " : ""}Your waiting message goes next.`
          : ` ${acted ? "The turn already acted. " : ""}Send a message to continue.`;
        if (index < start) {
          releaseHopLock ??= await this.acquireHopLock(this.hopKeys(s), reservation);
          try {
            const returned = await this.returnToFallback({
              origin: s,
              hopId: reservation,
              chain,
              index,
              step,
              settings,
              progress,
              sourceModel,
              sent: resend,
              unless: personFirst,
              waking,
              returning,
              onSay: () => sayRaw(hopNoticeText(index, this.labelOf(step.harness, step.source), "Returned to",
                isFallbackContinue(resend) || yielded ? tail() : "")),
              onCommitted: () => {
                switchedSource = true;
                if (this.fallingBack.get(s) === reservation) this.fallingBack.delete(s);
                releaseHopLock?.();
                releaseHopLock = undefined;
              },
            });
            if (returned) return true;
          } catch (e) {
            if (e instanceof FallbackStepProblemError) {
              progress.steps[index] = { ...progress.steps[index], retryAt: this.core.now() + FALLBACK_BACKOFF_MS, why: "error" };
              this.core.o.prefs.set(s.id, { fallbackProgress: progress });
              this.core.o.prefs.flush();
              continue;
            }
            throw e;
          }
        }
        if (cross) {
          if (!this.fallbackMover) {
            if (returning) continue;
            say("The Move module is unavailable on this runner.", "warning");
            waiting();
            return true;
          }
          const moveSettings = sourceModel ? { ...settings, model: sourceModel } : settings;
          releaseHopLock ??= await this.acquireHopLock(this.hopKeys(s), reservation);
          try {
            await this.moveFallback({
              origin: s,
              hopId: reservation,
              chain,
              start,
              index,
              step,
              settings: moveSettings,
              sourceModel,
              progress,
              resetsAt,
              sent,
              waking,
              onCommitted: () => {
                switchedSource = true;
                if (this.fallingBack.get(s) === reservation) this.fallingBack.delete(s);
                releaseHopLock?.();
                releaseHopLock = undefined;
              },
            });
            return true;
          } catch (e) {
            if (e instanceof FallbackStepProblemError && !s.movedTo && !this.core.o.prefs.get(s.id).movedTo) {
              progress.steps[index] = { ...progress.steps[index], retryAt: this.core.now() + FALLBACK_BACKOFF_MS, why: "error" };
              this.core.o.prefs.set(s.id, { fallbackProgress: progress });
              this.core.o.prefs.flush();
              continue;
            }
            throw e;
          }
        }
        const label = this.labelOf(harness, step.source);
        if (s.state.mode === "terminal" || s.state.terminal || this.terminal?.blocked(s)) throw new Error(sourceSwitchBlockMessage("terminal"));
        const carries = !!s.capabilities.sourceCarry && step.source !== source;
        const verb = carries ? "Next source:" : "Switched to";
        if (carries && resend) {
          releaseHopLock ??= await this.acquireHopLock(this.hopKeys(s), reservation);
          try {
            await this.carryFallback({
              origin: s,
              hopId: reservation,
              chain,
              index,
              step,
              settings,
              sourceModel,
              progress,
              sent: resend,
              unless: personFirst,
              onCommitted: () => {
                switchedSource = true;
                if (waking) this.core.o.bus.emit("fallbackStatus", { sessionId: s.id, status: "resumed" });
                sayRaw(hopNoticeText(index, label, verb, tail()));
                if (this.fallingBack.get(s) === reservation) this.fallingBack.delete(s);
                releaseHopLock?.();
                releaseHopLock = undefined;
              },
            });
            return true;
          } catch (e) {
            // The person's message came first: the source waits for it below, as with nothing to send.
            if (e instanceof FallbackStepProblemError) {
              progress.steps[index] = { ...progress.steps[index], retryAt: this.core.now() + FALLBACK_BACKOFF_MS, why: "error" };
              this.core.o.prefs.set(s.id, { fallbackProgress: progress });
              this.core.o.prefs.flush();
              continue;
            }
            if (!(e instanceof PersonFirstError)) throw e;
          }
        }
        if (carries && !resend) {
          // Hops with nothing to send on a carry harness keep pending-source behaviour (R6b') and snapshot for O2' restore on next-message failure.
          const beforePrefs = this.core.o.prefs.get(s.id);
          const beforeSnap = {
            active: s.state.fallbackChain?.active,
            nextSource: beforePrefs.nextSource,
            nextFallbackSettings: beforePrefs.nextFallbackSettings,
            nextModel: beforePrefs.nextModel,
            nextBilling: beforePrefs.nextBilling,
            nextDeployment: beforePrefs.nextDeployment,
            lastKey: beforePrefs.lastKey,
            sourceSwitchFailed: beforePrefs.sourceSwitchFailed,
          };
          try {
            await this.setSource(s.id, step.source, sourceModel, { chain, index, settings });
          } catch (e) {
            if (e instanceof FallbackStepProblemError) {
              progress.steps[index] = { ...progress.steps[index], retryAt: this.core.now() + FALLBACK_BACKOFF_MS, why: "error" };
              this.core.o.prefs.set(s.id, { fallbackProgress: progress });
              this.core.o.prefs.flush();
              continue;
            }
            throw e;
          }
          const afterPrefs = this.core.o.prefs.get(s.id);
          s.fallbackCarrySnapshot = {
            chain,
            index,
            before: beforeSnap,
            written: {
              active: s.state.fallbackChain?.active,
              nextSource: afterPrefs.nextSource,
              nextFallbackSettings: afterPrefs.nextFallbackSettings,
              nextModel: afterPrefs.nextModel,
              nextBilling: afterPrefs.nextBilling,
              nextDeployment: afterPrefs.nextDeployment,
              lastKey: afterPrefs.lastKey,
              sourceSwitchFailed: afterPrefs.sourceSwitchFailed,
            },
          };
          switchedSource = true;
          if (waking) this.core.o.bus.emit("fallbackStatus", { sessionId: s.id, status: "resumed" });
          delete progress.steps[index]?.retryAt;
          delete progress.steps[index]?.why;
          this.core.o.prefs.set(s.id, { fallbackProgress: progress });
          this.core.o.prefs.flush();
          sayRaw(hopNoticeText(index, label, verb, tail()));
          waiting();
          return true;
        }
        releaseHopLock ??= await this.acquireHopLock(this.hopKeys(s), reservation);
        // Same-session non-carry hop via provisionalStart (R1''', R6, G3).
        const lastKey = isCredentialSource(step.source) ? step.source : isCredentialSource(source) ? source : undefined;
        const model = hasSourceModels(step.source) ? sourceModel ?? settings.model : settings.model;
        const deployment = hasSourceModels(step.source) ? model : undefined;
        try {
          // Started again with nothing to send when the person's message came in as the continue was going.
          const go = () => this.provisionalStart({
            origin: s,
            target: s,
            hopId: reservation,
            chain,
            index,
            step,
            settings,
            sourceModel,
            resume: !s.fresh,
            send: resend ? { text: resend.text, attachments: resend.attachments, tether: resend.tether, releaseQueue: !resend.tether, unless: personFirst } : undefined,
            onCommitBeforeReplay: () => {
              let cost: SessionCost | undefined;
              if (isCredentialSource(step.source)) {
                try { cost = this.startCost(s); }
                catch { cost = { estimated: true, complete: false, reasons: ["unsaved"] }; this.core.log("Couldn't save this session's API cost coverage. Its total is unknown."); }
              }
              delete progress.steps[index]?.retryAt;
              delete progress.steps[index]?.why;
              const nextChain = { ...chain, active: index };
              const sourceSettings = model ? { model, deployment } : {};
              this.core.o.prefs.set(s.id, {
                fallbackChain: nextChain,
                fallbackProgress: progress,
                ...settings,
                ...sourceSettings,
                source: step.source,
                ...(lastKey ? { lastKey } : {}),
                nextBilling: undefined,
                nextDeployment: undefined,
                sourceSwitchFailed: undefined,
              });
              this.core.o.prefs.flush();
              s.setState({
                fallbackChain: nextChain,
                ...settings,
                ...(lastKey ? { lastKey } : {}),
                ...(isAccountSource(step.source) || isAccountSource(source) ? { plan: this.core.planFor(harness, step.source) } : {}),
                nextBilling: undefined,
                nextDeployment: undefined,
                sourceSwitchFailed: undefined,
                retryThrottled: isSubscriptionSource(step.source) ? undefined : this.core.o.prefs.get(s.id).retryThrottled === true,
                ...(model ? { model, modelResolved: undefined } : {}),
                ...(cost ? { cost } : {}),
              });
              this.core.touch(s);
              switchedSource = true;
              if (waking) this.core.o.bus.emit("fallbackStatus", { sessionId: s.id, status: "resumed" });
              sayRaw(hopNoticeText(index, label, verb, tail()));
            },
            onCommitAfterReplay: () => {
              if (this.fallingBack.get(s) === reservation) this.fallingBack.delete(s);
              releaseHopLock?.();
              releaseHopLock = undefined;
              if (!resend) waiting();
            },
          });
          await go().catch((e) => {
            if (e instanceof PersonFirstError && !resend) return go();
            throw e;
          });
          // The agent was told about the stopped subagents (unless your message went first: it carries them).
          if (told && resend) this.takeStopped(s.id, stopped);
          return true;
        } catch (e) {
          if (e instanceof FallbackStepProblemError) {
            progress.steps[index] = { ...progress.steps[index], retryAt: this.core.now() + FALLBACK_BACKOFF_MS, why: "error" };
            this.core.o.prefs.set(s.id, { fallbackProgress: progress });
            this.core.o.prefs.flush();
            continue;
          }
          throw e;
        }
      }
      if (returning) {
        this.core.o.prefs.set(s.id, { fallbackProgress: progress });
        this.core.o.prefs.flush();
        return false;
      }
      this.fallbackExhausted(s, chain, progress);
      return true;
    } catch (e) {
      if (e instanceof FallbackHandoffTimeoutError) {
        sayRaw(e.message, "warning");
        if (!switchedSource) waiting(e.message);
      } else if (!(e instanceof SendCancelled)) {
        const error = redact((e as Error)?.message ?? String(e));
        say(error, "warning");
        if (!switchedSource) {
          this.holdAfterFailedHop(s);
          waiting(error);
        }
      } else if (returning && s.retrySuppressed) {
        throw e;
      }
      return !returning || switchedSource;
    } finally {
      if (this.fallingBack.get(s) === reservation) this.fallingBack.delete(s);
      releaseHopLock?.();
      // Q1 / Q1': wake any queue item that waited on the hop once the hop token is released (after a
      // no-resend switch too: the next message then takes the waiting source).
      this.queue.later(s.id);
      this.core.unpin(s);
    }
  }

  private planWindows(harness: HarnessId, model: string | undefined, plan: PlanUsage | undefined) {
    const pool = harness === "antigravity" && plan?.pools?.length
      ? plan.pools.find((p) => (p.id === "gemini") === /gemini/i.test(model ?? "")) : plan;
    return [pool?.fiveHour, pool?.week, pool?.month].filter((w) => w && (w.exhausted || w.percent >= 100));
  }

  /** The limit signal takes priority over a cached or separately polled usage report. */
  private async planReset(harness: HarnessId, s: Session, hit: { resetsAt?: number }) {
    const now = this.core.now();
    if (hit.resetsAt && hit.resetsAt > now && hit.resetsAt < 8.64e15) return hit.resetsAt;
    await this.core.refreshPlan(harness);
    const full = this.planWindows(harness, s.state.model, s.state.plan)
      .flatMap((w) => w?.resetsAt && w.resetsAt > now && w.resetsAt < 8.64e15 ? [w.resetsAt] : []);
    return full.length ? Math.max(...full) : undefined;
  }

  /**
   * What a harness starts with, from Tether or in its TUI: `chosen`, and for one Tether always tells
   * its model and effort (Adapter.unset) what the session's store says now, else `unset`. The session
   * shows it; a setting changed while this looked stands. The permission mode isn't filled in.
   */
  async startOpts(s: Session, observe = false): Promise<StartOpts> {
    const a = this.core.adapter(s.summary.harness);
    if (!a.unset) return this.chosen(s, observe);
    const opts = this.chosen(s, observe);
    const known = await a.defaults(s.summary.projectPath, s.summary.nativeId).catch(() => ({}) as StartOpts);
    const filled = { model: known.model ?? a.unset.model, effort: known.effort ?? a.unset.effort };
    s.setState({ ...(opts.model ? {} : { model: filled.model }), ...(opts.effort ? {} : { effort: filled.effort }) });
    return { ...filled, ...opts };
  }

  private checkCredential(s: Session) {
    if (this.revisionOf(s) !== s.credentialRevision) throw new Error(`${this.labelOf(s.summary.harness, this.sourceOf(s))} changed while the process was starting. Send again. Nothing was sent.`);
  }

  private async startDriver(s: Session, observe = false): Promise<Driver> {
    const a = this.core.adapter(s.summary.harness);
    // Live from here: its own events, not the store, update the transcript.
    s.unwatch?.();
    s.unwatch = undefined;
    const processSource = this.sourceOf(s);
    const startGen = this.loginGenOf(s.summary.harness, processSource);
    const subscriptionRevision = isSubscriptionSource(processSource) ? this.subscriptionRevisions.get(this.subscriptionScope(s.summary.harness, processSource)) : undefined;
    let processDriver: Driver | undefined;
    const sink = this.sink(s, processSource, () => processDriver?.accountIdentity, startGen);
    let d: Driver;
    let opts: StartOpts;
    s.setState({ starting: s.fresh ? "start" : "resume" });
    try {
      opts = await this.startOpts(s, observe);
      if (observe) opts.observe = true;
      d = s.fresh ? await a.start(s.summary.projectPath, s.summary.nativeId, opts, sink) : await a.resume(s.summary.nativeId, s.summary.projectPath, opts, sink);
      processDriver = d;
    } catch (e: any) {
      const error = redact(e?.message ?? String(e));
      if (s.provisional) {
        s.rebuilt = s.fresh;
        this.setMode(s, "stored", { starting: undefined, ...(s.sending ? {} : { status: "idle" as const }) });
        this.core.tail(s);
        this.core.scheduleEvict(s);
        throw e;
      }
      this.markSourceSwitchFailed(s);
      s.rebuilt = s.fresh;
      s.apply({ type: "msg", msg: notice(`Couldn't start ${HARNESS_LABELS[s.summary.harness]}: ${error}`, "error") });
      // Not live after all: stored, tailing its store if someone watches it, and evictable. A send
      // that was starting it ends its turn as failed (send's catch).
      // (A Back to Tether that failed: modeChanged pauses what waited for the terminal, with Resume.)
      this.setMode(s, "stored", { error, starting: undefined, ...(s.sending ? {} : { status: "idle" as const }) });
      if (!observe && !s.summary.parentSessionId && isSubscriptionSource(this.sourceOf(s)) && needsHarnessLogin(error)) {
        this.read.set(s.id, { failure: error });
      }
      this.core.tail(s);
      this.core.scheduleEvict(s);
      throw e;
    }
    s.driver = d;
    s.credentialRevision = subscriptionRevision ?? d.credentialRevision ?? opts.credential?.revision;
    // Waiting for a new thread to confirm it (carry), not this one.
    if (s.state.nextBilling && !this.core.o.prefs.get(s.id).nextSource) {
      this.core.o.prefs.set(s.id, { nextBilling: undefined, sourceSwitchFailed: undefined });
      s.setState({ nextBilling: undefined, sourceSwitchFailed: undefined });
    }
    d.onExit = (error) => {
      if (s.driver !== d) return;
      if (error) s.apply({ type: "msg", msg: notice(error, "error") });
      this.toStored(s, error);
    };
    this.setMode(s, "live", { error: undefined, continuedIn: undefined, starting: undefined });
    this.scheduleIdle(s);
    return d;
  }

  private async close(s: Session, retire = false) {
    const d = s.driver;
    if (!d) return;
    try {
      await d.close();
      if (retire) await d.retire?.();
    } catch {}
    if (s.driver === d) this.toStored(s);
  }

  private toStored(s: Session, error?: string) {
    s.driver = undefined;
    // Calls still running died with the process: failed, not spinning (as the store reads, notices.ts settleStopped).
    for (const m of s.transcript?.messages ?? [])
      for (const p of m.parts) if (p.type === "tool" && p.status === "running") s.apply({ type: "tool", msgId: m.id, toolId: p.id, patch: { status: "error" } });
    // Nobody waits on its requests any more (restored ones stay until answered or stopped).
    if (!this.stopping) this.desk.cancel((_r, chain, restored) => !restored && chain.at(-1) === s.id);
    clearTimeout(s.idleTimer);
    // Its subagents ran in its process: they're done too.
    for (const c of this.core.sessions.values()) if (c !== s && c.summary.parentSessionId && c.childRunning && this.rootOf(c) === s) this.childEnded(c);
    // Messages to its subagents that the main agent never passed on won't be now.
    for (const r of [...(this.relays.get(s.id) ?? [])]) this.relayDone(s.id, r, "failed");
    const before = s.state.status;
    // What's reported as running came from the driver: with it gone nothing can be stopped from here,
    // and joining again says what still runs.
    // Its watchers (background tasks, scheduled wakeups) ran in its process too.
    this.setMode(s, "stored", { turnSettings: undefined, watching: undefined, ...(error ? { error } : {}) });
    // A turn the process took down with it ended (failed when it says why): Home, the queue and
    // notifications hear, as for any turn end. Not at shutdown: the turn is cut off, not over.
    if (before !== "idle" && !this.stopping) {
      if (error) s.turnError = error;
      this.status(s, "idle");
    } else if (before !== "idle") s.setState({ status: "idle" });
    if (s.fresh) {
      // Never got a message: nothing of it is in any store.
      this.core.dropFresh(s);
      return;
    }
    this.core.tail(s);
    this.core.scheduleEvict(s);
  }

  setMode(s: Session, mode: LiveState["mode"], extra: Partial<LiveState> = {}) {
    const from = s.state.mode;
    // Out of the terminal: what said so ("Going back to Tether…") goes with the mode, in one step.
    s.setState({ mode, ...(from === "terminal" && mode !== "terminal" ? { terminal: undefined } : {}), ...extra });
    this.core.touch(s);
    if (from !== mode) this.core.o.bus.emit("modeChanged", { sessionId: s.id, from, to: mode });
  }

  private scheduleIdle(s: Session) {
    clearTimeout(s.idleTimer);
    s.idleTimer = setTimeout(() => {
      if (!s.driver) return;
      // Not while a turn, a subagent or a background task runs, nor while the harness's own TUI
      // shares the session (it would lose what Tether relays): look again later.
      if (s.state.status !== "idle" || s.driver.busy() || s.state.terminal || s.retry) return this.scheduleIdle(s);
      void this.close(s, true);
    }, this.idleMs);
    s.idleTimer.unref?.();
  }

  // ---------------- sinks ----------------

  /** Where a session's driver reports. */
  private sink(s: Session, processSource: BillingSource, getIdentity?: () => PlanIdentity | undefined, processGen = 0): Sink {
    const core = this.core;
    const bus = core.o.bus;
    return {
      cost: (report) => {
        if (!this.opts.costs || s.summary.parentSessionId) return;
        const billing = s.state.billing;
        if (billing?.kind !== "apiKey" && billing?.kind !== "provider") return;
        try {
          this.startCost(s);
          const cost = this.opts.costs.report(s.id, report.id, { usd: report.usd, estimated: report.estimated, complete: report.complete, reasons: report.reasons, notes: report.notes });
          s.setState({ cost });
        } catch { s.setState({ cost: { ...(s.state.cost?.usd !== undefined ? { usd: s.state.cost.usd } : {}), estimated: true, complete: false, reasons: ["unsaved"] } }); core.log("Couldn't persist this session's API cost. Its total is unknown."); }
        core.touch(s);
      },
      event: (e) => {
        e = redactValue(e);
        const out = s.apply(e);
        if (e.type === "tool" || (e.type === "msg" && e.msg.role === "assistant" && e.msg.parts.some((p) => p.type === "tool"))) s.turnActed = true;
        if (e.type === "msg") {
          // The turn failed: its turnEnded says why (Home and notifications show it), also when
          // the error repeats the row above it and adds none.
          const m = e.msg;
          const failed = m.error ?? (m.role === "notice" && m.level === "error" ? m.parts.map((p) => (p.type === "text" ? p.text : "")).join(" ") : undefined);
          if (failed && s.state.status !== "idle") s.turnError = failed;
        }
        if (out?.type === "msg") {
          const emit = () => bus.emit("message", { sessionId: s.id, msg: out.msg });
          if (s.provisional) s.heldSideEffects.push(emit);
          else emit();
        }
        if (out?.type === "tool") {
          const tool = s.transcript?.get(e.type === "tool" ? e.msgId : "")?.parts.find((p) => p.type === "tool" && p.id === (e as any).toolId);
          if (tool?.type === "tool") {
            const emit = () => bus.emit("toolCall", { sessionId: s.id, msgId: (e as any).msgId, tool });
            if (s.provisional) s.heldSideEffects.push(emit);
            else emit();
          }
        }
      },
      message: (id) => s.transcript?.get(id),
      mainFree: () => this.queue.later(s.id),
      mainChanged: () => this.countBackground(s),
      state: (patch) => {
        patch = redactValue(patch);
        if (s.retry?.phase === "waiting" && patch.status !== undefined && patch.status !== "idle") this.cancelRetrySession(s);
        if (this.opts.costs && (patch.billing?.kind === "apiKey" || patch.billing?.kind === "provider") && !s.summary.parentSessionId) {
          // What it was on until now: the billing this patch replaces.
          try { patch.cost = this.startCost(s, s.state.billing); }
          catch { patch.cost = { estimated: true, complete: false, reasons: ["unsaved"] }; }
        }
        const before = s.state.status;
        // A harness that keeps the session's settings itself (capabilities.persistent) reports them.
        // A setting made in Tether is kept (and sent at each start) until the harness reports it
        // applied: then it isn't sent again, where it could undo a change made elsewhere since.
        if (s.capabilities.persistent && !s.summary.parentSessionId) {
          const reported = { ...(patch.model ?? patch.modelResolved ? { model: patch.model ?? patch.modelResolved } : {}), ...(patch.effort ? { effort: patch.effort } : {}), ...(patch.permissionMode ? { permissionMode: patch.permissionMode } : {}) };
          s.confirmed = { ...s.confirmed, ...reported };
          // A change Tether had given up on (rolled back) that the harness applied after all.
          const late = (Object.keys(reported) as ("model" | "effort" | "permissionMode")[]).filter((k) => s.rolledBack?.[k] !== undefined && s.rolledBack[k] === reported[k]);
          if (late.length) {
            s.rolledBack = undefined;
            s.apply({ type: "msg", msg: notice(`${HARNESS_LABELS[s.summary.harness]} applied your earlier change to the ${late.map((k) => (k === "permissionMode" ? "mode" : k)).join(" and ")} after all.`) });
          }
          const p = core.o.prefs.get(s.id);
          const done = {
            ...(p.model !== undefined && (patch.model ?? patch.modelResolved) === p.model ? { model: undefined } : {}),
            ...(p.effort !== undefined && patch.effort === p.effort ? { effort: undefined } : {}),
            ...(p.permissionMode !== undefined && patch.permissionMode === p.permissionMode ? { permissionMode: undefined } : {}),
          };
          if (Object.keys(done).length) core.o.prefs.set(s.id, done);
        }
        const wasBackground = s.state.turnSettings?.who === "background";
        if (patch.permissionMode) this.notePlanEntry(s, patch.permissionMode);
        const changed = s.setState(patch);
        if (!changed) return;
        // Commands with more access than shown: a restart joins the session again to say so.
        const background = s.state.turnSettings?.who === "background";
        if (background && !wasBackground) core.o.prefs.set(s.id, { projectPath: s.summary.projectPath, running: true });
        else if (wasBackground && !background && s.state.status === "idle" && !s.driver?.busy()) core.o.prefs.set(s.id, { running: undefined });
        if (changed.status && changed.status !== before) this.statusChanged(s, before);
        else if (changed.model || changed.modelResolved || changed.permissionMode || changed.billing || "watching" in changed) core.touch(s);
        // The harness changed its own mode (a plan approved): kept, so the next start uses it.
        if (changed.permissionMode && !s.summary.parentSessionId && !s.capabilities.persistent) core.o.prefs.set(s.id, { projectPath: s.summary.projectPath, permissionMode: changed.permissionMode });
      },
      request: (r, signal) => this.desk.ask(s, redactValue(r), signal),
      // The account's, reported by what runs on its login: a key's process says nothing of the plan.
      stale: () => isSubscriptionSource(processSource) && this.loginGenOf(s.summary.harness, processSource) !== processGen,
      plan: (p, reportIdentity) => {
        const source = processSource;
        if (!isSubscriptionSource(source)) return;
        // Q2: drop late reports from an older login/account generation or mismatched identity.
        if (this.loginGenOf(s.summary.harness, source) !== processGen) return;
        const identity = reportIdentity ?? getIdentity?.();
        if (s.summary.harness === "claude" && isAccountSource(source)) {
          const expected = this.opts.claudeAccounts?.read(source);
          if (!expected || (identity && !samePlanIdentity(identity, expected))) return;
        }
        core.notePlan(s.summary.harness, reportedAt(p), source, identity);
      },
      limitReached: (hit) => {
        s.limitHit = hit;
      },
      rateLimited: (hit) => { s.rateHit = hit; },
      nativeId: (id) => {
        if (id !== s.summary.nativeId) core.log(`${s.id}: the harness calls it ${id}`);
      },
      subagent: (start) => this.child(s, start),
      relayed: (nativeId) => this.relayed(s.id, nativeId),
      ended: () => {},
      // Tool gates (core/toolGates.ts): a subagent's calls are on its main session's turn.
      beforeTool: (t) => {
        const call = this.gateCall(s, t);
        return call ? core.o.gates!.runBefore(call) : Promise.resolve();
      },
      afterTool: (t) => {
        const call = this.gateCall(s, t);
        if (call) core.o.gates!.runAfter({ ...call, ok: t.ok, ...(t.afterOnly ? { afterOnly: true } : {}) });
      },
    };
  }

  /** A tool gate as modules get it: on the main session, unless nothing listens or it's provisional. */
  private gateCall(s: Session, t: ToolGate): GateCall | undefined {
    if (!this.core.o.gates || s.provisional) return undefined;
    const root = s.summary.parentSessionId ? this.rootOf(s) : s;
    if (!root || root.provisional) return undefined;
    return { ...t, sessionId: root.id, ...(root !== s ? { childSessionId: s.id } : {}), cwd: s.summary.projectPath, at: this.core.now() };
  }

  /** Saves which subagents run now under a main session, for the next start after a restart. */
  private noteSubagents(root: Session) {
    if (root.summary.parentSessionId || root.capabilities.persistent) return;
    const list = [...this.core.sessions.values()]
      .filter((c) => c !== root && c.childRunning && this.rootOf(c) === root)
      .map((c) => ({ title: c.summary.title || "Subagent", ...(c.summary.agentType ? { agentType: c.summary.agentType } : {}) }));
    const had = this.core.o.prefs.get(root.id).liveSubagents;
    if (!list.length && !had) return;
    this.core.o.prefs.set(root.id, { liveSubagents: list.length ? list : undefined });
  }

  /** How many subagents still run with the main agent free (SPEC §6a): running ones only, counted afresh. */
  private countBackground(s: Session) {
    if (s.summary.parentSessionId) return;
    const free = s.state.status === "idle" || !!s.driver?.onlyBackground?.();
    let n = 0;
    if (free) for (const c of this.core.sessions.values()) if (c !== s && c.childRunning && this.rootOf(c) === s) n++;
    if (n === (s.state.backgroundSubagents ?? 0)) return;
    s.setState({ backgroundSubagents: n || undefined });
    this.core.touch(s);
  }

  private statusChanged(s: Session, before: LiveState["status"]) {
    this.countBackground(s);
    const bus = this.core.o.bus;
    const now = s.state.status;
    // Kept in runner.json, so a turn cut off by a restart is reported when the session reopens.
    // Not cleared while its subagents still run (busy): a restart must find them again (persistent harnesses rejoin).
    if (!s.provisional && !s.summary.parentSessionId && s.state.mode !== "terminal" && (now === "idle") !== (before === "idle") && !(now === "idle" && s.driver?.busy()))
    {
      this.core.o.prefs.set(s.id, { projectPath: s.summary.projectPath, running: now === "idle" ? undefined : true, ...(now === "idle" ? { continues: undefined } : {}) });
      // At once, not after the usual short delay: a crash right after a turn ends mustn't look mid-turn.
      this.core.o.prefs.flush();
    }
    if (now === "running" && before !== "running") {
      const emit = () => bus.emit("turnStarted", { sessionId: s.id, from: before });
      if (s.provisional) s.heldSideEffects.push(emit);
      else emit();
    }
    if (now === "idle") {
      if (s.deferTurnEnd || s.provisional) {
        // O5 + G3'': capture the full idle transition inputs at the moment it happens, replay after commit.
        const captured = this.captureIdle(s);
        s.deferredTurnEnds.push(() => this.replayIdle(s, captured));
        if (!s.provisional) this.core.touch(s, { updatedAt: this.core.now() });
        return;
      }
      this.replayIdle(s, this.captureIdle(s));
    }
    if (!s.provisional) this.core.touch(s, { updatedAt: this.core.now() });
  }

  private captureIdle(s: Session) {
    if (s.state.turnSettings && !s.driver?.busy() && !s.capabilities.persistent) s.setState({ turnSettings: undefined });
    const stopped = s.stopped;
    s.stopped = false;
    const { limitHit, lastSend, turnActed, rateHit } = s;
    const error = s.turnError ?? s.state.error;
    const provisionalRetry = !!s.sending && s.retry?.phase === "sending" && !lastSend;
    s.rateHit = undefined;
    s.limitHit = undefined;
    if (limitHit || !s.sending) s.lastSend = undefined;
    s.turnError = undefined;
    return { stopped, limitHit, lastSend, turnActed, rateHit, error, provisionalRetry };
  }

  private replayIdle(s: Session, c: ReturnType<LiveControl["captureIdle"]>) {
    const bus = this.core.o.bus;
    const { stopped, limitHit, lastSend, turnActed, rateHit, error, provisionalRetry } = c;
    const retry = !provisionalRetry && rateHit && !stopped && this.retries.recover(s, rateHit, lastSend, error ?? "Rate limited.");
    const recovering = provisionalRetry || retry === true;
    if (rateHit && !recovering && !stopped && lastSend) {
      const why = turnActed ? "Tools ran or a message was steered in this turn, so it wasn't resent automatically. Send a message to continue." : s.retry ? "Automatic rate limit retries stopped after reaching the attempt or time limit. Send a message to continue." : undefined;
      if (why) s.apply({ type: "msg", msg: notice(why, "warning") });
    }
    if (!recovering && s.retry && (!s.sending || lastSend)) this.retries.clear(s);
    const fallbackPending = !stopped && (limitHit || retry === "exhausted") && this.canAdvanceFallback(s, limitHit);
    bus.emit("turnEnded", { sessionId: s.id, error, ...(stopped ? { stopped } : {}), ...(recovering ? { recovering } : {}), ...(fallbackPending ? { fallbackPending: true } : {}) });
    if (fallbackPending) void this.advanceFallback(s, limitHit, lastSend, turnActed, false, false, error);
    this.scheduleIdle(s);
    void this.refreshTitle(s);
  }

  /** The harness names sessions itself (Claude writes a title after the first turn). */
  private async refreshTitle(s: Session) {
    if (s.summary.parentSessionId) return;
    const info = await this.core.adapter(s.summary.harness).sessionInfo(s.summary.nativeId, s.summary.projectPath).catch(() => undefined);
    if (info?.title && info.title !== s.summary.title) this.core.touch(s, { title: info.title });
  }

  /** A subagent started: it becomes a session of its own, live while it runs (SPEC §6a). */
  private child(parent: Session, start: SubagentStart): Sink {
    const id = makeId(parent.summary.harness, start.nativeId);
    let c = this.core.sessions.get(id);
    const now = this.core.now();
    if (!c) {
      c = new Session(
        {
          id,
          harness: parent.summary.harness,
          nativeId: start.nativeId,
          projectPath: parent.summary.projectPath,
          title: start.title || "Subagent",
          mode: "live",
          status: "running",
          updatedAt: now,
          parentSessionId: parent.id,
          parentToolId: start.parentToolId,
          ...(start.agentType ? { agentType: start.agentType } : {}),
        },
        { mode: "live", status: "running", requests: [], queue: [], model: parent.state.model, permissionMode: parent.state.permissionMode },
        parent.capabilities,
        this.core.out,
      );
      this.core.add(c);
    }
    const first: Msg[] = start.prompt ? [{ id: `${start.nativeId}:prompt`, role: "user", ts: now, parts: [{ type: "text", text: start.prompt }] }] : [];
    if (!c.transcript || c.transcript.length === 0) c.transcript = new Transcript(first);
    c.childRunning = true;
    // Kept here: a middle subagent can end, and leave memory, before one it spawned.
    c.rootId = parent.rootId ?? parent.id;
    // Started again (resumed): no longer one the plan limit stopped.
    if (this.limitStopped.has(c.rootId)) this.takeStopped(c.rootId, [{ childId: id }]);
    c.setState({ mode: "live", status: "running", billing: parent.state.billing });
    this.core.touch(c, { updatedAt: now });
    this.countBackground(this.rootOf(c) ?? parent);
    this.noteSubagents(this.rootOf(c) ?? parent);
    // The parent's tool card links to it.
    const at = parent.transcript?.findTool(start.parentToolId);
    if (at) parent.apply({ type: "tool", msgId: at.msg.id, toolId: start.parentToolId, patch: { childSessionId: id } });
    const child = c;
    const sink = this.sink(child, this.sourceOf(parent));
    return {
      ...sink,
      // A subagent's status follows its task, not turns.
      state: (patch) => {
        const { status: _, ...rest } = patch;
        if (Object.keys(rest).length) child.setState(rest);
      },
      ended: (how) => this.childEnded(child, how),
    };
  }

  /**
   * A background subagent of the main agent's that the plan limit stopped: the fallback's next
   * message (or the person's) tells the agent it can resume it (SPEC §10).
   */
  private noteLimitStopped(c: Session, how: SubagentEnd) {
    const parent = this.rootOf(c);
    if (!parent || parent === c || c.summary.parentSessionId !== parent.id || this.stopping) return;
    const list = (this.limitStopped.get(parent.id) ?? []).filter((a) => a.childId !== c.id);
    this.limitStopped.set(parent.id, [...list, { childId: c.id, title: c.summary.title || "Subagent", ...(c.summary.agentType ? { agentType: c.summary.agentType } : {}), resumeId: how.resumeId }]);
  }

  private childEnded(c: Session, how?: SubagentEnd) {
    // Ended already, then said to be the plan limit's (its reason came on a later event).
    if (!c.childRunning) return void (how?.planLimit && this.noteLimitStopped(c, how));
    c.childRunning = false;
    if (!this.stopping) this.desk.cancel((r, _chain, restored) => !restored && r.sessionId === c.id);
    c.setState({ mode: "stored", status: "idle" });
    this.core.touch(c, { updatedAt: this.core.now() });
    this.core.o.bus.emit("turnEnded", { sessionId: c.id });
    this.core.scheduleEvict(c);
    // The last subagent of a finished turn: nothing runs on the turn's settings any more.
    const parent = this.rootOf(c);
    if (parent && parent !== c) this.countBackground(parent);
    if (how?.planLimit) this.noteLimitStopped(c, how);
    // Not while the runner stops: the list is what the next start tells the agent it lost.
    if (parent && parent !== c && !this.stopping) this.noteSubagents(parent);
    // Only for a subagent that ended by itself: one ended because the runner stops (or the process
    // went away) may well go on in a harness that keeps it (persistent), and must be found again.
    if (parent && parent !== c && parent.driver && !this.stopping && parent.state.status === "idle" && !parent.driver.busy()) {
      // A harness that reports what still runs (persistent) says so itself.
      if (parent.state.turnSettings && !parent.capabilities.persistent) parent.setState({ turnSettings: undefined });
      this.core.o.prefs.set(parent.id, { running: undefined });
    }
  }
}

/** A promise that fails with `what` when it takes longer than `ms`. */
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, rej) => (t = setTimeout(() => rej(new Error(what)), ms)))]).finally(() => clearTimeout(t));
}

/** A folder's real path (symlinks resolved), or the path itself when it isn't there. */
function realOf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** One folder is the other or inside it, either way round. */
function overlaps(a: string, b: string): boolean {
  const under = (x: string, y: string) => x === y || x.startsWith(y.endsWith("/") ? y : `${y}/`);
  return under(a, b) || under(b, a);
}
