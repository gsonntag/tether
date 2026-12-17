// Starts that agents on the person's other computers ask for (SPEC §9a, tether_start with
// `computer`) on a runner set to "Start sessions here, ask me first": each waits here for the
// person's yes or no, shown through the runner's hello (RunnerInfo.peerStarts) to every server it
// serves (each shows it to the runner's owners only: the Mac's window, the web app), and as a
// notification. Any of them may answer (`answerPeerStart`, owners only there); the first answer
// wins and the request leaves every server's list at once, so a second answer finds nothing. No
// answer within APPROVAL_MS is a no.
//
// Limits per computer asking: PENDING_PER_SOURCE waiting at once and ASKS_PER_SOURCE in RATE_MS
// (asked, whatever the answer, failed ones too), and PENDING_MAX waiting and ASKS_ALL asked in
// RATE_MS for all, so an agent can't bury the person in prompts. A computer is its token's
// namespace: a token named N may connect as N and as any `N:<x>` (server/src/runnerIds.ts), and
// those are all one computer here. A computer known by other ids on other servers (a cloud
// upstream's runnerId) can't be told apart from another computer: the limits for all bound it.

import { randomBytes } from "node:crypto";
import { PEER_START_PROMPT_MAX, type PeerStartRequest } from "../../../../shared/peerLink";

export const APPROVAL_MS = 10 * 60_000;
export const PENDING_PER_SOURCE = 2;
export const PENDING_MAX = 6;
export const ASKS_PER_SOURCE = 4;
export const RATE_MS = 10 * 60_000;
/** Asks from all computers in RATE_MS: what one computer under several ids (one per server) can reach at most. */
export const ASKS_ALL = 12;
/** How much of the first message the prompt carries: the person sees all of what they approve, so a longer one is refused. */
export const PROMPT_MAX = PEER_START_PROMPT_MAX;

/** The computer a runner id belongs to: its token's namespace. */
export const computerOf = (runnerId: string) => runnerId.split(":")[0]!;

export type Decision = "approved" | "declined" | "expired" | "cancelled";

interface Waiting {
  req: PeerStartRequest;
  /** the server it came through: the asker's answer goes back that way, so it is withdrawn when the asker leaves it (prune) */
  upstream: string;
  /** what the asker calls it, so it can take it back (cancelStart) */
  ticket: string;
  done: (d: Decision) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class StartApprovals {
  private waiting = new Map<string, Waiting>();
  /** when each computer asked, within RATE_MS */
  private asked = new Map<string, number[]>();
  /** slots reserve() holds per computer, not yet asked */
  private held = new Map<string, number>();
  /** `<runner>\n<ticket>` taken back after the answer */
  private late = new Set<string>();
  /** how requests no longer waiting ended, so a second answer (from another server) says why it came too late */
  private ended = new Map<string, Decision>();
  private seq = 0;

  constructor(
    private o: {
      /** the list changed: say hello again */
      changed: () => void;
      /** tell the person (a notification) */
      notify?: (upstream: string, req: PeerStartRequest) => void;
      now?: () => number;
      ms?: number;
    },
  ) {}

  private now() {
    return (this.o.now ?? Date.now)();
  }

  /**
   * Computer `runner` would ask: why it can't now, or a slot held for it at once (counted as waiting
   * and as asked, before anything waits, so requests side by side can't all pass). ask() fills the
   * slot; release() gives it back when nothing was put before the person.
   */
  reserve(runnerId: string): { why: string } | { release: () => void } {
    const runner = computerOf(runnerId);
    const now = this.now();
    // Old entries go, so the map stays as small as the computers asking lately.
    for (const [k, times] of this.asked) if (!times.some((t) => now - t < RATE_MS)) this.asked.delete(k);
    const recent = (this.asked.get(runner) ?? []).filter((t) => now - t < RATE_MS);
    const mine = [...this.waiting.values()].filter((w) => computerOf(w.req.fromRunner.id) === runner).length + (this.held.get(runner) ?? 0);
    const all = this.waiting.size + [...this.held.values()].reduce((a, b) => a + b, 0);
    if (mine >= PENDING_PER_SOURCE) return { why: `${mine} of your computer's requests to start a session here already wait for the person (at most ${PENDING_PER_SOURCE}). Wait for their answer.` };
    if (all >= PENDING_MAX) return { why: `${all} requests to start sessions here already wait for the person. Try again later.` };
    const everyone = [...this.asked.values()].reduce((n, times) => n + times.filter((t) => now - t < RATE_MS).length, 0);
    if (everyone >= ASKS_ALL) return { why: `The person was asked to start ${everyone} sessions here in the last ${RATE_MS / 60_000} minutes (at most ${ASKS_ALL} from all computers). Try again later, or ask the person.` };
    if (recent.length >= ASKS_PER_SOURCE) return { why: `Your computer asked to start ${recent.length} sessions here in the last ${RATE_MS / 60_000} minutes (at most ${ASKS_PER_SOURCE}). Try again later, or ask the person.` };
    this.held.set(runner, (this.held.get(runner) ?? 0) + 1);
    this.asked.set(runner, [...recent, now]);
    let done = false;
    return {
      release: () => {
        if (done) return;
        done = true;
        const n = (this.held.get(runner) ?? 1) - 1;
        if (n > 0) this.held.set(runner, n);
        else this.held.delete(runner);
        // The ask stays counted: probing this runner's folders with requests that fail is limited too.
      },
    };
  }

  /** Whether computer `runner` took back request `ticket` after it had been answered (cancelStart came late). */
  withdrawn(runner: string, ticket: string): boolean {
    return !!ticket && this.late.has(`${runner}\n${ticket}`);
  }

  /**
   * Puts a request before the person, in the slot reserve() held (it's filled now, not given back);
   * resolves with their answer, "expired" after APPROVAL_MS, or "cancelled" when the asker takes it back.
   */
  ask(req: Omit<PeerStartRequest, "id" | "at" | "expiresAt">, upstream: string, ticket: string): { id: string; decided: Promise<Decision> } {
    const at = this.now();
    const ms = this.o.ms ?? APPROVAL_MS;
    // Any server's owners may answer it by this id (answerPeerStart), and only they are shown it: unguessable.
    const id = `ps-${++this.seq}-${randomBytes(12).toString("base64url")}`;
    const full: PeerStartRequest = { ...req, id, at, expiresAt: at + ms };
    const computer = computerOf(req.fromRunner.id);
    const held = (this.held.get(computer) ?? 1) - 1;
    if (held > 0) this.held.set(computer, held);
    else this.held.delete(computer);
    const decided = new Promise<Decision>((resolve) => {
      const timer = setTimeout(() => this.settle(id, "expired"), ms);
      (timer as { unref?: () => void }).unref?.();
      this.waiting.set(id, { req: full, upstream, ticket, done: resolve, timer });
    });
    this.o.changed();
    this.o.notify?.(upstream, full);
    return { id, decided };
  }

  /**
   * The person's answer, from any server (each lets only the runner's owners send it). The first
   * answer settles it; any later one, from wherever, is refused.
   */
  answer(id: string, approve: boolean) {
    const w = this.waiting.get(id);
    if (!w) {
      const d = this.ended.get(id);
      if (d === "approved" || d === "declined") throw new Error(`That request was already ${d === "approved" ? "approved" : "declined"} (maybe in another window).`);
      throw new Error("That request isn't waiting any more: it was answered, withdrawn or timed out.");
    }
    this.settle(id, approve ? "approved" : "declined");
  }

  /** The asker (computer `runner`) took its request back; one already answered is remembered, so it isn't started after all. */
  cancel(runner: string, ticket: string) {
    if (!ticket) return;
    let found = false;
    for (const [id, w] of this.waiting)
      if (w.req.fromRunner.id === runner && w.ticket === ticket) {
        found = true;
        this.settle(id, "cancelled");
      }
    if (found) return;
    this.late.add(`${runner}\n${ticket}`);
    if (this.late.size > 200) this.late.delete(this.late.values().next().value!);
  }

  /** Withdraws what computers no longer reachable through the server they asked through asked for (`reachable(runner, upstream)`). */
  prune(reachable: (runner: string, upstream: string) => boolean) {
    for (const [id, w] of [...this.waiting]) if (!reachable(w.req.fromRunner.id, w.upstream)) this.settle(id, "cancelled");
  }

  /** What waits, for every server's windows (whichever server each came through). */
  list(): PeerStartRequest[] {
    return [...this.waiting.values()].map((w) => w.req);
  }

  /** Every request waiting (tests, shutdown). */
  get size() {
    return this.waiting.size;
  }

  /** Declines everything waiting (the module stops). */
  stop() {
    for (const id of [...this.waiting.keys()]) this.settle(id, "cancelled");
  }

  private settle(id: string, d: Decision) {
    const w = this.waiting.get(id);
    if (!w) return;
    this.waiting.delete(id);
    clearTimeout(w.timer);
    this.ended.set(id, d);
    if (this.ended.size > 200) this.ended.delete(this.ended.keys().next().value!);
    w.done(d);
    this.o.changed();
  }
}
