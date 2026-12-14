// The fake harness for a real runner (TETHER_FAKE_HARNESS=1): the core tests' FakeAdapter under an
// existing harness id (Claude Code's by default, as scripts/limit-runner.ts does: a new HarnessId
// would break the web app's per-harness tables), with its sessions kept in a file under
// TETHER_DATA_DIR, so a restart finds what earlier turns said. Nothing real runs and nothing is
// called: the desktop app's smoke test, its quit dialog and PR 1's restart tests use it.
//
// What a message does depends on its words:
//   "slow"     the turn works for TETHER_FAKE_SLOW_MS (default 60 s), one line a second, until stopped
//   "fail"     the turn ends with an error
//   anything else: "Fake reply to: <text>" after TETHER_FAKE_DELAY_MS (default 200 ms)

import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HarnessId, Msg, Part, SessionSummary } from "../../../shared/transcript";
import type { Sink, StartOpts, TranscriptEvent } from "./adapter";
import { FAKE_CAPS, FakeAdapter, type FakeDriver, type Step } from "./fakeAdapter";

export interface FakeHarnessOptions {
  /** the harness id it stands in for (default "claude") */
  id?: HarnessId;
  /** where its sessions are kept (`<dir>/<id>.json`) */
  dir: string;
  delayMs?: number;
  slowMs?: number;
}

type Saved = Record<string, { summary: SessionSummary; msgs: Msg[] }>;

export class PersistentFakeAdapter extends FakeAdapter {
  readonly file: string;
  private readonly delayMs: number;
  private readonly slowMs: number;

  constructor(o: FakeHarnessOptions) {
    super(o.id ?? "claude");
    // Its own Stop: what it runs ends when interrupted. No terminal hooks (nothing real to hook).
    this.capabilities = { ...FAKE_CAPS, terminalHooks: false };
    this.file = join(o.dir, `${this.id}.json`);
    this.delayMs = o.delayMs ?? 200;
    this.slowMs = o.slowMs ?? 60_000;
    mkdirSync(o.dir, { recursive: true, mode: 0o700 });
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8")) as Saved;
      for (const [nativeId, v] of Object.entries(saved)) if (v?.summary && Array.isArray(v.msgs)) this.stored.set(nativeId, { summary: { ...v.summary, mode: "stored", status: "idle" }, msgs: v.msgs });
    } catch {}
    this.script = (text) => [this.turn(text)];
  }

  /** Written whole, then put in place, after every change: a restart reads what was said. */
  save() {
    const out: Saved = Object.fromEntries(this.stored);
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    renameSync(tmp, this.file);
    chmodSync(this.file, 0o600);
  }

  /** New sessions get ids no earlier run of the fake used (FakeAdapter counts from 1 each start). */
  override newId(projectPath?: string, opts?: StartOpts): string {
    this.newIds.push({ projectPath, opts });
    return `fake-${randomUUID().slice(0, 8)}`;
  }

  override async start(projectPath: string, nativeId: string, opts: StartOpts, sink: Sink) {
    return super.start(projectPath, nativeId, opts, this.recording(nativeId, projectPath, sink));
  }

  override async resume(nativeId: string, projectPath: string, opts: StartOpts, sink: Sink) {
    return super.resume(nativeId, projectPath, opts, this.recording(nativeId, projectPath, sink));
  }

  override async listProjects() {
    const by = new Map<string, number>();
    for (const { summary } of this.stored.values()) by.set(summary.projectPath, Math.max(by.get(summary.projectPath) ?? 0, summary.updatedAt));
    return [...by].map(([path, updatedAt]) => ({ path, name: path.split("/").filter(Boolean).pop() ?? path, harnesses: [this.id], updatedAt, sessions: [...this.stored.values()].filter((x) => x.summary.projectPath === path).length }));
  }

  /** The sink the core gave, with every message also written to the fake's store. */
  private recording(nativeId: string, projectPath: string, sink: Sink): Sink {
    const entry = () => {
      let e = this.stored.get(nativeId);
      if (!e) {
        e = { summary: { id: `${this.id}:${nativeId}`, harness: this.id, nativeId, projectPath, title: "", mode: "stored", status: "idle", updatedAt: Date.now() }, msgs: [] };
        this.stored.set(nativeId, e);
      }
      return e;
    };
    const record = (ev: TranscriptEvent) => {
      const e = entry();
      if (ev.type === "msg") {
        const i = e.msgs.findIndex((m) => m.id === ev.msg.id);
        const msg = structuredClone(ev.msg);
        if (i >= 0) e.msgs[i] = msg;
        else e.msgs.push(msg);
        if (!e.summary.title && msg.role === "user") e.summary.title = textOf(msg.parts).slice(0, 60);
      } else if (ev.type === "delta") {
        const m = e.msgs.find((x) => x.id === ev.msgId);
        const p = m?.parts[ev.part];
        if (p && p.type === "text") p.text += ev.text;
      } else if (ev.type === "tool") {
        const m = e.msgs.find((x) => x.id === ev.msgId);
        const p = m?.parts.find((x) => x.type === "tool" && x.id === ev.toolId);
        if (p) Object.assign(p, ev.patch);
      } else return;
      e.summary.updatedAt = Date.now();
      this.save();
    };
    return new Proxy(sink, {
      get(target, key, receiver) {
        if (key === "event") return (ev: TranscriptEvent) => (record(ev), target.event(ev));
        const v = Reflect.get(target, key, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  }

  /** One turn (see the top). It ends early when the driver is interrupted or closed. */
  private turn(text: string): Step {
    return async (sink, d: FakeDriver) => {
      const stoppedAt = d.interrupted;
      const stopped = () => d.interrupted !== stoppedAt || d.closed;
      const id = `a-${randomUUID().slice(0, 8)}`;
      if (/\bslow\b/i.test(text)) {
        sink.event({ type: "msg", msg: { id, role: "assistant", ts: Date.now(), parts: [{ type: "text", text: "Working slowly." }] } });
        const until = Date.now() + this.slowMs;
        let n = 0;
        let next = Date.now() + 1000;
        while (Date.now() < until && !stopped()) {
          // A Stop is seen within 50 ms; a line goes out each second.
          await Bun.sleep(Math.min(50, Math.max(0, until - Date.now())));
          if (stopped() || Date.now() < next) continue;
          next += 1000;
          sink.event({ type: "msg", msg: { id, role: "assistant", ts: Date.now(), parts: [{ type: "text", text: `Working slowly.${" Still working.".repeat(++n)}` }] } });
        }
        if (stopped()) return;
        sink.event({ type: "msg", msg: { id: `${id}-done`, role: "assistant", ts: Date.now(), parts: [{ type: "text", text: "Done, slowly." }] } });
        return sink.state({ status: "idle" });
      }
      await Bun.sleep(this.delayMs);
      if (stopped()) return;
      if (/\bfail\b/i.test(text)) {
        sink.state({ status: "idle", error: "The fake harness failed this turn, as asked." });
        return;
      }
      sink.event({ type: "msg", msg: { id, role: "assistant", ts: Date.now(), parts: [{ type: "text", text: `Fake reply to: ${text}` }] } });
      sink.state({ status: "idle" });
    };
  }
}

const textOf = (parts: Part[]) => parts.map((p) => (p.type === "text" ? p.text : "")).join(" ").trim();

/** TETHER_FAKE_HARNESS=1's adapter (index.ts). */
export function fakeHarness(env: Record<string, string | undefined>, dataDir: string): PersistentFakeAdapter {
  const id = (env.TETHER_FAKE_HARNESS_ID || "claude") as HarnessId;
  return new PersistentFakeAdapter({
    id,
    dir: join(dataDir, "fake-harness"),
    ...(Number(env.TETHER_FAKE_DELAY_MS) >= 0 && env.TETHER_FAKE_DELAY_MS ? { delayMs: Number(env.TETHER_FAKE_DELAY_MS) } : {}),
    ...(Number(env.TETHER_FAKE_SLOW_MS) > 0 ? { slowMs: Number(env.TETHER_FAKE_SLOW_MS) } : {}),
  });
}
