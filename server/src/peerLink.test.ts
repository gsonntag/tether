// Peer links through the relay (shared/peerLink.ts): which runners each one is told it can reach,
// and frames forwarded only between one person's runners, and only where peer links are on (the
// desktop app's local mode).

import { describe, expect, test } from "bun:test";
import { PROTOCOL_VERSION, type RunnerInfo } from "../../shared/protocol";
import { peerLinksFrom, Relay, type Socket } from "./relay";

class FakeSocket implements Socket {
  sent: any[] = [];
  send(data: string) {
    this.sent.push(JSON.parse(data));
    return 1;
  }
  close() {}
  take(t: string) {
    const out = this.sent.filter((m) => m.t === t);
    this.sent = [];
    return out;
  }
}

const info = (id: string): Omit<RunnerInfo, "connectedAt"> => ({ id, name: id === "runner-local" ? "This Mac" : id, hostname: "h", version: "0", protocol: PROTOCOL_VERSION, harnesses: [] });

function setup(o: { peerLinks?: boolean; owners?: Map<string, Set<string>> } = {}) {
  const relay = new Relay({ peerLinks: o.peerLinks ?? true, owners: o.owners ?? null });
  // As in local mode: each runner's token is named for it (runnerIds.ts).
  const join = (id: string, token = id) => {
    const s = new FakeSocket();
    relay.addRunner(s, token);
    relay.onRunnerMessage(s, { t: "hello", runner: info(id) });
    return s;
  };
  return { relay, join };
}

const req = { k: "req" as const, rid: "r1", op: "list" as const, args: {} };

describe("peer links", () => {
  test("each runner is told the others it can reach, as they come and go", () => {
    const { relay, join } = setup();
    const mac = join("runner-local");
    expect(mac.take("peerRunners")).toEqual([{ t: "peerRunners", runners: [] }]);
    const dev = join("runner-dev");
    expect(mac.take("peerRunners")).toEqual([{ t: "peerRunners", runners: [{ id: "runner-dev", name: "runner-dev" }] }]);
    expect(dev.take("peerRunners")).toEqual([{ t: "peerRunners", runners: [{ id: "runner-local", name: "This Mac" }] }]);
    relay.removeRunner(dev);
    expect(mac.take("peerRunners")).toEqual([{ t: "peerRunners", runners: [] }]);
  });

  test("a frame goes to the runner it names, marked with where it came from", () => {
    const { relay, join } = setup();
    const mac = join("runner-local");
    const dev = join("runner-dev");
    dev.take("peer");
    relay.onRunnerMessage(mac, { t: "peer", to: "runner-dev", m: req });
    expect(dev.take("peer")).toEqual([{ t: "peer", from: "runner-local", m: req }]);
    relay.onRunnerMessage(dev, { t: "peer", to: "runner-local", m: { k: "res", rid: "r1", ok: true, data: { rows: [] } } });
    expect(mac.take("peer")).toEqual([{ t: "peer", from: "runner-dev", m: { k: "res", rid: "r1", ok: true, data: { rows: [] } } }]);
  });

  test("a start request is marked with the connection it came on, whatever it says inside; a host's token can't be the Mac", () => {
    const { relay, join } = setup();
    const mac = join("runner-local");
    const dev = join("runner-dev");
    const start = { k: "req" as const, rid: "r2", op: "start" as const, args: { from: { id: "claude:x@runner-local" }, fromMac: true } };
    mac.take("peer");
    relay.onRunnerMessage(dev, { t: "peer", to: "runner-local", m: start });
    expect(mac.take("peer")).toEqual([{ t: "peer", from: "runner-dev", m: start }]);
    // A host's token claiming the Mac's id is refused at hello: its frames go nowhere.
    const rogue = new FakeSocket();
    relay.addRunner(rogue, "runner-dev2");
    relay.onRunnerMessage(rogue, { t: "hello", runner: info("runner-local") });
    relay.onRunnerMessage(rogue, { t: "peer", to: "runner-dev", m: start });
    expect(dev.take("peer")).toEqual([]);
    expect(relay.runnerList().find((r) => r.id === "runner-local")).toBeTruthy();
    relay.onRunnerMessage(mac, { t: "peer", to: "runner-dev", m: start });
    expect(dev.take("peer")).toEqual([{ t: "peer", from: "runner-local", m: start }]);
  });

  test("an offline runner, itself, or another person's: the request is answered with an error, nothing forwarded", () => {
    const { relay, join } = setup({ owners: new Map([["runner-local", new Set(["me"])], ["runner-other", new Set(["someone"])]]) });
    const mine = join("runner-local");
    const theirs = join("runner-other");
    expect(mine.take("peerRunners")).toEqual([{ t: "peerRunners", runners: [] }]);
    for (const to of ["runner-gone", "runner-local", "runner-other"]) {
      relay.onRunnerMessage(mine, { t: "peer", to, m: req });
      expect(mine.take("peer")).toEqual([{ t: "peer", from: to, m: { k: "res", rid: "r1", ok: false, error: "That computer isn't connected." } }]);
    }
    expect(theirs.take("peer")).toEqual([]);
  });

  test("off (the cloud app): no runner lists, and requests are refused", () => {
    const { relay, join } = setup({ peerLinks: false });
    const a = join("runner-a");
    const b = join("runner-b");
    expect(a.take("peerRunners")).toEqual([]);
    relay.onRunnerMessage(a, { t: "peer", to: "runner-b", m: req });
    expect(b.take("peer")).toEqual([]);
    expect(a.take("peer")).toEqual([{ t: "peer", from: "runner-b", m: { k: "res", rid: "r1", ok: false, error: "Sessions on other computers can be reached only through Tether on your Mac, or through the web app once its owner turns peer links on (TETHER_PEER_LINKS=1)." } }]);
  });
});

describe("TETHER_PEER_LINKS (the web app)", () => {
  test("off unless set to 1: cross-computer messaging is opt in", () => {
    expect(peerLinksFrom({})).toBe(false);
    expect(peerLinksFrom({ TETHER_PEER_LINKS: "" })).toBe(false);
    expect(peerLinksFrom({ TETHER_PEER_LINKS: "0" })).toBe(false);
    expect(peerLinksFrom({ TETHER_PEER_LINKS: "1" })).toBe(true);
  });

  test("anything else refuses to start", () => {
    for (const v of ["true", "on", "yes", " 1", "2"]) expect(() => peerLinksFrom({ TETHER_PEER_LINKS: v })).toThrow(/TETHER_PEER_LINKS/);
  });
});

describe("desktop notifications", () => {
  const notice = { kind: "finished" as const, title: "app · Claude", body: "Finished.", sessionId: "claude:a", tag: "end-claude:a" };
  const browser = (relay: Relay) => {
    const s = new FakeSocket();
    relay.addBrowser(s, { name: "owner", email: "" }, PROTOCOL_VERSION, "owner");
    return s;
  };

  test("a runner's notice goes to the browsers (the desktop app) with its runner", () => {
    const relay = new Relay({ appNotices: true });
    const mac = new FakeSocket();
    relay.addRunner(mac, "runner-local");
    relay.onRunnerMessage(mac, { t: "hello", runner: info("runner-local") });
    const app = browser(relay);
    app.sent = [];
    relay.onRunnerMessage(mac, { t: "notify", n: notice });
    expect(app.take("notify")).toEqual([{ t: "notify", runnerId: "runner-local", n: notice }]);
  });

  test("off (the cloud app): nothing goes out", () => {
    const relay = new Relay({});
    const r = new FakeSocket();
    relay.addRunner(r, "runner-a");
    relay.onRunnerMessage(r, { t: "hello", runner: info("runner-a") });
    const app = browser(relay);
    app.sent = [];
    relay.onRunnerMessage(r, { t: "notify", n: notice });
    expect(app.take("notify")).toEqual([]);
  });
});
