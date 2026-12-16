// One session as the core holds it: its summary, live state, transcript and event numbering
// (SPEC §4, §5). It doesn't decide anything: the registry and the live module drive it, and
// every change goes out through `emit` with the next seq.

import type { HarnessCapabilities, LiveState, Msg, SessionEvent, SessionSnapshot, SessionSummary } from "../../../shared/transcript";
import type { Attachment } from "../../../shared/attachments";
import type { Driver, StartOpts, TranscriptEvent } from "./adapter";
import type { OverlayNotice } from "./notices";
import { capState } from "../../../shared/limits";
import { repeatsError } from "../../../shared/notices";
import { Transcript } from "./transcript";
import { redactValue } from "../credentials";
import type { SavedRetry } from "./retryPolicy";

export type Emit = (sessionId: string, seq: number, event: SessionEvent) => void;

export interface ProvisionalHop {
  hopId: symbol;
  abort: (reason?: "cancelled" | "permission") => void;
  driver?: Driver;
  successor?: Session;
}

export interface FallbackCarrySnapshot {
  chain: NonNullable<LiveState["fallbackChain"]>;
  index: number;
  before: {
    active?: number;
    nextSource?: string;
    nextFallbackSettings?: StartOpts;
    nextModel?: string;
    nextBilling?: LiveState["nextBilling"];
    nextDeployment?: string;
    lastKey?: LiveState["lastKey"];
    sourceSwitchFailed?: boolean;
  };
  written: {
    active?: number;
    nextSource?: string;
    nextFallbackSettings?: StartOpts;
    nextModel?: string;
    nextBilling?: LiveState["nextBilling"];
    nextDeployment?: string;
    lastKey?: LiveState["lastKey"];
    sourceSwitchFailed?: boolean;
  };
}

export class Session {
  retry?: SavedRetry;
  retryTimer?: ReturnType<typeof setTimeout>;
  rateHit?: { retryAt?: number };
  retrySuppressed = false;
  readonly id: string;
  summary: SessionSummary;
  state: LiveState;
  /** null until the transcript is read (stored sessions load on first subscribe) */
  transcript: Transcript | null = null;
  seq: number;
  driver?: Driver;
  /** Revision captured at process start; contains no secret. */
  credentialRevision?: string;
  /** starting or resuming the driver */
  starting?: Promise<Driver>;
  /** things on their way to holding it (core.pin): it stays in memory until they get there */
  pins = 0;
  /** stops tailing the store (stored mode, while watched) */
  unwatch?: () => void;
  /** loading the transcript */
  loading?: Promise<Transcript>;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** the send whose message has been handed to the harness (its turn has started) */
  sentOut?: object;
  /** setting changes, one at a time (each waits for the harness to take it) */
  settingChain?: Promise<unknown>;
  /** settings Tether rolled back because the harness didn't take them in time: a late report says so */
  rolledBack?: StartOpts;
  /** the settings the harness last reported (capabilities.persistent): what a failed change goes back to */
  confirmed?: StartOpts;
  /** a subagent that is still running in its parent's process */
  childRunning = false;
  /** a subagent: the main session it runs under (nested ones too), which has the driver */
  rootId?: string;
  /** a new session that hasn't had a message yet: nothing of it is in any store */
  fresh = false;
  /** fresh was cleared because its id turned out taken (a store with only local commands): whether it ever started is still to be read when its TUI goes */
  freshTaken = false;
  /** a fresh session opened again after it left memory, or whose start failed: its id may need settling first (live.ts current) */
  rebuilt = false;
  /** a rebuilt session that got a new id: what's sent here goes there (Adapter.renew) */
  movedTo?: string;
  /** a source change on its way with this session's next message (live.ts carry) */
  carrying = false;
  /** getting that new id */
  renewing?: Promise<Session>;
  /** the send that is starting the harness or handing it the message (a token per send) */
  sending?: object;
  /** The message that started the turn, for a safe resend after throttling or plan exhaustion. */
  lastSend?: { text: string; attachments: Attachment[]; tether?: boolean };
  /** the browser's id for the message being sent: the next message of the person's gets it (Msg.clientId) */
  clientId?: string;
  /** this turn ran a tool or took a steer: resending it could repeat them */
  turnActed = false;
  /** this turn hit the plan's limit */
  limitHit?: { resetsAt?: number };
  /** the send Stop cancelled before its message went out */
  cancelSend?: object;
  /** the person stopped the running turn (its turnEnded says so) */
  stopped = false;
  /** the running turn's error, as the harness reported it (for turnEnded) */
  turnError?: string;
  /** `!` commands running in its folder (core/shellRuns.ts): it stays in memory meanwhile */
  shellsRunning = 0;
  /** In-flight provisional fallback hop (R1''', R1'''', R6). */
  provisionalHop?: ProvisionalHop;
  /** Snapshot for a deferred no-resend fallback carry so next-message failure restores & backs off (O2'). */
  fallbackCarrySnapshot?: FallbackCarrySnapshot;
  /** Provisional successor session: global side effects are held until replacement commit (G3''). */
  provisional = false;
  /** In-memory queue gate held on both original and successor across commit/handOver (Q1'). */
  handoffGate = false;
  /** Held global side effects while provisional (replayed or dropped at commit/discard, G3''). */
  heldSideEffects: (() => void)[] = [];
  /** Defer idle/limit processing on a provisional successor until replaceWith transfers fallback state. */
  deferTurnEnd = false;
  deferredTurnEnds: (() => void)[] = [];
  /**
   * Messages only Tether has (its notices: denials, errors, a turn cut off; ids "n-…"), each
   * after the message it followed. The store doesn't have them, so they're laid over every
   * transcript read from it instead of being diffed away.
   */
  overlay: OverlayNotice[] = [];
  /** a notice joined the overlay (the core keeps them in notices.json) */
  noticeAdded?: (n: OverlayNotice) => void;

  constructor(
    summary: SessionSummary,
    state: LiveState,
    readonly capabilities: HarnessCapabilities,
    private out: Emit,
    seq = 0,
  ) {
    this.id = summary.id;
    this.summary = summary;
    this.state = state;
    this.seq = seq;
  }

  get live() {
    return this.state.mode === "live";
  }

  /** Numbers an event and sends it on. */
  emit(event: SessionEvent) {
    this.out(this.id, ++this.seq, event);
  }

  /** Applies a transcript event (when the transcript is loaded) and sends it on. */
  apply(e: TranscriptEvent): SessionEvent | null {
    e = redactValue(e);
    if (!this.transcript) {
      // Not loaded (nobody has opened it): the store has it when someone does.
      return null;
    }
    // The same error again, right after itself: one row is enough (a send's failure says so elsewhere).
    if (e.type === "msg" && !this.transcript.get(e.msg.id) && repeatsError(this.transcript.messages.at(-1), e.msg)) return null;
    // The person's message for a send from a browser: tagged so its optimistic copy gives way.
    if (this.clientId && e.type === "msg" && e.msg.role === "user" && !e.msg.clientId && !e.msg.origin && !e.msg.shell && !e.msg.relay && !e.msg.tetherCommand && !this.transcript.get(e.msg.id)) {
      e = { ...e, msg: { ...e.msg, clientId: this.clientId } };
      this.clientId = undefined;
    }
    // A notice is anchored to the message before it that the store has: not to another notice of
    // Tether's, which no store read has, so it would be pruned.
    const last = this.transcript.messages.findLast((m) => !isTetherNotice(m))?.id;
    const out = this.transcript.apply(e);
    if (out?.type === "msg" && out.isNew && isTetherNotice(out.msg)) {
      // A command Tether answered, and its answer, before anything the store has: at the top, in order.
      const top = !last && (!!out.msg.tetherCommand || !!out.msg.answers);
      // (A browser's clientId only means something while the runner holds the message in memory.)
      const { clientId: _c, ...kept } = out.msg;
      const n: OverlayNotice = { msg: kept, ...(top ? { first: true } : { after: last }) };
      this.overlay.push(n);
      this.noticeAdded?.(n);
    }
    if (out) this.emit(out);
    return out;
  }

  /** Patches live state; only real changes go out. */
  setState(patch: Partial<LiveState>): Partial<LiveState> | null {
    // Who asked for continuedIn goes with it: one set without it (the TUI's /clear) is for every view.
    if ("continuedIn" in patch && !("continuedBy" in patch)) patch = { ...patch, continuedBy: undefined };
    patch = redactValue(patch);
    const changed: Partial<LiveState> = {};
    for (const [k, v] of Object.entries(patch) as [keyof LiveState, unknown][]) {
      if (JSON.stringify(this.state[k]) === JSON.stringify(v)) continue;
      (changed as any)[k] = v;
    }
    if (!Object.keys(changed).length) return null;
    this.state = { ...this.state, ...changed };
    for (const k of Object.keys(changed) as (keyof LiveState)[]) if (this.state[k] === undefined) delete this.state[k];
    // undefined doesn't survive JSON: a cleared field travels as null and the browser drops it.
    const wire = Object.fromEntries(Object.entries(changed).map(([k, v]) => [k, v === undefined ? null : v]));
    this.emit({ type: "state", state: wire as Partial<LiveState> });
    return changed;
  }

  snapshot(limit: number): SessionSnapshot {
    const page = this.transcript ? this.transcript.newest(limit) : { messages: [] as Msg[], hasOlder: false };
    return { session: this.summary, capabilities: this.capabilities, messages: page.messages, hasOlder: page.hasOlder, state: capState(this.state), seq: this.seq };
  }
}

/** A message only Tether has (not in the harness's store): its notices, `!` command cards, and the commands it answered itself. */
export const isTetherNotice = (m: Msg) => m.id.startsWith("n-") && (m.role === "notice" || !!m.shell || !!m.tetherCommand);

