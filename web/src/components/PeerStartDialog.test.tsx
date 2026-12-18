import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PeerStartRequest } from "../../../shared/peerLink";
import type { KnownRunner } from "../runners";

(globalThis as any).location ??= { protocol: "http:", host: "localhost" };
(globalThis as any).document ??= { addEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {} };
(globalThis as any).requestAnimationFrame ??= () => 0;

const { PeerStartRequestView, waitingStarts, computerName, PROMPT_PREVIEW } = await import("./PeerStartDialog");

const req = (o: Partial<PeerStartRequest> = {}): PeerStartRequest => ({
  id: "ps-1",
  fromRunner: { id: "runner-dev", name: "dev" },
  fromSession: { id: "claude:d1@runner-dev", title: "Fix the build" },
  folder: "/Users/me/site",
  harness: "claude",
  model: "opus",
  mode: "acceptEdits",
  modeWords: "edits without asking, asks for commands",
  source: "subscription",
  prompt: "Run the tests and fix what fails.",
  at: 1_000,
  expiresAt: 1_000 + 10 * 60_000,
  ...o,
});
const runner = (id: string, o: Partial<KnownRunner> = {}): KnownRunner => ({ id, name: id === "runner-local" ? "Local" : id, hostname: "h", version: "0", protocol: 1, harnesses: [], online: true, lastSeen: 1, ...o });

test("what the person approves: who asks, where, on what, with what permissions and billing, and the first message", () => {
  const html = renderToStaticMarkup(<PeerStartRequestView start={{ runner: { id: "runner-local", name: "Local" }, req: req({ title: "Site fix", effort: "high" }) }} />);
  expect(html).toContain("An agent on <strong>dev (runner-dev)</strong>, not you, asks to start a new session on <strong>Local (runner-local)</strong>");
  expect(html).toContain("“Fix the build” <code>claude:d1@runner-dev</code>");
  expect(html).toContain("As dev says: Tether can check which computer asks, not which of its sessions.");
  expect(html).toContain("<code>/Users/me/site</code>");
  expect(html).toContain("Claude Code · opus · high effort");
  expect(html).toContain("acceptEdits mode: edits without asking, asks for commands");
  expect(renderToStaticMarkup(<PeerStartRequestView start={{ runner: { id: "runner-local", name: "Local" }, req: req({ askerSays: "full access, never asks" }) }} />)).toContain("No looser than this computer&#x27;s default, nor the asking session (it says: full access, never asks).");
  expect(html).toContain("<dd>subscription</dd>");
  expect(html).toContain("<dd>Site fix</dd>");
  expect(html).toContain("Run the tests and fix what fails.");
  expect(html).toContain("declined by itself 10 minutes after it was asked");
  expect(html).not.toContain("Show all");
});

test("an API key is called out; a long first message is cut until expanded; a worktree is named", () => {
  const long = "x".repeat(PROMPT_PREVIEW + 50);
  const start = { runner: { id: "runner-local", name: "Local" }, req: req({ source: "anthropic", apiKey: true, prompt: long, worktree: "new" }) };
  const cut = renderToStaticMarkup(<PeerStartRequestView start={start} onExpand={() => {}} />);
  expect(cut).toContain('class="t-peer-start-warn">anthropic: an API key, billed per use');
  expect(cut).toContain(`${"x".repeat(PROMPT_PREVIEW)}…`);
  expect(cut).not.toContain("x".repeat(PROMPT_PREVIEW + 1));
  expect(cut).toContain(`Show all (${long.length.toLocaleString()} characters)`);
  expect(cut).toContain("in a new worktree");
  expect(cut).toContain("Show all to read the whole message before approving.");
  const all = renderToStaticMarkup(<PeerStartRequestView start={start} expanded onExpand={() => {}} />);
  expect(all).toContain(long);
  expect(all).toContain("Show less");
});

test("waiting starts: connected runners' only, oldest first by when this window saw them; impossible, stale, muted and excess ones left out", () => {
  const seen = new Map([["runner-dev\u0000a", 100], ["runner-local\u0000b", 50], ["runner-dev\u0000old", 100 - 13 * 60_000]]);
  const list = waitingStarts(
    [
      // A host's own hello can say anything: its "requests" sort by when this window saw them, not by their `at`.
      runner("runner-local", { peerStarts: [req({ id: "b", at: 5 })] }),
      runner("runner-dev", {
        peerStarts: [
          req({ id: "a", at: -1e300, fromRunner: { id: "runner-h2", name: "h2" } }),
          // The Mac never asks its hosts, and nobody asks itself: fakes.
          req({ id: "fake-mac", fromRunner: { id: "runner-local", name: "Local" } }),
          req({ id: "self", fromRunner: { id: "runner-dev", name: "dev" } }),
          req({ id: "old", fromRunner: { id: "runner-h2", name: "h2" } }),
          ...["c", "d", "e", "f"].map((id) => req({ id, fromRunner: { id: "runner-h2", name: "h2" } })),
        ],
      }),
      runner("runner-gone", { online: false, peerStarts: [req({ id: "stale", at: 1 })] }),
      runner("runner-muted", { peerStarts: [req({ id: "m" })] }),
      runner("runner-x"),
    ],
    seen,
    200,
    new Set(["runner-muted"]),
  );
  expect(list.map((w) => [w.req.id, w.runner.id])).toEqual([["b", "runner-local"], ["a", "runner-dev"], ["c", "runner-dev"], ["d", "runner-dev"]]);
  expect(computerName({ id: "runner-dev", name: "dev" })).toBe("dev (runner-dev)");
  expect(computerName({ id: "runner-dev", name: "runner-dev" })).toBe("runner-dev");
});

test("the dialog can always be left: Later, Escape and ignoring a computer, never only Decline", () => {
  const src = require("node:fs").readFileSync(new URL("./PeerStartDialog.tsx", import.meta.url), "utf8");
  expect(src).toContain('label="Later"');
  expect(src).toContain("onOpenChange={(o) => !o && later()}");
  expect(src).toContain("Ignore requests for");
  // A long first message is read in full before Approve works.
  expect(src).toContain("(first.req.prompt.length > PROMPT_PREVIEW && !readAll)");
});

test("a runner's list reaches the page only as checked: shape, sizes, no hidden characters", async () => {
  const { parsePeerStarts, hasHidden } = await import("../../../shared/peerLink");
  const good = req({ fromRunner: { id: "runner-dev", name: "dev\u202e\u0007box" }, fromSession: { id: "claude:d@runner-dev", title: "a\u200bb" }, extra: "x" } as any);
  const got = parsePeerStarts([good, { ...good, prompt: "x".repeat(20_001) }, { ...good, folder: 3 }, { ...good, prompt: "run\u{E0041}" }, { ...good, prompt: "a\u200bb" }, "junk"]);
  expect(got).toHaveLength(1);
  expect(got[0]!.fromRunner.name).toBe("dev box");
  expect(got[0]!.fromSession.title).toBe("ab");
  expect("extra" in got[0]!).toBe(false);
  expect(parsePeerStarts(Array.from({ length: 30 }, (_, i) => ({ ...good, id: `p${i}` })))).toHaveLength(10);
  expect(hasHidden("tabs\tand\nnewlines are fine")).toBe(false);
  for (const bad of ["\u{E0041}", "\u200b", "\u2066", "\uFE0F", "\u0007", "\u00AD"]) expect(hasHidden(`x${bad}y`)).toBe(true);
});

test("the Mac passing on a chain from another computer (`relayed`) is shown and labelled; its own starts on a host still aren't", () => {
  const mac = { id: "runner-local", name: "Local" };
  const list = waitingStarts(
    [
      runner("runner-dev", {
        peerStarts: [
          req({ id: "relayed", fromRunner: mac, relayed: true, origin: { id: "runner-h2", name: "h2" } }),
          req({ id: "relayed-unknown", fromRunner: mac, relayed: true }),
          // Without `relayed`, the Mac starts on its hosts without asking: a request like this is a fake.
          req({ id: "plain-mac", fromRunner: mac }),
          req({ id: "not-true", fromRunner: mac, relayed: "yes" as any }),
          // Nobody asks itself, relayed or not.
          req({ id: "self", fromRunner: { id: "runner-dev", name: "dev" }, relayed: true }),
        ],
      }),
    ],
    new Map(),
    200,
  );
  expect(list.map((w) => w.req.id)).toEqual(["relayed", "relayed-unknown"]);

  const known = renderToStaticMarkup(<PeerStartRequestView start={{ runner: { id: "runner-dev", name: "dev" }, req: list[0]!.req }} />);
  expect(known).toContain("An agent on <strong>your Mac</strong>, passing on a request that started on <strong>h2 (runner-h2)</strong>, asks to start a new session on <strong>dev (runner-dev)</strong>. Not you: nothing runs unless you approve.");
  expect(known).toContain("<dt>Started on</dt><dd>h2 (runner-h2)");
  expect(known).toContain("As dev reports it: Tether can&#x27;t check where a chain began.");
  const unknown = renderToStaticMarkup(<PeerStartRequestView start={{ runner: { id: "runner-dev", name: "dev" }, req: list[1]!.req }} />);
  expect(unknown).toContain("passing on a request that started on another computer, asks to start a new session on");
  expect(unknown).toContain("<dt>Started on</dt><dd>Another computer");
  // `relayed` on a request from anyone but the Mac doesn't make it the Mac's.
  const fake = renderToStaticMarkup(<PeerStartRequestView start={{ runner: mac, req: req({ relayed: true, origin: { id: "runner-x", name: "x" } }) }} />);
  expect(fake).toContain("An agent on <strong>dev (runner-dev)</strong>, not you,");
  expect(fake).not.toContain("your Mac");
  expect(fake).not.toContain("Started on");
  // A plain request reads as before, with no "Started on".
  const plain = renderToStaticMarkup(<PeerStartRequestView start={{ runner: mac, req: req() }} />);
  expect(plain).not.toContain("Started on");
  expect(plain).not.toContain("passing on");
});

test("`relayed` and its origin survive the server's check, field by field", async () => {
  const { parsePeerStarts } = await import("../../../shared/peerLink");
  const base = req({ fromRunner: { id: "runner-local", name: "Local" } });
  const [a, b, c, d] = parsePeerStarts([
    { ...base, relayed: true, origin: { id: "runner-h2", name: "h2‮", extra: 1 } },
    { ...base, relayed: true, origin: { id: "", name: "x" } },
    { ...base, relayed: "true", origin: { id: "runner-h2", name: "h2" } },
    { ...base, relayed: true, origin: { id: "runner-h2" } },
  ]);
  expect(a!.relayed).toBe(true);
  expect(a!.origin).toEqual({ id: "runner-h2", name: "h2" });
  expect(b!.relayed).toBe(true);
  expect("origin" in b!).toBe(false);
  expect("relayed" in c!).toBe(false);
  expect("origin" in c!).toBe(false);
  expect(d!.origin).toEqual({ id: "runner-h2", name: "runner-h2" });
  // Only the Mac's requests can be relayed.
  const [e] = parsePeerStarts([{ ...req(), relayed: true, origin: { id: "runner-h2", name: "h2" } }]);
  expect("relayed" in e!).toBe(false);
  expect("origin" in e!).toBe(false);
});
