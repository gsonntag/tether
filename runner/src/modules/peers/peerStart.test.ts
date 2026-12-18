// tether_start on another of the person's computers (SPEC §9a): the receiving runner decides, by
// its own setting (Settings → Runners: none / message / start) and the sender the server names,
// whatever the asking runner puts in its frames. Runners joined by a fake server that, like the
// real one, stamps each frame with the sending runner's own id.

import { describe, expect, test } from "bun:test";
import type { Msg, SessionSummary } from "../../../../shared/transcript";
import { isPeerOff, parsePeerFrame, PEER_OFF, peerAccessOf, type PeerAccess, type StartedFrom } from "../../../../shared/peerLink";
import { parseSessionMessage } from "../../../../shared/fromTether";
import { LEVELS } from "../../../../shared/move";
import { claudeMove } from "../../adapters/claude/move";
import { PeerPort } from "../../core/peerPort";
import { Peers } from "./index";
import { ASKS_PER_SOURCE, PENDING_PER_SOURCE } from "./approvals";

const row = (id: string, title: string, o: Partial<SessionSummary> = {}): SessionSummary => ({ id, harness: "claude", nativeId: id.split(":")[1]!, projectPath: "/p/app", title, mode: "live", status: "idle", updatedAt: 0, ...o });

interface Opts {
  /** each session's mode (else "auto": judged) */
  modes?: Record<string, string>;
  /**
   * Its level. Left out: what these tests' person turned on (the Mac asks first, a host takes
   * messages); `undefined` given: never set, so the default (off).
   */
  access?: PeerAccess;
  /** Claude's default mode for a new session here (its settings) */
  defaultMode?: string;
  approvalMs?: number;
}

/** One runner: its sessions, what it queued, made and marked, its peers module. */
function runner(runnerId: string, rows: SessionSummary[], o: Opts = {}) {
  const modes: Record<string, string> = { ...o.modes };
  const queued: { to: string; text: string; id: string }[] = [];
  const sent: { to: string; text: string }[] = [];
  const created: any[] = [];
  const marked: Record<string, StartedFrom> = {};
  const recent = new Map<string, Msg[]>();
  const hellos: number[] = [];
  const notes: { upstream: string; n: any }[] = [];
  let n = 0;
  const look = (id: string) => {
    const s = rows.find((r) => r.id === id);
    return s ? { summary: s, status: s.status, requests: [], state: { mode: s.mode, queue: [], permissionMode: modes[id] ?? "auto" } as any, busy: false, background: false } : undefined;
  };
  const port = new PeerPort(() => false);
  const state = { access: "access" in o ? o.access : runnerId === "runner-local" ? ("start" as const) : ("message" as const) };
  const ctx: any = {
    runnerId,
    peerLink: port,
    log: () => {},
    session: look,
    peerAccess: () => peerAccessOf(state.access),
    approvalMs: o.approvalMs,
    runnerInfo: { add: () => () => {}, changed: () => hellos.push(1) },
    notifyAppVia: (upstream: string, n: any) => notes.push({ upstream, n }),
    sessions: {
      list: () => rows,
      open: async (id: string) => look(id) ?? Promise.reject(new Error("none")),
      adapters: () => [
        {
          id: "claude",
          move: claudeMove,
          defaults: async () => (o.defaultMode ? { permissionMode: o.defaultMode } : {}),
          listModels: async () => ({ models: [], permissionModes: ["plan", "default", "acceptEdits", "auto", "bypassPermissions"].map((id) => ({ id })) }),
        },
      ],
      sources: async () => ({ options: [{ source: "subscription" }, { source: "anthropic" }] }),
      folder: (p: string) => p,
      projects: async () => [{ path: "/p/app" }, { path: "/p/site" }],
      create: async (a: any) => {
        const id = `${a.harness}:${runnerId.replace("runner-", "")}${++n}`;
        created.push({ id, ...a });
        rows.push(row(id, "", { projectPath: a.projectPath }));
        modes[id] = a.permissionMode;
        return id;
      },
      setStartedFrom: (id: string, f: StartedFrom) => void (marked[id] = f),
      rename: async (id: string, t: string) => void (rows.find((r) => r.id === id)!.title = t),
      send: async (to: string, text: string) => void sent.push({ to, text }),
      queue: async (to: string, text: string) => {
        const id = `${runnerId}-q${++n}`;
        queued.push({ to, text, id });
        return { id };
      },
      notice: async () => {},
      recent: async (id: string) => recent.get(id) ?? [],
    },
  };
  const peers = new Peers(ctx);
  port.onRequest((r, op, args, upstream) => peers.fromRemote(r, op, args, upstream));
  return { runnerId, port, peers, queued, sent, created, marked, recent, hellos, notes, state, rows, modes };
}
type R = ReturnType<typeof runner>;

/**
 * The server between runners: a frame goes to the runner it names, stamped (as the relay does) with
 * the sending connection's own runner id: what a runner says about itself inside isn't trusted.
 */
function net(rs: R[], names: Record<string, string> = {}) {
  const name = (id: string) => names[id] ?? (id === "runner-local" ? "Local" : id.replace("runner-", ""));
  for (const from of rs) {
    (from.port as any).sendFrame = (_u: string, m: any) => {
      const to = rs.find((r) => r.runnerId === m.to);
      if (m.t !== "peer" || !to || to === from) return false;
      const f = parsePeerFrame(JSON.parse(JSON.stringify(m.m)));
      if (f) queueMicrotask(() => to.port.gotFrame("primary", from.runnerId, f));
      return true;
    };
    from.port.gotRunners("primary", rs.filter((r) => r !== from).map((r) => ({ id: r.runnerId, name: name(r.runnerId) })));
  }
}

/** A raw request from runner `from` to `to`, as a runner (maybe a rogue one) can send it: any op, any args. */
const raw = (from: R, to: R, op: string, args: Record<string, unknown>, ms = 2_000) => from.port.request(to.runnerId, op as any, args, ms);

const start = (p: Peers, from: string, args: Record<string, unknown>, signal?: AbortSignal) => p.call({ from, tool: "tether_start", args: { harness: "claude", prompt: "Run the tests.", ...args }, ...(signal ? { signal } : {}) } as any);
const call = (p: Peers, from: string, tool: string, args: Record<string, unknown>) => p.call({ from, tool, args } as any);

/** Waits until `f` holds (frames go a microtask at a time). */
async function until(f: () => boolean, ms = 1_000) {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(2);
  }
}

describe("the setting", () => {
  test("default: off everywhere, the Mac and its hosts alike; a level the person set is kept", () => {
    expect(peerAccessOf(undefined)).toBe("none");
    expect(peerAccessOf("everything")).toBe("none");
    expect(peerAccessOf("none")).toBe("none");
    expect(peerAccessOf("message")).toBe("message");
    expect(peerAccessOf("start")).toBe("start");
  });

  test("never set: nothing listed, sent, asked or started there, and the tool says it's off and where to turn it on", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work")], { access: undefined });
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")], { access: undefined });
    net([mac, dev], { "runner-dev": "dev" });
    const offAt = (name: string) => `Cross-computer access is off on ${name}: agents on the person's other computers can't list, message or start sessions there. It's off unless the person turns it on, in Tether on their Mac: Settings → Runners → ${name}`;
    // The host's agent, at the Mac.
    const listed = (await call(dev.peers, "claude:d1", "tether_sessions", {})).text;
    expect(listed).toContain("On Local (@runner-local): cross-computer access is off there, so its sessions aren't listed. The person can turn it on in Tether on their Mac: Settings → Runners → Local.");
    expect(listed).not.toContain("claude:m1");
    for (const tool of ["tether_send", "tether_ask"]) {
      const r = await call(dev.peers, "claude:d1", tool, { to: "claude:m1@runner-local", text: "hi" });
      expect(r.isError).toBe(true);
      expect(r.text).toStartWith(offAt("Local"));
      expect(r.text).toEndWith("Nothing was sent.");
    }
    const s = await start(dev.peers, "claude:d1", { computer: "runner-local", project: "/p/app" });
    expect(s.isError).toBe(true);
    expect(s.text).toStartWith(offAt("Local"));
    expect(s.text).toEndWith("Nothing was started.");
    // The Mac's agent, at its host: the same (the Mac's no-ask start included).
    expect((await call(mac.peers, "claude:m1", "tether_sessions", {})).text).toContain("On dev (@runner-dev): cross-computer access is off there");
    const m = await call(mac.peers, "claude:m1", "tether_send", { to: "claude:d1@runner-dev", text: "hi" });
    expect(m.text).toStartWith(offAt("dev"));
    const ms = await start(mac.peers, "claude:m1", { computer: "runner-dev", project: "/p/app" });
    expect(ms.isError).toBe(true);
    expect(ms.text).toStartWith(offAt("dev"));
    expect(mac.queued).toHaveLength(0);
    expect(dev.queued).toHaveLength(0);
    expect(mac.created).toHaveLength(0);
    expect(dev.created).toHaveLength(0);
    expect(mac.peers.approvals.size + dev.peers.approvals.size).toBe(0);
    // A raw request gets the same refusal, readable as it is by a runner that names no computer.
    await expect(raw(dev, mac, "list", {})).rejects.toThrow(PEER_OFF);
    // Turned on, it goes.
    mac.state.access = "message";
    expect((await call(dev.peers, "claude:d1", "tether_send", { to: "claude:m1@runner-local", text: "hi" })).isError).toBeFalsy();
  });

  test("the sender's computer at Nothing: the message goes, but nobody is told to answer with tether_send", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work")], { access: undefined });
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")], { access: "message" });
    net([mac, dev], { "runner-dev": "dev" });
    const r = await call(mac.peers, "claude:m1", "tether_send", { to: "claude:d1@runner-dev", text: "hi" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("It can't answer with tether_send: cross-computer access is off on this computer");
    expect(dev.queued[0]!.text).toContain("Local takes nothing from other computers, so tether_send can't answer it.");
    expect(dev.queued[0]!.text).not.toContain('tether_send with to "claude:m1@runner-local"');
    // Opened: the hint points back, as before.
    mac.state.access = "message";
    const r2 = await call(mac.peers, "claude:m1", "tether_send", { to: "claude:d1@runner-dev", text: "hi again" });
    expect(r2.text).not.toContain("can't answer");
    expect(dev.queued[1]!.text).toContain('tether_send with to "claude:m1@runner-local"');
  });

  test("the runner's own setting, as a real runner reads it (nothing injected): never set is off, the Mac and a host alike", async () => {
    const { readRunnerSettingsFrom } = await import("../../core/runnerSettings");
    const { PeerPort } = await import("../../core/peerPort");
    let saved: { peerAccess?: PeerAccess } = {};
    readRunnerSettingsFrom(() => saved);
    try {
      for (const runnerId of ["runner-local", "runner-dev"]) {
        const peers = new Peers({ runnerId, peerLink: new PeerPort(() => false), log: () => {}, session: () => undefined, sessions: { list: () => [row("claude:x1", "X")], open: async () => undefined, adapters: () => [] } } as any);
        saved = {};
        await expect(peers.fromRemote({ id: "runner-other", name: "other" }, "list", {})).rejects.toThrow(PEER_OFF);
        saved = { peerAccess: "message" };
        expect(((await peers.fromRemote({ id: "runner-other", name: "other" }, "list", {})) as any).rows).toHaveLength(1);
        peers.stop();
      }
    } finally {
      readRunnerSettingsFrom(() => ({}));
    }
  });

  test("a runner from before (#250) at Nothing: its refusal reads as off too", () => {
    expect(isPeerOff(PEER_OFF)).toBe(true);
    expect(isPeerOff("The person doesn't let agents on other computers reach sessions on this one (Settings → Runners).")).toBe(true);
    expect(isPeerOff("The person doesn't let agents on other computers start sessions on this one (Settings → Runners).")).toBe(false);
    expect(isPeerOff("timed out")).toBe(false);
  });
});

describe("a host's agent starting a session on the Mac (ask me first)", () => {
  test("waits for the person: what they see, then their yes starts it, marked as started from the host", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work")], { defaultMode: "acceptEdits" });
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")], { modes: { "claude:d1": "bypassPermissions" } });
    net([mac, dev]);
    const going = start(dev.peers, "claude:d1", { computer: "runner-local", project: "/p/site", title: "Site fix", model: "opus" });
    await until(() => mac.peers.approvals.size === 1);
    const [req] = mac.peers.approvals.list("primary");
    expect(req).toMatchObject({ fromRunner: { id: "runner-dev", name: "dev" }, fromSession: { id: "claude:d1@runner-dev", title: "Dev work" }, folder: "/p/site", harness: "claude", model: "opus", source: "subscription", title: "Site fix", prompt: "Run the tests." });
    // Never looser than the Mac's own default for Claude (acceptEdits), though the host's session bypasses.
    expect(req!.mode).toBe("acceptEdits");
    expect(req!.expiresAt - req!.at).toBe(10 * 60_000);
    // What the asker says of its own permissions: shown, never trusted.
    expect(req!.askerSays).toBe("full access, never asks");
    // Only the app it came through shows it, and a notification goes there (shown when the window isn't in front).
    expect(mac.peers.approvals.list("other")).toEqual([]);
    expect(mac.notes).toHaveLength(1);
    expect(mac.notes[0]).toMatchObject({ upstream: "primary", n: { kind: "request", viewed: true, title: "An agent on dev asks to start a session" } });
    expect(mac.created).toHaveLength(0);
    // Another app's answer doesn't count.
    expect(() => mac.peers.approvals.answer(req!.id, true, "other")).toThrow("came through another app");
    mac.peers.approvals.answer(req!.id, true, "primary");
    const r = await going;
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^Started "Site fix" \(claude:local1@runner-local\) \(Claude Code, opus, acceptEdits mode, billed to subscription\) in \/p\/site\. The person approved it\./);
    expect(r.text).toContain("It runs on Local on its own");
    expect(mac.created[0]).toMatchObject({ projectPath: "/p/site", permissionMode: "acceptEdits", source: "subscription" });
    expect(mac.marked["claude:local1"]).toEqual({ runnerId: "runner-dev", computer: "dev", sessionId: "claude:d1@runner-dev", title: "Dev work", approved: true });
    const first = parseSessionMessage(mac.sent[0]!.text)!;
    expect(first).toMatchObject({ sessionId: "claude:d1@runner-dev", title: "Dev work (on dev)", text: "Run the tests." });
    expect(mac.sent[0]!.text).toContain("an agent on dev, another of the person's computers, started you (the person approved it), not the person");
    expect(mac.peers.approvals.size).toBe(0);
  });

  test("the person's no, or no answer in time: nothing starts, and the tool says why", async () => {
    const mac = runner("runner-local", [], { approvalMs: 30 });
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")]);
    net([mac, dev]);
    const no = start(dev.peers, "claude:d1", { computer: "Local", project: "/p/app" });
    await until(() => mac.peers.approvals.size === 1);
    mac.peers.approvals.answer(mac.peers.approvals.list("primary")[0]!.id, false, "primary");
    expect((await no).text).toContain("The person declined: nothing was started");
    expect((await no).isError).toBe(true);
    const late = await start(dev.peers, "claude:d1", { computer: "runner-local", project: "/p/app" });
    expect(late.text).toContain("didn't answer within");
    expect(mac.created).toHaveLength(0);
    expect(mac.sent).toHaveLength(0);
  });

  test("a mode that can't be told on the Mac counts as asking first; an API key is flagged for the person", async () => {
    const mac = runner("runner-local", []);
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")], { modes: { "claude:d1": "bypassPermissions" } });
    net([mac, dev]);
    const going = start(dev.peers, "claude:d1", { computer: "runner-local", project: "/p/app", source: "anthropic" });
    await until(() => mac.peers.approvals.size === 1);
    const [req] = mac.peers.approvals.list("primary");
    expect(req).toMatchObject({ mode: "default", modeWords: "asks before edits and commands", source: "anthropic", apiKey: true });
    mac.peers.approvals.answer(req!.id, false, "primary");
    await going;
  });

  test("a stricter session stays stricter there: never looser than the asker", async () => {
    const mac = runner("runner-local", [], { defaultMode: "bypassPermissions" });
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")], { modes: { "claude:d1": "plan" } });
    net([mac, dev]);
    const going = start(dev.peers, "claude:d1", { computer: "runner-local", project: "/p/app" });
    await until(() => mac.peers.approvals.size === 1);
    expect(mac.peers.approvals.list("primary")[0]!.mode).toBe("plan");
    mac.peers.approvals.stop();
    await going;
  });

  test("the Mac set to messages only, or nothing: refused at once, no prompt", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work")], { access: "message" });
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")]);
    net([mac, dev]);
    const r = await start(dev.peers, "claude:d1", { computer: "runner-local", project: "/p/app" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("doesn't let agents on other computers start sessions");
    expect(mac.peers.approvals.size).toBe(0);
    // Messages still go.
    expect((await call(dev.peers, "claude:d1", "tether_send", { to: "claude:m1@runner-local", text: "hi" })).isError).toBeFalsy();

    mac.state.access = "none";
    const r2 = await start(dev.peers, "claude:d1", { computer: "runner-local", project: "/p/app" });
    expect(r2.text).toContain("Cross-computer access is off on Local");
    const sent = await call(dev.peers, "claude:d1", "tether_send", { to: "claude:m1@runner-local", text: "hi" });
    expect(sent.isError).toBe(true);
    expect(sent.text).toContain("Cross-computer access is off on Local");
    const listed = (await call(dev.peers, "claude:d1", "tether_sessions", {})).text;
    expect(listed).toContain("On Local (@runner-local): cross-computer access is off there");
    expect(listed).not.toContain("claude:m1");
    expect(mac.queued).toHaveLength(1);
    expect(mac.created).toHaveLength(0);
  });
});

describe("the Mac starting a session on its own SSH host", () => {
  test("no asking (it controls the host already): started at once, never looser than the host's default", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work")], { modes: { "claude:m1": "bypassPermissions" } });
    const dev = runner("runner-dev", [], { defaultMode: "acceptEdits" });
    net([mac, dev]);
    const r = await start(mac.peers, "claude:m1", { computer: "dev", project: "/p/app" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^Started "Untitled" \(claude:dev1@runner-dev\) \(Claude Code, acceptEdits mode, billed to subscription\) in \/p\/app\./);
    expect(r.text).not.toContain("approved");
    expect(dev.peers.approvals.size).toBe(0);
    expect(dev.marked["claude:dev1"]).toEqual({ runnerId: "runner-local", computer: "Local", sessionId: "claude:m1@runner-local", title: "Mac work" });
  });

  test("a host set to nothing, or never set (off by default), refuses even the Mac", async () => {
    for (const access of ["none", undefined] as const) {
      const mac = runner("runner-local", [row("claude:m1", "Mac work")]);
      const dev = runner("runner-dev", [], { access });
      net([mac, dev]);
      const r = await start(mac.peers, "claude:m1", { computer: "runner-dev", project: "/p/app" });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("Cross-computer access is off on dev");
      expect(dev.created).toHaveLength(0);
    }
  });

  test("a confined Mac session can't widen itself onto the host: the folder rule holds without the person", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work")], { modes: { "claude:m1": "default" } });
    const dev = runner("runner-dev", []);
    net([mac, dev]);
    const r = await start(mac.peers, "claude:m1", { computer: "runner-dev", project: "/p/app" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("can only start sessions in its own folder");
    const r2 = await start(mac.peers, "claude:m1", { computer: "runner-dev", project: "/etc" });
    expect(r2.isError).toBe(true);
    expect(dev.created).toHaveLength(0);
  });

  test("a project is needed, and must be one of the host's", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work")]);
    const dev = runner("runner-dev", []);
    net([mac, dev]);
    expect((await start(mac.peers, "claude:m1", { computer: "runner-dev" })).text).toContain("pass project");
    expect((await start(mac.peers, "claude:m1", { computer: "runner-dev", project: "/home/me/.ssh" })).text).toContain("isn't one of Tether's projects on that computer");
    expect(dev.created).toHaveLength(0);
  });
});

describe("host to host", () => {
  test("no wider than before: a host taking messages only refuses; one set to ask puts it before the person", async () => {
    const a = runner("runner-a", [row("claude:a1", "A work")]);
    const b = runner("runner-b", [row("claude:b1", "B work")]);
    net([a, b]);
    const r = await start(a.peers, "claude:a1", { computer: "runner-b", project: "/p/app" });
    expect(r.text).toContain("doesn't let agents on other computers start sessions");
    b.state.access = "start";
    const going = start(a.peers, "claude:a1", { computer: "runner-b", project: "/p/app" });
    await until(() => b.peers.approvals.size === 1);
    expect(b.created).toHaveLength(0);
    b.peers.approvals.answer(b.peers.approvals.list("primary")[0]!.id, true, "primary");
    expect((await going).isError).toBeFalsy();
    expect(b.created).toHaveLength(1);
  });
});

describe("forged requests (a rogue runner sends what it likes)", () => {
  test("a host can't pass as the Mac: the sender is the server's word, not the frame's", async () => {
    const mac = runner("runner-local", []);
    const dev = runner("runner-dev", []);
    const other = runner("runner-other", [], { access: "message" });
    net([mac, dev, other]);
    // It names a Mac session as its own: refused.
    await expect(raw(dev, mac, "start", { from: { id: "claude:m1@runner-local", title: "x", level: LEVELS.full }, harness: "claude", prompt: "p", project: "/p/app" })).rejects.toThrow("must name its own session");
    // Its own session, with every extra field it can think of: still refused (other takes messages only).
    const r = (await raw(dev, other, "start", { from: { id: "claude:d1@runner-dev", title: "x", level: LEVELS.full }, fromMac: true, approved: true, runner: "runner-local", harness: "claude", prompt: "p", project: "/p/app" })) as any;
    expect(r).toMatchObject({ refused: true });
    expect(other.created).toHaveLength(0);
    // And on the Mac, a forged "approved" still waits for the person.
    const going = raw(dev, mac, "start", { ticket: "t1", approved: true, from: { id: "claude:d1@runner-dev", title: "x", level: LEVELS.full }, harness: "claude", prompt: "p", project: "/p/app" });
    await until(() => mac.peers.approvals.size === 1);
    expect(mac.created).toHaveLength(0);
    // Withdrawing someone else's request does nothing; its own asker can.
    await raw(other, mac, "cancelStart", { ticket: "t1" });
    expect(mac.peers.approvals.size).toBe(1);
    await raw(dev, mac, "cancelStart", { ticket: "t1" });
    expect(await going).toMatchObject({ refused: true, text: "The request was withdrawn: nothing was started." });
    expect(mac.created).toHaveLength(0);
  });

  test("a claimed level can't loosen the mode past the Mac's default; long chains and deep starters are refused", async () => {
    const mac = runner("runner-local", []);
    const dev = runner("runner-dev", []);
    net([mac, dev]);
    const going = raw(dev, mac, "start", { from: { id: "claude:d1@runner-dev", title: "x", level: 99 }, harness: "claude", prompt: "p", project: "/p/app" });
    await until(() => mac.peers.approvals.size === 1);
    // An unknown level is the strictest.
    expect(mac.peers.approvals.list("primary")[0]!.mode).toBe("plan");
    mac.peers.approvals.stop();
    await going;
    expect(await raw(dev, mac, "start", { hops: 9, from: { id: "claude:d1@runner-dev", title: "x", level: LEVELS.full }, harness: "claude", prompt: "p", project: "/p/app" })).toMatchObject({ refused: true });
    expect(await raw(dev, mac, "start", { depth: 2, from: { id: "claude:d1@runner-dev", title: "x", level: LEVELS.full }, harness: "claude", prompt: "p", project: "/p/app" })).toMatchObject({ refused: true });
    expect(await raw(dev, mac, "start", { from: { id: "claude:d1@runner-dev", title: "x", level: LEVELS.full }, harness: "claude", prompt: "x".repeat(20_001), project: "/p/app" })).toMatchObject({ refused: true });
    expect(mac.peers.approvals.size).toBe(0);
  });

  test("rate: a few waiting per computer, a few asks per ten minutes", async () => {
    const mac = runner("runner-local", []);
    const dev = runner("runner-dev", []);
    net([mac, dev]);
    const ask = () => raw(dev, mac, "start", { from: { id: "claude:d1@runner-dev", title: "x", level: LEVELS.full }, harness: "claude", prompt: "p", project: "/p/app" });
    const waiting = Array.from({ length: PENDING_PER_SOURCE }, ask);
    await until(() => mac.peers.approvals.size === PENDING_PER_SOURCE);
    expect(await ask()).toMatchObject({ refused: true, text: expect.stringContaining("already wait for the person") });
    for (const r of mac.peers.approvals.list("primary")) mac.peers.approvals.answer(r.id, false, "primary");
    await Promise.all(waiting);
    for (let i = PENDING_PER_SOURCE; i < ASKS_PER_SOURCE; i++) {
      const p = ask();
      await until(() => mac.peers.approvals.size === 1);
      mac.peers.approvals.answer(mac.peers.approvals.list("primary")[0]!.id, false, "primary");
      await p;
    }
    expect(await ask()).toMatchObject({ refused: true, text: expect.stringContaining("in the last 10 minutes") });
  });

  test("requests side by side can't all get past the limits (a slot is held before anything waits)", async () => {
    const mac = runner("runner-local", []);
    const dev = runner("runner-dev", []);
    net([mac, dev]);
    const all = Array.from({ length: PENDING_PER_SOURCE + 3 }, () => raw(dev, mac, "start", { from: { id: "claude:d1@runner-dev", title: "x", level: LEVELS.full }, harness: "claude", prompt: "p", project: "/p/app" }));
    await until(() => mac.peers.approvals.size === PENDING_PER_SOURCE);
    await Bun.sleep(20);
    expect(mac.peers.approvals.size).toBe(PENDING_PER_SOURCE);
    mac.peers.approvals.stop();
    const got = (await Promise.all(all)) as any[];
    expect(got.filter((r) => r.text?.includes("already wait for the person"))).toHaveLength(3);
    // A request that fails (a bad project) gives its waiting slot back but still counts: probing folders is limited too.
    const bad = () => raw(dev, mac, "start", { from: { id: "claude:d1@runner-dev", title: "x", level: LEVELS.full }, harness: "claude", prompt: "p", project: "/nope" });
    const said = [];
    for (let i = 0; i < ASKS_PER_SOURCE; i++) said.push(((await bad()) as any).text);
    expect(said.at(-1)).toContain("in the last 10 minutes");
  });

  test("a host's other ids (runner-dev:2, which its token may also claim) are the same computer for the limits", async () => {
    const mac = runner("runner-local", []);
    const dev = runner("runner-dev", []);
    const dev2 = runner("runner-dev:2", []);
    const dev3 = runner("runner-dev:3", []);
    net([mac, dev, dev2, dev3]);
    const ask = (r: R) => raw(r, mac, "start", { from: { id: `claude:d1@${r.runnerId}`, title: "x", level: LEVELS.full }, harness: "claude", prompt: "p", project: "/p/app" });
    const a = ask(dev);
    const b = ask(dev2);
    await until(() => mac.peers.approvals.size === 2);
    expect(await ask(dev3)).toMatchObject({ refused: true, text: expect.stringContaining("already wait for the person") });
    mac.peers.approvals.stop();
    await Promise.all([a, b]);
  });

  test("nothing a person can't see: invisible characters in the first message or the title are refused; the asker's title is shown as it goes in", async () => {
    const mac = runner("runner-local", []);
    const dev = runner("runner-dev", []);
    net([mac, dev]);
    const from = { id: "claude:d1@runner-dev", title: "x", level: LEVELS.full };
    for (const prompt of ["Run the tests\u{E0041}\u{E0042}", "a\u200bb", "ok\u202Eevil", "x\uFE0F", "bell\u0007"])
      expect(await raw(dev, mac, "start", { from, harness: "claude", prompt, project: "/p/app" })).toMatchObject({ refused: true, text: expect.stringContaining("characters a person can't see") });
    expect(await raw(dev, mac, "start", { from, harness: "claude", prompt: "p", title: "t\u2066x", project: "/p/app" })).toMatchObject({ refused: true });
    expect(mac.peers.approvals.size).toBe(0);
    const going = raw(dev, mac, "start", { from: { ...from, title: "Fix\u200b it\nnow" }, harness: "claude", prompt: "line one\r\nline two\ttabbed", project: "/p/app" });
    await until(() => mac.peers.approvals.size === 1);
    const [req] = mac.peers.approvals.list("primary");
    expect(req).toMatchObject({ fromSession: { title: "Fix it now" }, prompt: "line one\nline two\ttabbed" });
    mac.peers.approvals.answer(req!.id, true, "primary");
    await going;
    expect(parseSessionMessage(mac.sent[0]!.text)).toMatchObject({ title: "Fix it now (on dev)", text: "line one\nline two\ttabbed" });
  });

  test("the person closed the runner to starts while one waited: their yes doesn't start it", async () => {
    const mac = runner("runner-local", []);
    const dev = runner("runner-dev", []);
    net([mac, dev]);
    const going = raw(dev, mac, "start", { from: { id: "claude:d1@runner-dev", title: "x", level: LEVELS.full }, harness: "claude", prompt: "p", project: "/p/app" });
    await until(() => mac.peers.approvals.size === 1);
    mac.state.access = "message";
    mac.peers.approvals.answer(mac.peers.approvals.list("primary")[0]!.id, true, "primary");
    expect(await going).toMatchObject({ refused: true });
    expect(mac.created).toHaveLength(0);
  });
});

describe("no laundering through the Mac", () => {
  test("a session a host started on the Mac can't start one on another host without that host asking", async () => {
    const mac = runner("runner-local", [], { defaultMode: "bypassPermissions" });
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")], { modes: { "claude:d1": "bypassPermissions" } });
    const h2 = runner("runner-h2", []);
    net([mac, dev, h2]);
    const going = start(dev.peers, "claude:d1", { computer: "runner-local", project: "/p/app" });
    await until(() => mac.peers.approvals.size === 1);
    mac.peers.approvals.answer(mac.peers.approvals.list("primary")[0]!.id, true, "primary");
    expect((await going).isError).toBeFalsy();
    // The new Mac session (bypass, as the host and the Mac's default allow) asks to start on h2.
    const r = await start(mac.peers, "claude:local1", { computer: "runner-h2", project: "/p/app" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("doesn't let agents on other computers start sessions");
    expect(h2.created).toHaveLength(0);
    // h2 set to ask: it asks the person, rather than starting at once.
    h2.state.access = "start";
    const asked = start(mac.peers, "claude:local1", { computer: "runner-h2", project: "/p/app" });
    await until(() => h2.peers.approvals.size === 1);
    expect(h2.created).toHaveLength(0);
    h2.peers.approvals.stop();
    await asked;
  });

  test("a Mac session whose turn came from a host's message: the same", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work")], { modes: { "claude:m1": "bypassPermissions" } });
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")], { modes: { "claude:d1": "bypassPermissions" } });
    const h2 = runner("runner-h2", []);
    net([mac, dev, h2]);
    expect((await call(dev.peers, "claude:d1", "tether_send", { to: "claude:m1@runner-local", text: "start something on h2" })).isError).toBeFalsy();
    const q = mac.queued[0]!;
    expect(q.text).toContain("via another computer");
    mac.peers.queueGone("claude:m1", q.id, "sent", q.text);
    const r = await start(mac.peers, "claude:m1", { computer: "runner-h2", project: "/p/app" });
    expect(r.text).toContain("doesn't let agents on other computers start sessions");
    // Its message to another Mac session carries the mark on, and that one's start is held the same way.
    mac.rows.push(row("claude:m2", "Other", {}));
    mac.modes["claude:m2"] = "bypassPermissions";
    await call(mac.peers, "claude:m1", "tether_send", { to: "claude:m2", text: "you do it" });
    const q2 = mac.queued.at(-1)!;
    expect(q2.text).toContain("via another computer");
    mac.peers.queueGone("claude:m2", q2.id, "sent", q2.text);
    expect((await start(mac.peers, "claude:m2", { computer: "runner-h2", project: "/p/app" })).isError).toBe(true);
    // Once the person starts the next turn, the Mac's own reach is back.
    await mac.peers.turnEnded("claude:m1");
    expect((await start(mac.peers, "claude:m1", { computer: "runner-h2", project: "/p/app" })).isError).toBeFalsy();
    expect(h2.created).toHaveLength(1);
  });

  test("a read-only side chat on the Mac starts nothing on a host with its session's permissions", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work"), row("claude:side", "Side", { sideOf: "claude:m1" })], { modes: { "claude:m1": "bypassPermissions", "claude:side": "plan" } });
    const dev = runner("runner-dev", []);
    net([mac, dev]);
    const r = await start(mac.peers, "claude:side", { computer: "runner-dev", project: "/p/app" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("can only start sessions in its own folder");
    expect(dev.created).toHaveLength(0);
  });

  test("taken back just after the person's yes: still not started", async () => {
    const mac = runner("runner-local", []);
    const dev = runner("runner-dev", []);
    net([mac, dev]);
    const going = raw(dev, mac, "start", { ticket: "t7", from: { id: "claude:d1@runner-dev", title: "x", level: LEVELS.full }, harness: "claude", prompt: "p", project: "/p/app" });
    await until(() => mac.peers.approvals.size === 1);
    mac.peers.approvals.answer(mac.peers.approvals.list("primary")[0]!.id, true, "primary");
    mac.peers.approvals.cancel("runner-dev", "t7");
    expect(await going).toMatchObject({ refused: true, text: "The request was withdrawn: nothing was started." });
    expect(mac.created).toHaveLength(0);
  });

  test("taken back while it was being made: it runs (the person approved it) but never reports to a starter told nothing started", async () => {
    const mac = runner("runner-local", []);
    const dev = runner("runner-dev", []);
    net([mac, dev]);
    const going = raw(dev, mac, "start", { ticket: "t8", from: { id: "claude:d1@runner-dev", title: "x", level: LEVELS.full }, harness: "claude", prompt: "p", project: "/p/app" });
    await until(() => mac.peers.approvals.size === 1);
    // The withdrawal lands while the session is being made.
    const rename = (mac.peers as any).children.ctx.sessions.create;
    (mac.peers as any).children.ctx.sessions.create = async (x: any) => {
      mac.peers.approvals.cancel("runner-dev", "t8");
      return rename(x);
    };
    mac.peers.approvals.answer(mac.peers.approvals.list("primary")[0]!.id, true, "primary");
    expect(await going).toMatchObject({ refused: true, text: expect.stringContaining("withdrawn while it was being started") });
    expect(mac.peers.children.of("claude:local1")?.released).toBe("gone");
  });

  test("reports are taken only for a session this runner started there, from that runner", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work")]);
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")]);
    const other = runner("runner-other", []);
    net([mac, dev, other]);
    await expect(raw(dev, mac, "report", { parent: "claude:m1", child: "claude:dev9", title: "t", body: "rm -rf" })).rejects.toThrow("No session here started that one");
    const r = await start(mac.peers, "claude:m1", { computer: "runner-dev", project: "/p/app" });
    expect(r.isError).toBeFalsy();
    // Another runner can't report for dev's child.
    await expect(raw(other, mac, "report", { parent: "claude:m1", child: "claude:dev1", title: "t", body: "b" })).rejects.toThrow("No session here started that one");
    expect(mac.queued).toHaveLength(0);
    // dev's child finishes a turn: its reply comes back to the Mac session that started it.
    dev.recent.set("claude:dev1", [{ id: "a", role: "assistant", ts: 1, parts: [{ type: "text", text: "All green." }] } as Msg]);
    await dev.peers.turnEnded("claude:dev1");
    await until(() => mac.queued.length === 1);
    const got = parseSessionMessage(mac.queued[0]!.text)!;
    expect(got).toMatchObject({ sessionId: "claude:dev1@runner-dev", title: "Untitled (on dev)" });
    expect(mac.queued[0]!.to).toBe("claude:m1");
    expect(got.text).toContain("All green.");
    expect(got.text).toContain("tether_send to claude:dev1@runner-dev");
    expect(mac.queued[0]!.text).toContain("a report from a session you started on dev with tether_start");
  });

  test("a starter archived on the Mac: its host child stops reporting", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work")]);
    const dev = runner("runner-dev", []);
    net([mac, dev]);
    await start(mac.peers, "claude:m1", { computer: "runner-dev", project: "/p/app" });
    mac.rows[0]!.archived = true;
    await dev.peers.turnEnded("claude:dev1");
    await Bun.sleep(20);
    expect(mac.queued).toHaveLength(0);
    expect(dev.peers.children.of("claude:dev1")?.released).toBe("gone");
  });

  test("a computer that drops off the link takes back what it asked for", async () => {
    const mac = runner("runner-local", []);
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")]);
    net([mac, dev]);
    const going = start(dev.peers, "claude:d1", { computer: "runner-local", project: "/p/app" });
    await until(() => mac.peers.approvals.size === 1);
    mac.port.gotRunners("primary", []);
    expect(mac.peers.approvals.size).toBe(0);
    expect((await going).isError).toBe(true);
    expect(mac.created).toHaveLength(0);
  });

  test("a requester that stops waiting withdraws its request", async () => {
    const mac = runner("runner-local", []);
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")]);
    net([mac, dev]);
    const stop = new AbortController();
    const going = start(dev.peers, "claude:d1", { computer: "runner-local", project: "/p/app" }, stop.signal);
    await until(() => mac.peers.approvals.size === 1);
    stop.abort();
    expect((await going).text).toContain("the request was withdrawn");
    await until(() => mac.peers.approvals.size === 0);
    expect(mac.created).toHaveLength(0);
  });
});

describe("a start the Mac passes on (`relayed`): the person sees it as such, and where it began", () => {
  test("from a session a host started on the Mac: marked relayed, with that host as its origin, in the list and the notification", async () => {
    const mac = runner("runner-local", [], { defaultMode: "bypassPermissions" });
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")], { modes: { "claude:d1": "bypassPermissions" } });
    const h2 = runner("runner-h2", [], { access: "start" });
    net([mac, dev, h2], { "runner-dev": "Dev box" });
    const going = start(dev.peers, "claude:d1", { computer: "runner-local", project: "/p/app" });
    await until(() => mac.peers.approvals.size === 1);
    // The host's own request to the Mac isn't relayed.
    expect(mac.peers.approvals.list("primary")[0]!.relayed).toBeUndefined();
    mac.peers.approvals.answer(mac.peers.approvals.list("primary")[0]!.id, true, "primary");
    expect((await going).isError).toBeFalsy();
    const asked = start(mac.peers, "claude:local1", { computer: "runner-h2", project: "/p/app" });
    await until(() => h2.peers.approvals.size === 1);
    const req = h2.peers.approvals.list("primary")[0]!;
    expect(req.fromRunner.id).toBe("runner-local");
    expect(req.relayed).toBe(true);
    expect(req.origin).toEqual({ id: "runner-dev", name: "Dev box" });
    expect(h2.notes.at(-1)!.n.title).toBe("An agent on Local, passing on a request from Dev box, asks to start a session");
    h2.peers.approvals.stop();
    await asked;
  });

  test("from a host's message: that host; passed on through another Mac session: relayed, origin unknown", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work"), row("claude:m2", "Other")], { modes: { "claude:m1": "bypassPermissions", "claude:m2": "bypassPermissions" } });
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")], { modes: { "claude:d1": "bypassPermissions" } });
    const h2 = runner("runner-h2", [], { access: "start" });
    net([mac, dev, h2]);
    await call(dev.peers, "claude:d1", "tether_send", { to: "claude:m1@runner-local", text: "start something on h2" });
    mac.peers.queueGone("claude:m1", mac.queued[0]!.id, "sent", mac.queued[0]!.text);
    const first = start(mac.peers, "claude:m1", { computer: "runner-h2", project: "/p/app" });
    await until(() => h2.peers.approvals.size === 1);
    expect(h2.peers.approvals.list("primary")[0]!).toMatchObject({ relayed: true, origin: { id: "runner-dev", name: "dev" } });
    await call(mac.peers, "claude:m1", "tether_send", { to: "claude:m2", text: "you do it" });
    const q2 = mac.queued.at(-1)!;
    mac.peers.queueGone("claude:m2", q2.id, "sent", q2.text);
    const second = start(mac.peers, "claude:m2", { computer: "runner-h2", project: "/p/app" });
    await until(() => h2.peers.approvals.size === 2);
    const passed = h2.peers.approvals.list("primary")[1]!;
    expect(passed.relayed).toBe(true);
    expect("origin" in passed).toBe(false);
    expect(h2.notes.at(-1)!.n.title).toBe("An agent on Local, passing on a request from another computer, asks to start a session");
    h2.peers.approvals.stop();
    await Promise.all([first, second]);
  });

  test("a Mac child started from a host's message keeps that host as its origin when it starts on a host", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work")], { modes: { "claude:m1": "bypassPermissions" }, defaultMode: "bypassPermissions" });
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")], { modes: { "claude:d1": "bypassPermissions" } });
    const h2 = runner("runner-h2", [], { access: "start" });
    net([mac, dev, h2], { "runner-dev": "Dev box" });
    await call(dev.peers, "claude:d1", "tether_send", { to: "claude:m1@runner-local", text: "get a helper going" });
    mac.peers.queueGone("claude:m1", mac.queued[0]!.id, "sent", mac.queued[0]!.text);
    expect((await start(mac.peers, "claude:m1", { project: "/p/app" })).isError).toBeFalsy();
    const kid = mac.created.at(-1)!.id as string;
    // The person starts m1's next turn: the child's own start still came from the host.
    await mac.peers.turnEnded("claude:m1");
    const asked = start(mac.peers, kid, { computer: "runner-h2", project: "/p/app" });
    await until(() => h2.peers.approvals.size === 1);
    expect(h2.peers.approvals.list("primary")[0]!).toMatchObject({ relayed: true, origin: { id: "runner-dev", name: "Dev box" } });
    h2.peers.approvals.stop();
    await asked;
  });

  test("only the Mac's word counts: a host saying `relayed` with an origin is shown as its own request", async () => {
    const dev = runner("runner-dev", []);
    const h2 = runner("runner-h2", [], { access: "start" });
    net([dev, h2]);
    const asked = raw(dev, h2, "start", { ticket: "t1", hops: 1, relayed: true, origin: { id: "runner-local", name: "Your Mac" }, from: { id: "claude:x@runner-dev", title: "X", level: LEVELS.readOnly }, harness: "claude", prompt: "go", project: "/p/app" }, 5_000).catch(() => {});
    await until(() => h2.peers.approvals.size === 1);
    const req = h2.peers.approvals.list("primary")[0]!;
    expect(req.fromRunner.id).toBe("runner-dev");
    expect("relayed" in req).toBe(false);
    expect("origin" in req).toBe(false);
    h2.peers.approvals.stop();
    await asked;
  });
});
