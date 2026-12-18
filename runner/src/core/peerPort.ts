// The runner's end of peer links (shared/peerLink.ts): which of the person's other runners each
// server says this one can reach (on connect and whenever it changes), requests to them with
// their answers, and requests from them for the peers module to answer.
//
// A runner serving several servers (upstreams.ts) keeps each server's list apart: a request goes
// through a server that lists its target, its answer counts only when it comes back that way, and a
// request from another runner is answered through the server it came through.

import type { RunnerToServer } from "../../../shared/protocol";
import type { PeerLinkFrame, PeerLinkOp, PeerRunner } from "../../../shared/peerLink";
import { PRIMARY } from "./upstreams";

/** `from`: the runner the server says sent it (its connection's id, bound to its token); `upstream`: the server it came through. */
type Handler = (from: PeerRunner, op: PeerLinkOp, args: Record<string, unknown>, upstream: string) => Promise<unknown>;

export class PeerPort {
  /** the person's other runners, per server, as each last said (none while it's disconnected) */
  private lists = new Map<string, PeerRunner[]>();
  private pending = new Map<string, { to: string; via: string; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private handler?: Handler;
  private seq = 0;

  constructor(private sendFrame: (upstream: string, m: RunnerToServer) => boolean) {}

  /** Every runner reachable now, through any server (the first server's entry for one listed twice). */
  get runners(): PeerRunner[] {
    const out = new Map<string, PeerRunner>();
    for (const list of this.lists.values()) for (const r of list) if (!out.has(r.id)) out.set(r.id, r);
    return [...out.values()];
  }

  private watchers = new Set<() => void>();

  /** Calls `f` whenever the runners reachable change; returns its removal. */
  onRunners(f: () => void): () => void {
    this.watchers.add(f);
    return () => void this.watchers.delete(f);
  }

  /** Server `upstream` named the runners this one can reach through it (or none: disconnected). */
  gotRunners(upstream: string, list: PeerRunner[]) {
    if (list.length) this.lists.set(upstream, list);
    else this.lists.delete(upstream);
    for (const f of this.watchers) f();
    // A runner gone from that server's list won't answer through it: what waits on it ends now.
    for (const [rid, p] of [...this.pending]) if (p.via === upstream && !list.some((r) => r.id === p.to)) this.settle(rid, new Error("That computer disconnected."));
  }

  /** What answers other runners' requests (the peers module). */
  onRequest(h: Handler): () => void {
    this.handler = h;
    return () => {
      if (this.handler === h) this.handler = undefined;
    };
  }

  /** Whether runner `id` is reachable through server `upstream` now. */
  reachableVia(id: string, upstream: string): boolean {
    return !!this.lists.get(upstream)?.some((r) => r.id === id);
  }

  /** A runner by its id or its name (case aside), if it is reachable now. */
  find(name: string): PeerRunner | undefined {
    const n = name.trim().toLowerCase();
    const runners = this.runners;
    return runners.find((r) => r.id.toLowerCase() === n) ?? (runners.filter((r) => r.name.toLowerCase() === n).length === 1 ? runners.find((r) => r.name.toLowerCase() === n) : undefined);
  }

  /**
   * Asks runner `to`; rejects when it can't be sent, the other runner says no, or `ms` pass. `args`
   * may be made for the server it goes through (`via`): what this runner calls itself in it must be
   * what that server stamps on the frame (a cloud upstream's own id, core/upstreams.ts). `through`:
   * that server, whatever the lists say now (taking back what was asked through it).
   */
  request(to: string, op: PeerLinkOp, args: Record<string, unknown> | ((via: string) => Record<string, unknown>), ms: number, through?: string): Promise<unknown> {
    const rid = `p${++this.seq}-${Math.random().toString(36).slice(2, 8)}`;
    // Through a server that lists it; none does: the primary, as a runner with one server always did.
    const via = through ?? [...this.lists].find(([, list]) => list.some((r) => r.id === to))?.[0] ?? PRIMARY;
    if (typeof args === "function") args = args(via);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.settle(rid, new Error("The other computer didn't answer in time.")), ms);
      this.pending.set(rid, { to, via, resolve, reject, timer });
      if (!this.sendFrame(via, { t: "peer", to, m: { k: "req", rid, op, args } })) this.settle(rid, new Error("This computer isn't connected to Tether right now."));
    });
  }

  /** A peer link frame from runner `from`, through server `upstream`. */
  gotFrame(upstream: string, from: string, m: PeerLinkFrame) {
    if (m.k === "res") {
      const p = this.pending.get(m.rid);
      if (!p || p.to !== from || p.via !== upstream) return;
      return m.ok ? this.settle(m.rid, undefined, m.data) : this.settle(m.rid, new Error(m.error || "The other computer refused."));
    }
    const who = this.lists.get(upstream)?.find((r) => r.id === from) ?? { id: from, name: from };
    const reply = (r: { ok: true; data: unknown } | { ok: false; error: string }) => void this.sendFrame(upstream, { t: "peer", to: from, m: { k: "res", rid: m.rid, ...r } });
    if (!this.handler) return reply({ ok: false, error: "Sessions on that computer can't be reached from other computers." });
    this.handler(who, m.op, m.args, upstream).then(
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
