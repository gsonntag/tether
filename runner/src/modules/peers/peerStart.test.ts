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
import { ASKS_ALL, ASKS_PER_SOURCE, PENDING_MAX, PENDING_PER_SOURCE, StartApprovals } from "./approvals";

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
  /** the servers this runner knows as cloud apps' (ModuleContext.cloudApp: kind cloud, and the server said so) */
  cloud?: string[];
  /** its own id on a server, where that differs (a cloud upstream's runnerId) */
  ids?: Record<string, string>;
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
  /** the parts of its hello the module adds, per server */
  const infos: ((u: string) => any)[] = [];
  /** where frames for each server go (link) */
  const routes = new Map<string, (m: any) => boolean>();
  const ids: Record<string, string> = { ...o.ids };
  let n = 0;
  const look = (id: string) => {
    const s = rows.find((r) => r.id === id);
    return s ? { summary: s, status: s.status, requests: [], state: { mode: s.mode, queue: [], permissionMode: modes[id] ?? "auto" } as any, busy: false, background: false } : undefined;
  };
  const port = new PeerPort((u, m) => routes.get(u)?.(m) ?? false);
  const state = { access: "access" in o ? o.access : runnerId === "runner-local" ? ("start" as const) : ("message" as const) };
  const ctx: any = {
    runnerId,
    peerLink: port,
    log: () => {},
    session: look,
    peerAccess: () => peerAccessOf(state.access),
    approvalMs: o.approvalMs,
    runnerInfo: { add: (f: (u: string) => any) => (infos.push(f), () => {}), changed: () => hellos.push(1) },
    notifyAppVia: (upstream: string, n: any) => notes.push({ upstream, n }),
    notifyApp: (n: any) => notes.push({ upstream: "*", n }),
    cloudApp: (u: string) => (o.cloud ?? []).includes(u),
    upstreamIdentity: (u: string) => ({ runnerId: ids[u] ?? runnerId }),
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
  /** What its hello to server `u` says of waiting starts (as runner.ts builds it from the modules' parts). */
  const hello = (u: string) => Object.assign({}, ...infos.map((f) => f(u)));
  return { runnerId, port, peers, queued, sent, created, marked, recent, hellos, notes, state, rows, modes, routes, ids, hello };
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

/**
 * Runners joined through server `upstream` (one of several a runner may serve), each known there by
 * its id on that server (Opts.ids, else its own), which the server stamps on what it sends.
 */
function link(rs: R[], upstream: string, names: Record<string, string> = {}) {
  const idOn = (r: R) => r.ids[upstream] ?? r.runnerId;
  const name = (id: string) => names[id] ?? (id === "runner-local" ? "Local" : id.replace("runner-", ""));
  for (const from of rs) {
    from.routes.set(upstream, (m) => {
      const to = rs.find((r) => idOn(r) === m.to);
      if (m.t !== "peer" || !to || to === from) return false;
      const f = parsePeerFrame(JSON.parse(JSON.stringify(m.m)));
      if (f) queueMicrotask(() => to.port.gotFrame(upstream, idOn(from), f));
      return true;
    });
    from.port.gotRunners(upstream, rs.filter((r) => r !== from).map((r) => ({ id: idOn(r), name: name(idOn(r)) })));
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
    const [req] = mac.peers.approvals.list();
    expect(req).toMatchObject({ fromRunner: { id: "runner-dev", name: "dev" }, fromSession: { id: "claude:d1@runner-dev", title: "Dev work" }, folder: "/p/site", harness: "claude", model: "opus", source: "subscription", title: "Site fix", prompt: "Run the tests." });
    // Never looser than the Mac's own default for Claude (acceptEdits), though the host's session bypasses.
    expect(req!.mode).toBe("acceptEdits");
    expect(req!.expiresAt - req!.at).toBe(10 * 60_000);
    // What the asker says of its own permissions: shown, never trusted.
    expect(req!.askerSays).toBe("full access, never asks");
    // A notification goes to every app (shown when the window isn't in front).
    expect(mac.notes).toHaveLength(1);
    expect(mac.notes[0]).toMatchObject({ upstream: "*", n: { kind: "request", viewed: true, title: "An agent on dev asks to start a session", tag: `peer-start-${req!.id}` } });
    expect(mac.created).toHaveLength(0);
    mac.peers.approvals.answer(req!.id, true);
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
    mac.peers.approvals.answer(mac.peers.approvals.list()[0]!.id, false);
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
    const [req] = mac.peers.approvals.list();
    expect(req).toMatchObject({ mode: "default", modeWords: "asks before edits and commands", source: "anthropic", apiKey: true });
    mac.peers.approvals.answer(req!.id, false);
    await going;
  });

  test("a stricter session stays stricter there: never looser than the asker", async () => {
    const mac = runner("runner-local", [], { defaultMode: "bypassPermissions" });
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")], { modes: { "claude:d1": "plan" } });
    net([mac, dev]);
    const going = start(dev.peers, "claude:d1", { computer: "runner-local", project: "/p/app" });
    await until(() => mac.peers.approvals.size === 1);
    expect(mac.peers.approvals.list()[0]!.mode).toBe("plan");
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
    b.peers.approvals.answer(b.peers.approvals.list()[0]!.id, true);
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
    expect(mac.peers.approvals.list()[0]!.mode).toBe("plan");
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
    for (const r of mac.peers.approvals.list()) mac.peers.approvals.answer(r.id, false);
    await Promise.all(waiting);
    for (let i = PENDING_PER_SOURCE; i < ASKS_PER_SOURCE; i++) {
      const p = ask();
      await until(() => mac.peers.approvals.size === 1);
      mac.peers.approvals.answer(mac.peers.approvals.list()[0]!.id, false);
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
    const [req] = mac.peers.approvals.list();
    expect(req).toMatchObject({ fromSession: { title: "Fix it now" }, prompt: "line one\nline two\ttabbed" });
    mac.peers.approvals.answer(req!.id, true);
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
    mac.peers.approvals.answer(mac.peers.approvals.list()[0]!.id, true);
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
    mac.peers.approvals.answer(mac.peers.approvals.list()[0]!.id, true);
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
    mac.peers.approvals.answer(mac.peers.approvals.list()[0]!.id, true);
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
    mac.peers.approvals.answer(mac.peers.approvals.list()[0]!.id, true);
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
    expect(mac.peers.approvals.list()[0]!.relayed).toBeUndefined();
    mac.peers.approvals.answer(mac.peers.approvals.list()[0]!.id, true);
    expect((await going).isError).toBeFalsy();
    const asked = start(mac.peers, "claude:local1", { computer: "runner-h2", project: "/p/app" });
    await until(() => h2.peers.approvals.size === 1);
    const req = h2.peers.approvals.list()[0]!;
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
    expect(h2.peers.approvals.list()[0]!).toMatchObject({ relayed: true, origin: { id: "runner-dev", name: "dev" } });
    await call(mac.peers, "claude:m1", "tether_send", { to: "claude:m2", text: "you do it" });
    const q2 = mac.queued.at(-1)!;
    mac.peers.queueGone("claude:m2", q2.id, "sent", q2.text);
    const second = start(mac.peers, "claude:m2", { computer: "runner-h2", project: "/p/app" });
    await until(() => h2.peers.approvals.size === 2);
    const passed = h2.peers.approvals.list()[1]!;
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
    expect(h2.peers.approvals.list()[0]!).toMatchObject({ relayed: true, origin: { id: "runner-dev", name: "Dev box" } });
    h2.peers.approvals.stop();
    await asked;
  });

  test("only the Mac's word counts: a host saying `relayed` with an origin is shown as its own request", async () => {
    const dev = runner("runner-dev", []);
    const h2 = runner("runner-h2", [], { access: "start" });
    net([dev, h2]);
    const asked = raw(dev, h2, "start", { ticket: "t1", hops: 1, relayed: true, origin: { id: "runner-local", name: "Your Mac" }, from: { id: "claude:x@runner-dev", title: "X", level: LEVELS.readOnly }, harness: "claude", prompt: "go", project: "/p/app" }, 5_000).catch(() => {});
    await until(() => h2.peers.approvals.size === 1);
    const req = h2.peers.approvals.list()[0]!;
    expect(req.fromRunner.id).toBe("runner-dev");
    expect("relayed" in req).toBe(false);
    expect("origin" in req).toBe(false);
    h2.peers.approvals.stop();
    await asked;
  });
});

describe("through a cloud web app (Foliation, foliation-signin T8)", () => {
  const MAC = "runner-mac-gavins-mbp";
  const names = { [MAC]: "Gavin's MacBook Pro" };
  /** This Mac: runner-local at home, MAC on the web app's server ("cloud"). */
  const theMac = (rows: SessionSummary[] = [row("claude:m1", "Mac work")], o: Opts = {}) => runner("runner-local", rows, { modes: { "claude:m1": "bypassPermissions" }, ids: { cloud: MAC }, ...o });
  const raw = (from: R, toId: string, op: string, args: Record<string, unknown>, ms = 2_000) => from.port.request(toId, op as any, args, ms);

  test("the Mac's cloud id, through a cloud app's server: starts on a host without asking, named as that server knows it", async () => {
    const mac = theMac();
    // A host with its own id on the web app too (a cloud upstream file's runnerId).
    const dev = runner("runner-dev", [], { defaultMode: "acceptEdits", cloud: ["cloud"], ids: { cloud: "runner-devbox" } });
    link([mac, dev], "cloud", names);
    const r = await start(mac.peers, "claude:m1", { computer: "devbox", project: "/p/app" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^Started "Untitled" \(claude:dev1@runner-devbox\) \(Claude Code, acceptEdits mode/);
    expect(r.text).not.toContain("approved");
    expect(dev.peers.approvals.size).toBe(0);
    // The Mac names its session by its id on that server, which is what the server stamped: the host takes it.
    expect(dev.marked["claude:dev1"]).toEqual({ runnerId: MAC, computer: "Gavin's MacBook Pro", sessionId: `claude:m1@${MAC}`, title: "Mac work" });
    // Its reports go back that way, and name the child as the Mac's server knows the host.
    dev.recent.set("claude:dev1", [{ id: "a", role: "assistant", ts: 0, parts: [{ type: "text", text: "Done." }] } as Msg]);
    await dev.peers.children.turnEnded("claude:dev1");
    await until(() => mac.queued.length === 1);
    expect(mac.queued[0]!.text).toContain("tether_send to claude:dev1@runner-devbox if it isn't done");
    expect(parseSessionMessage(mac.queued[0]!.text)).toMatchObject({ sessionId: "claude:dev1@runner-devbox" });
  });

  test("a message from the Mac through the cloud names its session as that server knows the Mac", async () => {
    const mac = theMac();
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")], { cloud: ["cloud"] });
    link([mac, dev], "cloud", names);
    const r = await call(mac.peers, "claude:m1", "tether_send", { to: "claude:d1@runner-dev", text: "hi" });
    expect(r.isError).toBeFalsy();
    expect(parseSessionMessage(dev.queued[0]!.text)).toMatchObject({ sessionId: `claude:m1@${MAC}`, text: "hi" });
  });

  test("the same id through a server that isn't a cloud app's (a local one, a desktop one, one that didn't say so): asks like any computer", async () => {
    // A host the desktop app once called runner-mac-mini, on the Mac's local server.
    const mini = runner("runner-mac-mini", [row("claude:x1", "Mini work")], { modes: { "claude:x1": "bypassPermissions" } });
    const dev = runner("runner-dev", [], { cloud: ["cloud"] });
    link([mini, dev], "primary");
    const r = await start(mini.peers, "claude:x1", { computer: "dev", project: "/p/app" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("doesn't let agents on other computers start sessions");
    expect(dev.created).toHaveLength(0);
    // Set to ask: the person decides.
    dev.state.access = "start";
    const going = start(mini.peers, "claude:x1", { computer: "dev", project: "/p/app" });
    await until(() => dev.peers.approvals.size === 1);
    expect(dev.created).toHaveLength(0);
    dev.peers.approvals.stop();
    expect((await going).isError).toBe(true);
  });

  test("through a cloud app: runner-local isn't the Mac, nor another id its token could claim, nor a Mac asking a Mac", async () => {
    const dev = runner("runner-dev", [], { cloud: ["cloud"] });
    // A runner the web app calls runner-local (no cloud id in its file): not the Mac there.
    const local = runner("runner-local", [row("claude:l1", "L")], { modes: { "claude:l1": "bypassPermissions" } });
    // A token named runner-mac-x may also claim runner-mac-x:2: not the Mac's id.
    const sub = runner(`${MAC}:2`, [row("claude:s1", "S")], { modes: { "claude:s1": "bypassPermissions" } });
    // Another Mac of the person's, and this Mac (here runner-local, there MAC) receiving.
    const other = runner("runner-local", [row("claude:o1", "O")], { modes: { "claude:o1": "bypassPermissions" }, ids: { cloud: "runner-mac-studio" } });
    const mac = theMac([], { cloud: ["cloud"], access: "message" });
    link([dev, local, sub, other, mac], "cloud", names);
    for (const [who, from] of [[local, "claude:l1"], [sub, "claude:s1"]] as const) {
      const r = await start(who.peers, from, { computer: "dev", project: "/p/app" });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("doesn't let agents on other computers start sessions");
    }
    const r = await start(other.peers, "claude:o1", { computer: MAC, project: "/p/app" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("doesn't let agents on other computers start sessions");
    expect(dev.created).toHaveLength(0);
    expect(mac.created).toHaveLength(0);
    // A runner whose own id on that server is a Mac's asks, though its home id isn't runner-local.
    const macish = runner("runner-box", [], { cloud: ["cloud"], ids: { cloud: "runner-mac-box" }, access: "message" });
    link([macish, other], "cloud");
    const r2 = await start(other.peers, "claude:o1", { computer: "runner-mac-box", project: "/p/app" });
    expect(r2.text).toContain("doesn't let agents on other computers start sessions");
    expect(macish.created).toHaveLength(0);
  });

  test("a host can't pass as the Mac through the cloud: the sender is the server's word", async () => {
    const mac = theMac();
    const dev = runner("runner-dev", [], { cloud: ["cloud"] });
    const h2 = runner("runner-h2", [], { cloud: ["cloud"] });
    link([mac, dev, h2], "cloud", names);
    // At messages only: refused, whatever it says.
    expect(await raw(dev, "runner-h2", "start", { from: { id: "claude:d1@runner-dev", title: "x", level: LEVELS.full }, relayed: false, fromMac: true, harness: "claude", prompt: "p", project: "/p/app" })).toMatchObject({ refused: true });
    h2.state.access = "start";
    // It names the Mac's session: refused, it isn't its own.
    await expect(raw(dev, "runner-h2", "start", { from: { id: `claude:m1@${MAC}`, title: "x", level: LEVELS.full }, harness: "claude", prompt: "p", project: "/p/app" })).rejects.toThrow("must name its own session");
    // Its own session, saying all the Mac would: it waits for the person.
    const going = raw(dev, "runner-h2", "start", { ticket: "t1", from: { id: "claude:d1@runner-dev", title: "x", level: LEVELS.full }, relayed: false, harness: "claude", prompt: "p", project: "/p/app" });
    await until(() => h2.peers.approvals.size === 1);
    expect(h2.created).toHaveLength(0);
    h2.peers.approvals.stop();
    expect(await going).toMatchObject({ refused: true });
  });

  test("no laundering through the Mac on the web app: a session a host started there asks on another host", async () => {
    const mac = theMac([], { defaultMode: "bypassPermissions" });
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")], { modes: { "claude:d1": "bypassPermissions" }, cloud: ["cloud"] });
    const h2 = runner("runner-h2", [], { cloud: ["cloud"] });
    link([mac, dev, h2], "cloud", names);
    const going = start(dev.peers, "claude:d1", { computer: MAC, project: "/p/app" });
    await until(() => mac.peers.approvals.size === 1);
    mac.peers.approvals.answer(mac.peers.approvals.list()[0]!.id, true);
    expect((await going).isError).toBeFalsy();
    // The new Mac session says `relayed`, so h2 treats it as any computer's: refused at messages only…
    const r = await start(mac.peers, "claude:local1", { computer: "runner-h2", project: "/p/app" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("doesn't let agents on other computers start sessions");
    // …and asked for at Start.
    h2.state.access = "start";
    const asked = start(mac.peers, "claude:local1", { computer: "runner-h2", project: "/p/app" });
    await until(() => h2.peers.approvals.size === 1);
    expect(h2.peers.approvals.list()[0]!.fromRunner.id).toBe(MAC);
    expect(h2.created).toHaveLength(0);
    h2.peers.approvals.stop();
    await asked;
  });
});

describe("approvals on every server (foliation-signin decision 6)", () => {
  /** The Mac on its local server ("primary", with an SSH host) and the web app ("cloud", with a host there). */
  function twoServers() {
    const mac = runner("runner-local", [], { ids: { cloud: "runner-mac-gavins-mbp" }, cloud: ["cloud"] });
    const ssh = runner("runner-ssh", [row("claude:s1", "SSH work")]);
    const web = runner("runner-web", [row("claude:w1", "Web work")], { cloud: ["cloud"] });
    link([mac, ssh], "primary");
    link([mac, web], "cloud");
    return { mac, ssh, web };
  }

  test("a request through the web app shows in the Mac's window too, and every app hears of it", async () => {
    const { mac, web } = twoServers();
    const going = start(web.peers, "claude:w1", { computer: "runner-mac-gavins-mbp", project: "/p/app" });
    await until(() => mac.peers.approvals.size === 1);
    const [req] = mac.peers.approvals.list();
    expect(req!.fromRunner.id).toBe("runner-web");
    expect(mac.hello("primary").peerStarts).toEqual([req]);
    expect(mac.hello("cloud").peerStarts).toEqual([req]);
    expect(mac.notes.map((x) => x.upstream)).toEqual(["*"]);
    // Answered in the window (the server it didn't come through): it counts.
    mac.peers.approvals.answer(req!.id, true);
    expect((await going).isError).toBeFalsy();
    expect(mac.created).toHaveLength(1);
  });

  test("the first answer wins; a second, from wherever, is refused and changes nothing", async () => {
    const { mac, ssh, web } = twoServers();
    const a = start(web.peers, "claude:w1", { computer: "runner-mac-gavins-mbp", project: "/p/app" });
    const b = start(ssh.peers, "claude:s1", { computer: "runner-local", project: "/p/app" });
    await until(() => mac.peers.approvals.size === 2);
    const [ra, rb] = [...mac.peers.approvals.list()].sort((x, y) => (x.fromRunner.id < y.fromRunner.id ? 1 : -1));
    expect(ra!.fromRunner.id).toBe("runner-web");
    // The web app declines first; the window's approve comes too late.
    mac.peers.approvals.answer(ra!.id, false);
    expect(() => mac.peers.approvals.answer(ra!.id, true)).toThrow("already declined");
    expect((await a).text).toContain("The person declined");
    // The window approves first; the web app's decline comes too late.
    mac.peers.approvals.answer(rb!.id, true);
    expect(() => mac.peers.approvals.answer(rb!.id, false)).toThrow("already approved");
    expect((await b).isError).toBeFalsy();
    expect(mac.created).toHaveLength(1);
    // Answered: no server lists either any more.
    expect(mac.hello("primary").peerStarts).toBeUndefined();
    expect(mac.hello("cloud").peerStarts).toBeUndefined();
    // A request nobody knows: the plain refusal.
    expect(() => mac.peers.approvals.answer("ps-nope", true)).toThrow("isn't waiting any more");
  });

  test("a withdrawal, or the asker leaving the server it asked through, takes it off every server at once", async () => {
    const { mac, web } = twoServers();
    const stop = new AbortController();
    const going = start(web.peers, "claude:w1", { computer: "runner-mac-gavins-mbp", project: "/p/app" }, stop.signal);
    await until(() => mac.peers.approvals.size === 1);
    const before = mac.hellos.length;
    expect(mac.hello("primary").peerStarts).toHaveLength(1);
    stop.abort();
    await until(() => mac.peers.approvals.size === 0);
    // Said again to every server, and none lists it.
    expect(mac.hellos.length).toBeGreaterThan(before);
    expect(mac.hello("primary").peerStarts).toBeUndefined();
    expect(mac.hello("cloud").peerStarts).toBeUndefined();
    expect((await going).isError).toBe(true);
    // Too late now, from any server.
    expect(() => mac.peers.approvals.answer(mac.peers.approvals.list()[0]?.id ?? "x", true)).toThrow();
    expect(mac.created).toHaveLength(0);
    // The asker gone from the server it asked through: withdrawn from both, though the Mac's other server is still up.
    const again = start(web.peers, "claude:w1", { computer: "runner-mac-gavins-mbp", project: "/p/app" });
    await until(() => mac.peers.approvals.size === 1);
    mac.port.gotRunners("cloud", []);
    expect(mac.peers.approvals.size).toBe(0);
    expect(mac.hello("primary").peerStarts).toBeUndefined();
    expect((await again).isError).toBe(true);
  });

  test("one host under two ids (one per server) asks under each, and the limits for all still bound it", async () => {
    const mac = runner("runner-local", [], { ids: { cloud: "runner-mac-gavins-mbp" }, cloud: ["cloud"] });
    const dev = runner("runner-dev", [row("claude:d1", "Dev work")], { ids: { cloud: "runner-devbox" }, cloud: ["cloud"] });
    const h3 = runner("runner-h3", [row("claude:h1", "H3 work")]);
    const h4 = runner("runner-h4", [row("claude:h4", "H4 work")]);
    link([mac, dev, h3, h4], "primary");
    link([mac, dev], "cloud");
    const ask = (who: R, from: string, computer: string) => start(who.peers, from, { computer, project: "/p/app" });
    const waiting = [ask(dev, "claude:d1", "runner-local"), ask(dev, "claude:d1", "runner-local"), ask(dev, "claude:d1", "runner-mac-gavins-mbp"), ask(dev, "claude:d1", "runner-mac-gavins-mbp")];
    await until(() => mac.peers.approvals.size === 2 * PENDING_PER_SOURCE);
    expect(new Set(mac.peers.approvals.list().map((r) => r.fromRunner.id))).toEqual(new Set(["runner-dev", "runner-devbox"]));
    expect((await ask(dev, "claude:d1", "runner-mac-gavins-mbp")).text).toContain("already wait for the person");
    // Another computer fills what waits for all.
    waiting.push(ask(h3, "claude:h1", "runner-local"), ask(h3, "claude:h1", "runner-local"));
    await until(() => mac.peers.approvals.size === PENDING_MAX);
    expect((await ask(h4, "claude:h4", "runner-local")).text).toContain(`${PENDING_MAX} requests to start sessions here already wait`);
    mac.peers.approvals.stop();
    await Promise.all(waiting);
  });

  test("asks from all computers in ten minutes are capped, however many ids they come under", () => {
    let t = 0;
    const a = new StartApprovals({ changed: () => {}, now: () => t });
    let got = 0;
    let why = "";
    for (const id of ["runner-a", "runner-b", "runner-c", "runner-d"])
      for (let i = 0; i < ASKS_PER_SOURCE; i++) {
        const s = a.reserve(id);
        if ("why" in s) why = s.why;
        else got++, s.release();
      }
    expect(got).toBe(ASKS_ALL);
    expect(why).toContain(`at most ${ASKS_ALL} from all computers`);
    // Ten minutes on: asking again.
    t += 10 * 60_000;
    expect("release" in a.reserve("runner-e")).toBe(true);
  });

  test("the limits count the asking computer whichever server shows it", async () => {
    const { mac, web } = twoServers();
    const waiting = [0, 1].map(() => start(web.peers, "claude:w1", { computer: "runner-mac-gavins-mbp", project: "/p/app" }));
    await until(() => mac.peers.approvals.size === PENDING_PER_SOURCE);
    const r = await start(web.peers, "claude:w1", { computer: "runner-mac-gavins-mbp", project: "/p/app" });
    expect(r.text).toContain("already wait for the person");
    mac.peers.approvals.stop();
    await Promise.all(waiting);
  });
});
