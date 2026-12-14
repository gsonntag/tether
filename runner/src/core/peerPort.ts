// The runner's end of peer links (shared/peerLink.ts): which of the person's other runners the
// server says this one can reach (on connect and whenever it changes), requests to them with
// their answers, and requests from them for the peers module to answer.

import type { RunnerToServer } from "../../../shared/protocol";
import type { PeerLinkFrame, PeerLinkOp, PeerRunner } from "../../../shared/peerLink";

type Handler = (from: PeerRunner, op: PeerLinkOp, args: Record<string, unknown>) => Promise<unknown>;

export class PeerPort {
  /** the person's other runners, as the server last said (none while disconnected) */
  runners: PeerRunner[] = [];
  private pending = new Map<string, { to: string; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private handler?: Handler;
  private seq = 0;

  constructor(private sendFrame: (m: RunnerToServer) => boolean) {}

  /** The server named the runners this one can reach (or none: disconnected). */
  gotRunners(list: PeerRunner[]) {
    this.runners = list;
    // A runner gone from the list won't answer: what waits on it ends now.
    for (const [rid, p] of [...this.pending]) if (!list.some((r) => r.id === p.to)) this.settle(rid, new Error("That computer disconnected."));
  }

  /** What answers other runners' requests (the peers module). */
  onRequest(h: Handler): () => void {
    this.handler = h;
    return () => {
      if (this.handler === h) this.handler = undefined;
    };
  }

  /** A runner by its id or its name (case aside), if it is reachable now. */
  find(name: string): PeerRunner | undefined {
    const n = name.trim().toLowerCase();
    return this.runners.find((r) => r.id.toLowerCase() === n) ?? (this.runners.filter((r) => r.name.toLowerCase() === n).length === 1 ? this.runners.find((r) => r.name.toLowerCase() === n) : undefined);
  }

  /** Asks runner `to`; rejects when it can't be sent, the other runner says no, or `ms` pass. */
  request(to: string, op: PeerLinkOp, args: Record<string, unknown>, ms: number): Promise<unknown> {
    const rid = `p${++this.seq}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.settle(rid, new Error("The other computer didn't answer in time.")), ms);
      this.pending.set(rid, { to, resolve, reject, timer });
      if (!this.sendFrame({ t: "peer", to, m: { k: "req", rid, op, args } })) this.settle(rid, new Error("This computer isn't connected to Tether right now."));
    });
  }

  gotFrame(from: string, m: PeerLinkFrame) {
    if (m.k === "res") {
      const p = this.pending.get(m.rid);
      if (!p || p.to !== from) return;
      return m.ok ? this.settle(m.rid, undefined, m.data) : this.settle(m.rid, new Error(m.error || "The other computer refused."));
    }
    const who = this.runners.find((r) => r.id === from) ?? { id: from, name: from };
    const reply = (r: { ok: true; data: unknown } | { ok: false; error: string }) => void this.sendFrame({ t: "peer", to: from, m: { k: "res", rid: m.rid, ...r } });
    if (!this.handler) return reply({ ok: false, error: "Sessions on that computer can't be reached from other computers." });
    this.handler(who, m.op, m.args).then(
      (data) => reply({ ok: true, data: data ?? null }),
      (e) => reply({ ok: false, error: String(e?.message ?? e).slice(0, 2000) }),
    );
  }

  private settle(rid: string, err?: Error, data?: unknown) {
    const p = this.pending.get(rid);
    if (!p) return;
    this.pending.delete(rid);
    clearTimeout(p.timer);
    if (err) p.reject(err);
    else p.resolve(data);
  }
}
