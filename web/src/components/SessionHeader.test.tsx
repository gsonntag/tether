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
const { FallbackViewerDialog } = await import("./FallbackChainDialog");
const { isFallbackViewOnly, SessionHeader } = await import("./SessionHeader");

afterEach(() => {
  clearAccountLabelCache();
  useStore.setState({ link: "connecting", runners: [] });
});

const session = { id: "claude:a", harness: "claude", nativeId: "a", projectPath: "/p", title: "T", mode: "live", status: "idle", updatedAt: 0 } as unknown as SessionSummary;
const state = { mode: "live", status: "idle", requests: [], queue: [], model: "haiku", fallbackChain: { enabled: true, active: 1, steps: [{ harness: "claude", source: "plan", model: "opus" }, { harness: "antigravity", source: "plan", model: "m" }] } } as unknown as LiveState;

function render(s: SessionSummary, st: LiveState = state) {
  return renderToStaticMarkup(<SessionHeader runnerId="r" session={s} state={st} children={[]} />);
}

test("the fallback chain chip sits with the scrolling choices, not beside the source chip", () => {
  const html = render(session);
  const options = html.indexOf('class="t-chip-options"');
  const chip = html.indexOf("t-fallback-chip");
  expect(options).toBeGreaterThan(-1);
  expect(chip).toBeGreaterThan(options);
  expect(html).toContain('<span class="t-chip-key">Fallback</span>');
  expect(html).toContain("2 of 2 · Antigravity");
});

test("fallback chip displays all PR 5 states, owner vs drive labels, API styling, and older-runner fallback (G7, G11)", async () => {
  const accWork: AccountSource = "account:3f2a9c1e-1111-4222-8333-444444444444";
  useStore.setState({
    link: "open",
    runners: [{ id: "r", name: "R", online: true, access: "manage", harnesses: ["claude", "codex"], projects: [] } as any],
  });
  seedAccountLabelCache("r", "claude", {
    labels: { [accWork]: "Work · Max" },
    entries: { [accWork]: { name: "Work", detail: "Max", label: "Work · Max" } },
    probes: { [accWork]: "signedIn" },
  });

  // Off
  const offHtml = render(session, { mode: "live", status: "idle", requests: [], queue: [] });
  expect(offHtml).toContain("Off");

  const multiSteps = [
    { harness: "claude" as const, source: "subscription" as const, model: "opus" },
    { harness: "claude" as const, source: accWork, model: "sonnet" },
    { harness: "claude" as const, source: "anthropic" as const, model: "sonnet" },
  ];

  // On · 3 steps (no active step)
  const onHtml = render(session, {
    mode: "live",
    status: "idle",
    requests: [],
    queue: [],
    fallbackChain: { enabled: true, steps: multiSteps },
  });
  expect(onHtml).toContain("On · 3 steps");

  // 2 of 3 · Work (owner sees account name; drive user sees opaque runner label)
  const stepState: LiveState = {
    mode: "live",
    status: "idle",
    requests: [],
    queue: [],
    fallbackChain: { enabled: true, active: 1, steps: multiSteps },
    fallbackRun: { current: 1, next: 2, steps: { 0: { state: "waiting" }, 1: { state: "active" }, 2: { state: "ready" } } },
  };
  const ownerStepHtml = render(session, stepState);
  expect(ownerStepHtml).toContain("2 of 3 · Work");
  expect(ownerStepHtml).not.toContain("3f2a9c1e");

  useStore.setState({
    runners: [{ id: "r", name: "R", online: true, access: "drive", harnesses: ["claude", "codex"], projects: [] } as any],
  });
  const driveStepHtml = render(session, stepState);
  expect(driveStepHtml).toContain("2 of 3 · Claude plan · 3f2a9c1e");
  expect(driveStepHtml).not.toContain("2 of 3 · Work");

  // API key active step gets t-next-api
  const apiHtml = render(session, {
    mode: "live",
    status: "idle",
    requests: [],
    queue: [],
    fallbackChain: { enabled: true, active: 2, steps: multiSteps },
    fallbackRun: { current: 2, steps: { 0: { state: "waiting" }, 1: { state: "waiting" }, 2: { state: "active" } } },
  });
  expect(apiHtml).toContain("3 of 3 · Anthropic API key");
  expect(apiHtml).toContain("t-fallback-chip t-next-api");

  // Exhausted -> Waiting with and without continueAt
  const continueAt = new Date(2026, 5, 1, 15, 41).getTime();
  const waitTimeStr = new Date(continueAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const waitingTimeHtml = render(session, {
    mode: "live",
    status: "idle",
    requests: [],
    queue: [],
    fallbackChain: { enabled: true, steps: multiSteps, continueOnReset: true },
    fallbackRun: { continueAt, steps: { 0: { state: "waiting" }, 1: { state: "waiting" }, 2: { state: "backoff" } } },
  });
  expect(waitingTimeHtml).toContain(`Waiting · ${waitTimeStr}`);
  expect(waitingTimeHtml).toContain("t-fallback-chip t-chip-info");

  const waitingNoTimeHtml = render(session, {
    mode: "live",
    status: "idle",
    requests: [],
    queue: [],
    fallbackChain: { enabled: true, steps: multiSteps },
    fallbackRun: { steps: { 0: { state: "waiting" }, 1: { state: "waiting" }, 2: { state: "backoff" } } },
  });
  expect(waitingNoTimeHtml).toContain(">Waiting<");

  // Switching... via fallbackWaiting and via LiveState.switching (both with and without fallbackRun for older runners)
  const switchingHtml = render(session, {
    mode: "live",
    status: "idle",
    requests: [],
    queue: [],
    fallbackWaiting: true,
    fallbackChain: { enabled: true, active: 0, steps: multiSteps },
  });
  expect(switchingHtml).toContain("Switching…");
  expect(switchingHtml).toContain("t-fallback-chip t-chip-info");

  const provisionalHtml = render(session, {
    mode: "live",
    status: "idle",
    requests: [],
    queue: [],
    switching: { step: 1 },
    fallbackChain: { enabled: true, active: 0, steps: multiSteps },
  });
  expect(provisionalHtml).toContain("Switching…");
  expect(provisionalHtml).toContain('title="Switching to step 2…"');

  // CSS ellipsis & max-width truncation on the chip value span
  const css = await Bun.file(new URL("../app.css", import.meta.url)).text();
  expect(css).toContain(".t-chip.t-fallback-chip { max-width:");
  expect(css).toContain(".t-chip.t-fallback-chip > :last-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }");
});

test("FallbackViewerDialog is strictly read-only, uses opaque labels, and falls back on older runners", () => {
  const accWork: AccountSource = "account:3f2a9c1e-1111-4222-8333-444444444444";
  seedAccountLabelCache("r", "claude", {
    labels: { [accWork]: "Work · Max" },
    entries: { [accWork]: { name: "Work", detail: "Max", label: "Work · Max" } },
    probes: { [accWork]: "signedIn" },
  });
  const chain = {
    enabled: true,
    active: 0,
    steps: [
      { harness: "claude" as const, source: accWork, model: "opus" },
      { harness: "claude" as const, source: "anthropic" as const, model: "sonnet" },
    ],
  };
  const viewerHtml = renderToStaticMarkup(
    <FallbackViewerDialog
      state={{
        mode: "live",
        status: "idle",
        requests: [],
        queue: [],
        fallbackChain: chain,
        fallbackRun: { current: 0, next: 1, steps: { 0: { state: "active" }, 1: { state: "ready" } } },
      }}
      onClose={() => {}}
    />,
  );
  const textOf = (html: string) => html.replace(/<[^>]+>/g, "");
  expect(textOf(viewerHtml)).toContain("1 · Claude plan · 3f2a9c1e");
  expect(viewerHtml).toContain("Anthropic API key");
  expect(viewerHtml).toContain("Running step 1");
  expect(viewerHtml).toContain("If this runs out: step 2 · Claude Code · Anthropic API key");
  expect(viewerHtml).not.toContain("Could not load models and permissions.");
  expect(viewerHtml).toContain(">Close<");
  expect(viewerHtml).not.toContain("Work");
  expect(viewerHtml).not.toContain(">Save<");
  expect(viewerHtml).not.toContain("Add step");

  // Older runner with no fallbackRun hides Now card and status tokens.
  const olderViewerHtml = renderToStaticMarkup(
    <FallbackViewerDialog state={{ mode: "live", status: "idle", requests: [], queue: [], fallbackChain: chain }} onClose={() => {}} />,
  );
  expect(olderViewerHtml).not.toContain('class="t-fallback-now"');
  expect(olderViewerHtml).not.toContain('class="t-fallback-state');
  expect(textOf(olderViewerHtml)).toContain("1 · Claude plan · 3f2a9c1e");

  // Access routing sends view access to the read-only viewer and drive/manage to the editor.
  expect(isFallbackViewOnly({ access: "view" })).toBe(true);
  expect(isFallbackViewOnly({ access: "drive" })).toBe(false);
  expect(isFallbackViewOnly(undefined)).toBe(false);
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
