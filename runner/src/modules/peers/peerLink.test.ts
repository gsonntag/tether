// Sessions on two of the person's computers talking (shared/peerLink.ts): two runners' peers
// modules, each with a real PeerPort, joined by a fake server that forwards their frames.

import { describe, expect, test } from "bun:test";
import type { Msg, SessionSummary } from "../../../../shared/transcript";
import { isMacPeer, parsePeerFrame, parsePeerRunners, remoteId, splitRemote } from "../../../../shared/peerLink";
import { parseSessionMessage } from "../../../../shared/fromTether";
import { claudeMove } from "../../adapters/claude/move";
import { PeerPort } from "../../core/peerPort";
import { Peers } from "./index";

const row = (id: string, title: string, o: Partial<SessionSummary> = {}): SessionSummary => ({ id, harness: "claude", nativeId: id.split(":")[1]!, projectPath: "/p/app", title, mode: "live", status: "idle", updatedAt: 0, ...o });

/** One runner: its sessions (every one asks first unless `modes` says), what it queued, its peers module. */
function runner(runnerId: string, rows: SessionSummary[], modes: Record<string, string> = {}) {
  const queued: { to: string; text: string; id: string }[] = [];
  const notices: { id: string; text: string }[] = [];
  const recent = new Map<string, Msg[]>();
  let n = 0;
  const look = (id: string) => {
    const s = rows.find((r) => r.id === id);
    return s ? ({ summary: s, status: s.status, requests: [], state: { mode: s.mode, queue: [], permissionMode: modes[id] ?? "default" } as any, busy: false, background: false }) : undefined;
  };
  const port = new PeerPort(() => false);
  const ctx: any = {
    runnerId,
    peerLink: port,
    // The person let other computers' agents message here (off by default: peerStart.test.ts).
    peerAccess: () => "message",
    log: () => {},
    session: look,
    sessions: {
      list: () => rows,
      open: async (id: string) => look(id) ?? Promise.reject(new Error("none")),
      adapters: () => [{ id: "claude", move: claudeMove }],
      queue: async (to: string, text: string) => {
        const id = `${runnerId}-q${++n}`;
        queued.push({ to, text, id });
        return { id };
      },
      notice: async (id: string, m: Msg) => void notices.push({ id, text: (m.parts[0] as any).text }),
      recent: async (id: string) => recent.get(id) ?? [],
    },
  };
  const peers = new Peers(ctx);
  port.onRequest((r, op, args) => peers.fromRemote(r, op, args));
  return { runnerId, port, peers, queued, notices, recent };
}

/** The server between them: frames go to the other runner (a tick later, as over a socket). */
function link(a: ReturnType<typeof runner>, b: ReturnType<typeof runner>, names = { [a.runnerId]: "This Mac", [b.runnerId]: "dev" }) {
  const wire = (from: ReturnType<typeof runner>, to: ReturnType<typeof runner>) => (_u: string, m: any) => {
    if (m.t !== "peer" || m.to !== to.runnerId) return false;
    const f = parsePeerFrame(JSON.parse(JSON.stringify(m.m)));
    if (f) queueMicrotask(() => to.port.gotFrame("primary", from.runnerId, f));
    return true;
  };
  (a.port as any).sendFrame = wire(a, b);
  (b.port as any).sendFrame = wire(b, a);
  a.port.gotRunners("primary", [{ id: b.runnerId, name: names[b.runnerId]! }]);
  b.port.gotRunners("primary", [{ id: a.runnerId, name: names[a.runnerId]! }]);
}

const call = (p: Peers, from: string, tool: string, args: Record<string, unknown>) => p.call({ from, tool, args } as any);

describe("peer link frames", () => {
  test("frames and runner lists parse; anything else doesn't", () => {
    expect(parsePeerFrame({ k: "req", rid: "1", op: "list", args: {} })).toEqual({ k: "req", rid: "1", op: "list", args: {} });
    expect(parsePeerFrame({ k: "req", rid: "1", op: "rm -rf", args: {} })).toBeNull();
    expect(parsePeerFrame({ k: "res", rid: "1", ok: false, error: "no" })).toEqual({ k: "res", rid: "1", ok: false, error: "no" });
    expect(parsePeerFrame({ k: "res", rid: "", ok: true })).toBeNull();
    expect(parsePeerRunners([{ id: "runner-dev", name: "dev" }])).toEqual([{ id: "runner-dev", name: "dev" }]);
    expect(parsePeerRunners([{ id: 3 }])).toBeNull();
  });
  test("a session on another runner is <id>@<runner>; a title with @ isn't one", () => {
    expect(remoteId("claude:abc", "runner-dev")).toBe("claude:abc@runner-dev");
    expect(splitRemote("claude:abc@runner-dev")).toEqual({ sessionId: "claude:abc", runner: "runner-dev" });
    expect(splitRemote("claude:abc")).toEqual({ sessionId: "claude:abc" });
    expect(splitRemote("mail me@home")).toEqual({ sessionId: "mail me@home" });
  });
});

describe("sessions on two computers", () => {
  test("tether_sessions lists the other computer's sessions by <id>@<runner>", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work"), row("claude:m2", "Mac other")]);
    const dev = runner("runner-dev", [row("claude:d1", "Dev server"), row("claude:d2", "Old", { archived: true })]);
    link(mac, dev);
    const out = (await call(mac.peers, "claude:m1", "tether_sessions", {})).text;
    expect(out).toContain("On this computer:\n- claude:m2");
    expect(out).toContain("On dev (@runner-dev):\n- claude:d1@runner-dev · \"Dev server\"");
    // Archived ones can't be messaged, here or there.
    expect(out).not.toContain("claude:d2");
  });

  test("a message goes to the other computer's session, marked as from <id>@<runner>, and the answer comes back the same way", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work")]);
    const dev = runner("runner-dev", [row("claude:d1", "Dev server")]);
    link(mac, dev);
    const sent = await call(mac.peers, "claude:m1", "tether_send", { to: "claude:d1@runner-dev", text: "Is the API up?" });
    expect(sent.isError).toBeFalsy();
    expect(sent.text).toMatch(/^Sent to "Dev server" \(claude:d1@runner-dev\) on dev\. It's idle/);
    expect(dev.queued).toHaveLength(1);
    const got = parseSessionMessage(dev.queued[0]!.text)!;
    expect(got).toMatchObject({ sessionId: "claude:m1@runner-local", title: "Mac work (on This Mac)", text: "Is the API up?" });
    expect(dev.queued[0]!.text).toContain('To answer, use tether_send with to "claude:m1@runner-local"');
    // dev answers the name it was given; the runner is found by its id or its name.
    const back = await call(dev.peers, "claude:d1", "tether_send", { to: got.sessionId, text: "Yes, on 8080." });
    expect(back.isError).toBeFalsy();
    expect(parseSessionMessage(mac.queued[0]!.text)).toMatchObject({ sessionId: "claude:d1@runner-dev", text: "Yes, on 8080." });
    const byName = await call(mac.peers, "claude:m1", "tether_send", { to: "claude:d1@dev", text: "Thanks." });
    expect(byName.isError).toBeFalsy();
  });

  test("tether_ask waits for the other session's turn and returns its answer", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work")]);
    const dev = runner("runner-dev", [row("claude:d1", "Dev server")]);
    link(mac, dev);
    const answer = call(mac.peers, "claude:m1", "tether_ask", { to: "claude:d1@runner-dev", text: "Which port?", timeout_minutes: 1 });
    await Bun.sleep(10);
    expect(dev.queued).toHaveLength(1);
    const q = dev.queued[0]!;
    dev.peers.queueGone("claude:d1", q.id, "sent", q.text);
    const origin = parseSessionMessage(q.text)!;
    dev.recent.set("claude:d1", [
      { id: "u", role: "user", ts: 1, parts: [{ type: "text", text: origin.text }], origin: { kind: "session", sessionId: origin.sessionId, name: origin.title } },
      { id: "a", role: "assistant", ts: 2, parts: [{ type: "text", text: "8080." }] },
    ] as Msg[]);
    await dev.peers.turnEnded("claude:d1");
    const r = await answer;
    expect(r.isError).toBeFalsy();
    expect(r.text).toBe('"Dev server" (claude:d1@runner-dev) answered:\n\n8080.');
  });

  test("the permission rule holds across computers: a stricter session can't reach a looser one", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Planner")], { "claude:m1": "plan" });
    const dev = runner("runner-dev", [row("claude:d1", "Dev server")], { "claude:d1": "acceptEdits" });
    link(mac, dev);
    const r = await call(mac.peers, "claude:m1", "tether_send", { to: "claude:d1@runner-dev", text: "Delete the build folder." });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/doesn't have permission to message "Dev server"/);
    expect(dev.queued).toHaveLength(0);
    // The sender's transcript says why.
    expect(mac.notices[0]?.text).toMatch(/Tether held back a message/);
  });

  test("no link (Tether on the Mac closed), or a computer that isn't connected: it says so, nothing is sent", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work")]);
    const r = await call(mac.peers, "claude:m1", "tether_send", { to: "claude:d1@runner-dev", text: "hi" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/only while Tether on the person's Mac is open/);
    // Its own sessions list as before, with no sections.
    expect((await call(mac.peers, "claude:m1", "tether_sessions", {})).text).toBe("There are no other sessions.");
  });

  test("a runner can't speak for another runner's session", async () => {
    const dev = runner("runner-dev", [row("claude:d1", "Dev server")]);
    await expect(dev.peers.fromRemote({ id: "runner-local", name: "This Mac" }, "deliver", { to: "claude:d1", text: "hi", from: { id: "claude:x@runner-other", title: "X", level: 4 } })).rejects.toThrow(/its own session/);
    expect(dev.queued).toHaveLength(0);
  });
});

describe("notify_person", () => {
  test("an agent's note goes to the desktop app's notifications; empty or long ones don't", async () => {
    const mac = runner("runner-local", [row("claude:m1", "Mac work")]);
    const sent: [string, string][] = [];
    (mac.peers as any).ctx.notifyPerson = (id: string, m: string) => sent.push([id, m]);
    expect((await call(mac.peers, "claude:m1", "notify_person", { message: "The deploy is done." })).isError).toBeFalsy();
    expect(sent).toEqual([["claude:m1", "The deploy is done."]]);
    expect((await call(mac.peers, "claude:m1", "notify_person", { message: "  " })).isError).toBe(true);
    expect((await call(mac.peers, "claude:m1", "notify_person", { message: "x".repeat(600) })).isError).toBe(true);
    expect(sent).toHaveLength(1);
  });
});

describe("the port with several servers (foliation-signin T8)", () => {
  test("which sender is the Mac: runner-local through a local server, runner-mac-* through a cloud app's, nothing else", () => {
    expect(isMacPeer("runner-local", false)).toBe(true);
    expect(isMacPeer("runner-mac-gavins-mbp", false)).toBe(false);
    expect(isMacPeer("runner-mac-gavins-mbp", true)).toBe(true);
    for (const id of ["runner-local", "runner-mac", "runner-mac-", "runner-mac-x:2", "runner-macx", "runner-mac-X", "runner-mac-x\n", "xrunner-mac-x", "runner"]) expect(isMacPeer(id, true)).toBe(false);
  });

  test("a request's args are made for the server it goes through; `through` pins that server", async () => {
    const sent: { u: string; m: any }[] = [];
    const port = new PeerPort((u, m) => (sent.push({ u, m }), true));
    port.gotRunners("cloud", [{ id: "runner-dev", name: "dev" }]);
    void port.request("runner-dev", "list", (via) => ({ via }), 50).catch(() => {});
    void port.request("runner-dev", "cancelStart", { ticket: "t" }, 50, "primary").catch(() => {});
    expect(sent.map((x) => [x.u, x.m.m.op, x.m.m.args])).toEqual([
      ["cloud", "list", { via: "cloud" }],
      ["primary", "cancelStart", { ticket: "t" }],
    ]);
    // An answer counts only from the server it was asked through.
    const asked = port.request("runner-dev", "list", {}, 200);
    const rid = sent.at(-1)!.m.m.rid;
    port.gotFrame("primary", "runner-dev", { k: "res", rid, ok: true, data: "wrong way" });
    port.gotFrame("cloud", "runner-dev", { k: "res", rid, ok: true, data: "ok" });
    expect(await asked).toBe("ok");
  });
});
