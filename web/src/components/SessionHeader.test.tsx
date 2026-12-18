(globalThis as any).location ??= { protocol: "http:", host: "localhost" };
(globalThis as any).document ??= { addEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {} };
(globalThis as any).requestAnimationFrame ??= () => 0;

import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { AccountSource } from "../../../shared/credentials";
import type { LiveState, SessionSummary } from "../../../shared/transcript";

const { clearAccountLabelCache, seedAccountLabelCache } = await import("../accountLabel");
const { useStore } = await import("../store");
const { ContextRing, SessionControls, SessionHeader } = await import("./SessionHeader");

afterEach(() => {
  clearAccountLabelCache();
  useStore.setState({ link: "connecting", runners: [] });
});

const session = { id: "claude:a", harness: "claude", nativeId: "a", projectPath: "/p", title: "T", mode: "live", status: "idle", updatedAt: 0 } as unknown as SessionSummary;
const state = { mode: "live", status: "idle", requests: [], queue: [], model: "haiku", fallbackChain: { enabled: true, active: 1, steps: [{ harness: "claude", source: "plan", model: "opus" }, { harness: "antigravity", source: "plan", model: "m" }] } } as unknown as LiveState;

function render(s: SessionSummary, st: LiveState = state) {
  // The title row, and the settings that sit in the composer's bar.
  return renderToStaticMarkup(
    <>
      <SessionHeader runnerId="r" session={s} state={st} children={[]} />
      <SessionControls runnerId="r" session={s} state={st} />
    </>,
  );
}

test("the fallback chain is in the plan menu, not a chip of its own", () => {
  expect(render(session)).not.toContain("t-fallback-chip");
});

test("subagents and side chats have no fallback chain chip", () => {
  expect(render({ ...session, parentSessionId: "claude:p" })).not.toContain("t-fallback-chip");
  expect(render({ ...session, sideOf: "claude:p" })).not.toContain("t-fallback-chip");
});

test("an owner's Next: chip shows the account name instead of the hex label (G8)", () => {
  const acc: AccountSource = "account:3f2a9c1e-1111-4222-8333-444444444444";
  useStore.setState({
    link: "open",
    runners: [{ id: "r", name: "R", online: true, access: "manage", harnesses: ["claude"], projects: [] } as any],
  });
  seedAccountLabelCache("r", "claude", {
    labels: { [acc]: "Work · Max" },
    entries: { [acc]: { name: "Work", detail: "Max", label: "Work · Max" } },
    probes: { [acc]: "signedIn" },
  });
  const nextState: LiveState = {
    mode: "live",
    status: "running",
    requests: [],
    queue: [],
    model: "sonnet",
    billing: { kind: "plan", label: "Claude plan" },
    nextBilling: { kind: "plan", label: "Claude plan · 3f2a9c1e", source: acc },
  };
  const ownerHtml = render(session, nextState);
  expect(ownerHtml).toContain("Next: Work · Max");
  expect(ownerHtml).not.toContain("3f2a9c1e");

  // Idle session with nextBilling renders owner account label on BillingChip too.
  const idleHtml = render(session, { ...nextState, status: "idle" });
  expect(idleHtml).toContain("Work · Max");
  expect(idleHtml).not.toContain("3f2a9c1e");

  // Drive user keeps the opaque runner label.
  useStore.setState({
    runners: [{ id: "r", name: "R", online: true, access: "drive", harnesses: ["claude"], projects: [] } as any],
  });
  const driveHtml = render(session, nextState);
  expect(driveHtml).toContain("Next: Claude plan · 3f2a9c1e");
  expect(driveHtml).not.toContain("Work · Max");
});

test("an owner's chip keeps the account name beside plan limits (G8)", () => {
  useStore.setState({ link: "open", runners: [{ id: "r", name: "R", online: true, access: "manage", harnesses: ["claude"], projects: [] } as any] });
  seedAccountLabelCache("r", "claude", { labels: { subscription: "Work · Max" }, entries: {}, probes: {} });
  const now = Date.now();
  const st = { ...state, fallbackChain: undefined, billing: { kind: "plan", label: "Claude plan" },
    plan: { fiveHour: { percent: 40, resetsAt: now + 3_600_000 } } } as unknown as LiveState;
  const html = render(session, st);
  expect(html).toContain("40%");
  // In the composer's bar the account goes by its short name; the whole one is its tooltip and label.
  expect(html).toContain(`t-chip-account">Work<`);
  expect(html).toContain("Work · Max");
});

test("with no composer (a subagent, a read-only harness) the header line says what it runs on", () => {
  const st = { ...state, fallbackChain: undefined, billing: { kind: "plan", label: "Claude plan" }, effort: "high", permissionMode: "default" } as unknown as LiveState;
  const child = renderToStaticMarkup(<SessionHeader runnerId="r" session={{ ...session, parentSessionId: "claude:p" }} state={st} children={[]} />);
  expect(child).toContain("t-header-meta");
  expect(child).toContain("Claude plan");
  const ro = renderToStaticMarkup(<SessionHeader runnerId="r" session={session} state={st} children={[]} capabilities={{ canSteer: false, terminal: "none", subagents: { view: false, stop: false, steer: false }, transcriptOnly: "Read only." } as any} />);
  expect(ro).toContain("Claude plan");
  expect(ro).toMatch(/t-settings-chip[^>]*>[^<]*High/);
  // a main session with a composer keeps them in the composer, not here
  expect(renderToStaticMarkup(<SessionHeader runnerId="r" session={session} state={st} children={[]} />)).not.toContain("Claude plan");
});

test("a session shared to view only shows its source and settings, read-only, on the header line", () => {
  const st = { ...state, fallbackChain: undefined, billing: { kind: "plan", label: "Claude plan" }, effort: "high", permissionMode: "default" } as unknown as LiveState;
  const html = renderToStaticMarkup(<SessionHeader runnerId="r" session={session} state={st} children={[]} viewOnly capabilities={{ canSteer: true, terminal: "handoff", subagents: { view: true, stop: true, steer: false }, sourceSwitch: true } as any} />);
  expect(html).toContain("Claude plan");
  expect(html).toMatch(/t-settings-chip[^>]*>[^<]*High/);
  // nothing to switch: the chip has no source menu
  expect(html).not.toContain("t-source-chip");
});

// The context ring compacts (web/src/compact.ts).
const full = { used: 164_000, total: 200_000 };

test("the ring shows whenever the context is known: quiet, then amber from 70%, red from 90%", () => {
  const low = renderToStaticMarkup(<ContextRing context={{ used: 46_000, total: 200_000 }} compact={{ go() {} }} />);
  expect(low).toContain("23%");
  expect(low).toContain('title="46k of 200k context · Click to compact"');
  expect(low).not.toMatch(/t-context-ring (warn|full)/);
  expect(renderToStaticMarkup(<ContextRing context={{ used: 1_000, total: 200_000 }} />)).toContain("1%");
  expect(renderToStaticMarkup(<ContextRing context={{ used: 140_000, total: 200_000 }} />)).toContain("t-context-ring warn");
  expect(renderToStaticMarkup(<ContextRing context={full} />)).toContain("82%");
  expect(renderToStaticMarkup(<ContextRing context={{ used: 190_000, total: 200_000 }} />)).toContain("t-context-ring full");
  // The boundaries: amber from exactly 70%, red from exactly 90%.
  const cls = (used: number) => renderToStaticMarkup(<ContextRing context={{ used, total: 200_000 }} />).match(/t-context-ring(?: (warn|full))?/)![1] ?? "";
  expect([cls(138_000), cls(140_000), cls(178_000), cls(180_000)]).toEqual(["", "warn", "warn", "full"]);
});

test("an unknown context shows nothing, never a made-up 0%", () => {
  expect(renderToStaticMarkup(<ContextRing compact={{ go() {} }} />)).toBe("");
  expect(renderToStaticMarkup(<ContextRing context={{ used: 0, total: 200_000 }} compact={{ go() {} }} />)).toBe("");
  expect(renderToStaticMarkup(<ContextRing context={{ used: 5_000, total: 0 }} />)).toBe("");
  const html = render(session, { ...state, context: { used: 0, total: 200_000 } });
  expect(html).not.toContain("t-context");
  expect(html).not.toContain("0%");
});

test("the ring sits after the settings, out of their sideways scroller, and the header keeps no row for it", () => {
  const html = render(session, { ...state, context: { used: 46_000, total: 200_000 } });
  expect(html).toMatch(/data-testid="session-settings".*<\/div><div class="t-chips t-context-slot"><span [^>]*class="t-chip t-context-ring t-chip-info"/s);
  // The header's meta line is for where it came from, subagents and side chats: none here.
  expect(html).not.toContain("t-header-meta");
});

test("with nothing to compact with (view only, a subagent, an older runner) the ring is no button", () => {
  const html = renderToStaticMarkup(<ContextRing context={full} />);
  expect(html).not.toContain("<button");
  expect(html).toContain('aria-label="Context 82% full"');
  // A session's settings with no compact: its ring as before.
  expect(render(session, { ...state, context: full })).not.toContain("Click to compact");
  // A subagent has no settings, ring or not.
  expect(renderToStaticMarkup(<SessionControls runnerId="r" session={{ ...session, parentSessionId: "claude:p" }} state={{ ...state, context: full }} compact={{ go() {} }} />)).toBe("");
});

test("the ring is a button that compacts", () => {
  const html = renderToStaticMarkup(<SessionControls runnerId="r" session={session} state={{ ...state, context: full }} compact={{ go() {} }} />);
  expect(html).toMatch(/<button[^>]*aria-label="Context 82% full: compact"/);
  expect(html).toContain('title="164k of 200k context · Click to compact"');
  // Mid-turn it waits, as a typed /compact does.
  expect(renderToStaticMarkup(<ContextRing context={full} compact={{ go() {}, after: "this turn" }} />)).toContain("Click to compact after this turn");
});

test("pressing the ring compacts, unless it has to wait", () => {
  let pressed = 0;
  const press = (el: any) => el.props.onClick();
  press(ContextRing({ context: full, compact: { go: () => void pressed++ } }));
  expect(pressed).toBe(1);
  const waiting = ContextRing({ context: full, compact: { go: () => void pressed++, wait: "Compacting is already on its way" } }) as any;
  expect(waiting.props["aria-disabled"]).toBe(true);
  expect(waiting.props.title).toBe("164k of 200k context · Compacting is already on its way");
  press(waiting);
  expect(pressed).toBe(1);
});
