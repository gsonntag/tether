// Starts that agents on the person's other computers ask for (SPEC §9a, tether_start with
// `computer`) on a runner set to "Start sessions here, ask me first": each waits here for the
// person's yes or no in the Mac app, shown through the runner's hello (RunnerInfo.peerStarts) to
// the one server it came through, and as a notification. No answer within APPROVAL_MS is a no.
//
// Limits per computer asking: PENDING_PER_SOURCE waiting at once and ASKS_PER_SOURCE in RATE_MS
// (asked, whatever the answer), and PENDING_MAX for all, so an agent can't bury the person in
// prompts.

import { PEER_START_PROMPT_MAX, type PeerStartRequest } from "../../../../shared/peerLink";

export const APPROVAL_MS = 10 * 60_000;
export const PENDING_PER_SOURCE = 2;
export const PENDING_MAX = 6;
export const ASKS_PER_SOURCE = 4;
export const RATE_MS = 10 * 60_000;
/** How much of the first message the prompt carries: the person sees all of what they approve, so a longer one is refused. */
export const PROMPT_MAX = PEER_START_PROMPT_MAX;

export type Decision = "approved" | "declined" | "expired" | "cancelled";

interface Waiting {
  req: PeerStartRequest;
  /** the server it came through: only that one shows it, and only that one's answer counts */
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

  /** Why computer `runner` can't ask now, or undefined. Counts nothing. */
  refusal(runner: string): string | undefined {
    const now = this.now();
    const recent = (this.asked.get(runner) ?? []).filter((t) => now - t < RATE_MS);
    this.asked.set(runner, recent);
    const mine = [...this.waiting.values()].filter((w) => w.req.fromRunner.id === runner).length;
    if (mine >= PENDING_PER_SOURCE) return `${mine} of your computer's requests to start a session here already wait for the person (at most ${PENDING_PER_SOURCE}). Wait for their answer.`;
    if (this.waiting.size >= PENDING_MAX) return `${this.waiting.size} requests to start sessions here already wait for the person. Try again later.`;
    if (recent.length >= ASKS_PER_SOURCE) return `Your computer asked to start ${recent.length} sessions here in the last ${RATE_MS / 60_000} minutes (at most ${ASKS_PER_SOURCE}). Try again later, or ask the person.`;
    return undefined;
  }

  /**
   * Puts a request before the person; resolves with their answer, "expired" after APPROVAL_MS, or
   * "cancelled" when the asker takes it back. Check refusal() first: this counts it.
   */
  ask(req: Omit<PeerStartRequest, "id" | "at" | "expiresAt">, upstream: string, ticket: string): { id: string; decided: Promise<Decision> } {
    const at = this.now();
    const ms = this.o.ms ?? APPROVAL_MS;
    const id = `ps-${++this.seq}-${Math.random().toString(36).slice(2, 10)}`;
    const full: PeerStartRequest = { ...req, id, at, expiresAt: at + ms };
    this.asked.set(req.fromRunner.id, [...(this.asked.get(req.fromRunner.id) ?? []), at]);
    const decided = new Promise<Decision>((resolve) => {
      const timer = setTimeout(() => this.settle(id, "expired"), ms);
      (timer as { unref?: () => void }).unref?.();
      this.waiting.set(id, { req: full, upstream, ticket, done: resolve, timer });
    });
    this.o.changed();
    this.o.notify?.(upstream, full);
    return { id, decided };
  }

  /** The person's answer, from server `upstream`: only the one the request came through may answer it. */
  answer(id: string, approve: boolean, upstream: string, any = false) {
    const w = this.waiting.get(id);
    if (!w) throw new Error("That request isn't waiting any more: it was answered, withdrawn or timed out.");
    if (!any && w.upstream !== upstream) throw new Error("That request came through another app: answer it there.");
    this.settle(id, approve ? "approved" : "declined");
  }

  /** The asker (computer `runner`) took its request back. */
  cancel(runner: string, ticket: string) {
    for (const [id, w] of this.waiting) if (w.req.fromRunner.id === runner && w.ticket === ticket) this.settle(id, "cancelled");
  }

  /** Withdraws what computers no longer reachable through the server they asked through asked for (`reachable(runner, upstream)`). */
  prune(reachable: (runner: string, upstream: string) => boolean) {
    for (const [id, w] of [...this.waiting]) if (!reachable(w.req.fromRunner.id, w.upstream)) this.settle(id, "cancelled");
  }

  /** What waits, for server `upstream`'s windows. */
  list(upstream: string): PeerStartRequest[] {
    return [...this.waiting.values()].filter((w) => w.upstream === upstream).map((w) => w.req);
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
    w.done(d);
    this.o.changed();
  }
}
