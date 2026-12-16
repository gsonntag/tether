// stopAll and resumeAll (docs/notes/desktop-plan.md, PR 1): the desktop app's "Stop sessions and
// quit". In this order:
//
// 1. The whole runner is paused first (runner.json `paused: "stopped"`, saved at once), so nothing
//    new starts while the rest happens: every path that starts a turn checks it (live.ts
//    `pausedAll`: sendNow before its claim and again right before the harness gets the message,
//    steer and relays, fallback hops, the queue, retries, continuing after a restart). What is
//    sent meanwhile waits in its queue.
// 2. Sends already past the first check settle: each either reaches the harness (and is
//    interrupted next) or meets the second check and doesn't go. Steers and relays are checked in
//    the same step as they are handed to the harness (live.ts steerOut); ones handed over settle.
// 3. Every session running a turn is interrupted (live.interrupt: it holds the session's queue
//    and clears `running`, so a restart continues nothing). Every working session has its
//    background work stopped (Stop leaves background subagents and shells running on purpose) and
//    its `!` commands stopped. A handoff TUI (Claude Code, Antigravity) is quit with terminal mode's
//    own quit sequence. A shared terminal's session with no driver attached (Codex, OpenCode) is
//    interrupted on its own server.
// 4. It waits until every session is idle (up to 15 s, stopping stragglers again now and then),
//    and answers which stopped and which it couldn't confirm idle. Sessions are stopped together,
//    and a harness whose interrupt never answers is reported ("didn't answer the interrupt"), not
//    waited for. A resumeAll meanwhile ends it early: every stop action checks the pause right
//    before it acts, so none runs after the resume, and the answer says `cancelled: "resumed"`.
//    A TUI quit already under way (terminal/control.ts quit) finishes even if a resume arrives.
//
// Only resumeAll clears the pause (the desktop app calls it when it launches); a send in some
// session never does, nor does a restart. Sessions' own held queues stay held until each is resumed.

import { AGENT_NAMES } from "../../../shared/transcript";
import type { StopAllResult } from "../../../shared/protocol";
import type { LiveControl } from "./live";
import type { Session } from "./session";
import type { SessionCore } from "./sessions";
import type { ShellRuns } from "./shellRuns";

export interface StopAllDeps {
  core: SessionCore;
  live: LiveControl;
  shellRuns?: ShellRuns;
  /** terminal mode (handoff TUIs are quit through it) */
  terminal?: { end(sessionId: string): Promise<void> };
  /** the pause changed: tell the app (a hello) */
  onPause?: () => void;
  log?: (line: string) => void;
  /** how long it waits for every session to be idle */
  waitMs?: number;
  /** how long sends on their way get to reach the harness or be refused */
  settleMs?: number;
  pollMs?: number;
  /** stragglers are stopped again this often */
  againMs?: number;
}

export const STOP_ALL_WAIT_MS = 15_000;

const title = (s: Session) => s.summary.title || AGENT_NAMES[s.summary.harness];
/** A send that has passed the pause check but isn't with the harness yet. */
const onItsWay = (s: Session) => !!s.sending && s.sentOut !== s.sending;
/** Anything running for the session: a turn, a send, background work, `!` commands, a TUI that isn't idle. */
export function working(s: Session): boolean {
  return s.state.status !== "idle" || !!s.sending || s.shellsRunning > 0 || !!s.state.backgroundSubagents || !!s.driver?.busy?.();
}

const mains = (core: SessionCore) => [...core.sessions.values()].filter((s) => !s.summary.parentSessionId);
const message = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 300);

const running = new WeakMap<SessionCore, Promise<StopAllResult>>();

/**
 * stopAll (see the top). Two at once share one run, unless a resumeAll ended the one under way
 * (it may not have noticed yet): then a new run starts once that one is done, pausing again.
 */
export function stopAll(d: StopAllDeps): Promise<StopAllResult> {
  const prev = running.get(d.core);
  if (prev && d.core.o.prefs.paused() === "stopped") return prev;
  const p: Promise<StopAllResult> = (prev ? prev.catch(() => {}).then(() => run(d)) : run(d)).finally(() => {
    if (running.get(d.core) === p) running.delete(d.core);
  });
  running.set(d.core, p);
  return p;
}

async function run(d: StopAllDeps): Promise<StopAllResult> {
  const log = d.log ?? (() => {});
  const poll = d.pollMs ?? 100;
  const t0 = Date.now();
  const deadline = t0 + (d.waitMs ?? STOP_ALL_WAIT_MS);
  // 1. Paused before anything else, and saved.
  d.core.o.prefs.setPaused("stopped");
  d.onPause?.();
  log("stopAll: the runner is paused; stopping every session");
  // 2. Sends on their way settle (each reaches the harness or meets the second check).
  const settleUntil = Math.min(deadline, t0 + (d.settleMs ?? 5_000));
  /** resumeAll meanwhile: nothing more is stopped, from the next step on (each checks right before it acts) */
  const stillPaused = () => d.core.o.prefs.paused() === "stopped";
  // Steers and relays already handed over settle too: interrupted after they land, not racing them.
  while (stillPaused() && (mains(d.core).some(onItsWay) || d.live.steersInFlight() > 0) && Date.now() < settleUntil) await Bun.sleep(poll);
  // 3. Stop what runs: every session at once, none waited on past the deadline (a harness whose
  // interrupt never answers is reported, not waited for).
  const touched = new Map<string, Session>();
  const problems = new Map<string, string>();
  /** a stop still under way, by session: a straggler isn't asked again until its last one ends */
  const pending = new Map<string, Promise<void>>();
  const stopOne = async (s: Session) => {
    const errors: string[] = [];
    // Each stop action checks the pause right before it acts: after a resumeAll none runs.
    const step = async (f: () => unknown) => {
      if (!stillPaused()) return;
      try {
        await f();
      } catch (e) {
        errors.push(message(e));
      }
    };
    // Its `!` commands, whatever else it is doing.
    await step(() => d.shellRuns?.stopSession(s.id));
    if (s.state.mode === "terminal") {
      // A handoff TUI drives (Claude Code, Antigravity): quit it as Back to Tether does.
      if (d.terminal) await step(() => d.terminal!.end(s.id));
      else if (stillPaused()) errors.push("its terminal can't be reached");
    } else {
      // A shared terminal's TUI may be running a turn with no driver of Tether's attached.
      const adapter = d.core.adapter(s.summary.harness);
      if (!s.driver && s.state.terminal && adapter.interruptDetached) await step(() => adapter.interruptDetached!(s.summary.nativeId, s.summary.projectPath));
      // Only a turn (or a send) is interrupted: Stop holds the session's queue, which a session that
      // was only running background work or `!` commands keeps as it was.
      if (s.state.status !== "idle" || s.sending) await step(() => d.live.interrupt(s.id, { whilePaused: true }));
    }
    // Background work Stop leaves running (subagents, background shells).
    await step(() => d.live.stopBackground(s.id));
    if (errors.length) problems.set(s.id, errors.join("; "));
    else problems.delete(s.id);
  };
  const busy = (s: Session) => working(s) || (s.state.mode === "terminal" && s.state.status !== "idle");
  /** Stops these sessions together; resolves by the deadline even if a stop never does. */
  const stopEach = async (list: Session[]) => {
    const started: Promise<void>[] = [];
    for (const s of list) {
      touched.set(s.id, s);
      if (pending.has(s.id) || !stillPaused()) continue;
      const p = stopOne(s).finally(() => pending.delete(s.id));
      pending.set(s.id, p);
      started.push(p);
    }
    const left = deadline - Date.now();
    if (!started.length || left <= 0) return;
    // Whichever comes first: the stops end, the deadline, or a resumeAll. The timers are cleared so
    // nothing lingers once it's decided.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watch: ReturnType<typeof setInterval> | undefined;
    await Promise.race([
      Promise.allSettled(started),
      new Promise<void>((res) => {
        timer = setTimeout(res, left);
        watch = setInterval(() => !stillPaused() && res(), poll);
      }),
    ]);
    clearTimeout(timer);
    clearInterval(watch);
  };
  if (stillPaused()) await stopEach(mains(d.core).filter(busy));
  // 4. Wait until every session is idle; stop stragglers (and any that started meanwhile) again.
  let againAt = Date.now() + (d.againMs ?? 2_000);
  for (;;) {
    const left = mains(d.core).filter(busy);
    if (!left.length || Date.now() >= deadline || !stillPaused()) break;
    if (Date.now() >= againAt) {
      await stopEach(left);
      againAt = Date.now() + (d.againMs ?? 2_000);
    }
    await Bun.sleep(poll);
  }
  const resumed = !stillPaused();
  // A stop still under way at the deadline: its harness didn't answer the interrupt.
  if (!resumed) for (const id of pending.keys()) if (!problems.has(id)) problems.set(id, "didn't answer the interrupt");
  const result: StopAllResult = { stopped: [], notStopped: [], ...(resumed ? { cancelled: "resumed" as const } : {}) };
  for (const s of touched.values()) {
    if (!busy(s)) result.stopped.push({ id: s.id, title: title(s) });
    else result.notStopped.push({ id: s.id, title: title(s), why: resumed ? "resumeAll came first; it wasn't stopped" : (problems.get(s.id) ?? `still working after ${Math.round((Date.now() - t0) / 1000)} s`) });
  }
  if (resumed) log("stopAll: a resumeAll came first; nothing more was stopped");
  log(`stopAll: ${result.stopped.length} stopped${result.notStopped.length ? `, ${result.notStopped.length} not confirmed idle: ${result.notStopped.map((x) => x.id).join(", ")}` : ""}`);
  return result;
}

/**
 * Ends the pause. What waits in queues goes on as it would have; scheduled messages that came due
 * during the pause wait for you (held as after a Stop) rather than all going at once.
 */
export async function resumeAll(d: Pick<StopAllDeps, "core" | "live" | "onPause" | "log">): Promise<{ paused: false }> {
  const was = d.core.o.prefs.paused();
  d.core.o.prefs.setPaused(undefined);
  d.onPause?.();
  if (!was) return { paused: false };
  // A stopAll still running sees this and interrupts nothing more.
  d.log?.("resumeAll: the runner isn't paused any more");
  const ids = new Set([...d.core.o.prefs.queued(), ...[...d.core.sessions.values()].filter((s) => s.state.queue.length).map((s) => s.id)]);
  for (const id of ids) {
    const s = d.core.sessions.get(id) ?? (await d.core.open(id).catch(() => undefined));
    if (!s) continue;
    d.live.queue.holdDueAfterPause(s);
    d.live.queue.later(s.id);
  }
  return { paused: false };
}
