// A sink for adapter tests: keeps a transcript as the core would, the states it was told, the
// requests it was asked, and the subagent sinks it opened.

import type { LiveState } from "../../../../shared/transcript";
import type { Decision, RequestAsk, Sink, SubagentStart } from "../../core/adapter";
import { Transcript } from "../../core/transcript";
import type { ToolGate } from "../../core/toolGates";

export class TestSink implements Sink {
  plan?: Sink["plan"];
  t = new Transcript();
  states: Partial<LiveState>[] = [];
  asks: { ask: RequestAsk; signal?: AbortSignal; resolve: (d: Decision) => void }[] = [];
  children = new Map<string, TestSink>();
  starts: SubagentStart[] = [];
  endedCount = 0;
  relays: string[] = [];
  rateLimits: { retryAt?: number }[] = [];
  /** tool gates (core/toolGates.ts) as the driver reported them */
  befores: ToolGate[] = [];
  afters: (ToolGate & { ok: boolean; afterOnly?: boolean })[] = [];
  /** what beforeTool waits on (tests hold calls with it) */
  gateWait?: Promise<void>;

  async beforeTool(t: ToolGate) {
    this.befores.push(t);
    await this.gateWait;
  }
  afterTool(t: ToolGate & { ok: boolean; afterOnly?: boolean }) {
    this.afters.push(t);
  }

  event(e: Parameters<Sink["event"]>[0]) {
    this.t.apply(e);
  }
  message(id: string) {
    return this.t.get(id);
  }
  relayed(nativeId: string) {
    this.relays.push(nativeId);
  }
  state(patch: Partial<LiveState>) {
    this.states.push(patch);
  }
  /** the last state patch that set `key` */
  lastWith(key: string) {
    return this.states.filter((s) => key in s).at(-1);
  }
  get status() {
    return this.states.filter((s) => s.status).at(-1)?.status;
  }
  request(ask: RequestAsk, signal?: AbortSignal): Promise<Decision> {
    return new Promise((resolve) => {
      this.asks.push({ ask, signal, resolve });
      signal?.addEventListener("abort", () => resolve({ allow: false, reason: "aborted" }));
    });
  }
  /** whether the spawn's tool card was in the transcript when each subagent opened (the core links it) */
  cardFirst: boolean[] = [];
  subagent(s: SubagentStart): Sink {
    this.starts.push(s);
    this.cardFirst.push(!!this.t.findTool(s.parentToolId));
    let c = this.children.get(s.nativeId);
    if (!c) this.children.set(s.nativeId, (c = new TestSink()));
    return c;
  }
  ended() {
    this.endedCount++;
  }
  rateLimited(hit: { retryAt?: number }) {
    this.rateLimits.push(hit);
  }
}

/** A recorded daemon stream: one JSON message per line. */
export async function frames(name: string): Promise<any[]> {
  const text = await Bun.file(new URL(`./fixtures/${name}`, import.meta.url)).text();
  return text
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

export async function fixture(name: string): Promise<any> {
  return Bun.file(new URL(`./fixtures/${name}`, import.meta.url)).json();
}

/** A message without what live and stored legitimately differ in (time, streaming). */
export const comparable = (m: any) => {
  const { ts: _t, streaming: _s, ...rest } = m;
  return rest;
};
