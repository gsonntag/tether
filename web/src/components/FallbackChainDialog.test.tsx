(globalThis as any).location ??= { protocol: "http:", host: "localhost" };
(globalThis as any).document ??= { addEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {} };
(globalThis as any).requestAnimationFrame ??= () => 0;

import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { AccountSource } from "../../../shared/credentials";
import type { FallbackSetup, FallbackStep } from "../../../shared/fallbackChain";
import type { LiveState } from "../../../shared/transcript";
import type { StepItem } from "../fallbackStatus";

const { clearAccountLabelCache, seedAccountLabelCache } = await import("../accountLabel");
const { useStore } = await import("../store");
const {
  buildNowSummary,
  newStepForSource,
  retargetStep,
  validateChainForSave,
} = await import("../fallbackStatus");
const { FallbackChainDialog, FallbackStepList } = await import("./FallbackChainDialog");
const { SourcePicker } = await import("./SourcePicker");

afterEach(() => {
  clearAccountLabelCache();
  useStore.setState({ link: "connecting", runners: [] });
});

const accWork: AccountSource = "account:3f2a9c1e-1111-4222-8333-444444444444";
const accPersonal: AccountSource = "account:9b8c7d6e-1111-4222-8333-444444444444";
const accRemoved: AccountSource = "account:deadbeef-1111-4222-8333-444444444444";

function seedAccess(access: "manage" | "drive" | "view") {
  useStore.setState({
    link: "open",
    runners: [{ id: "r", name: "Runner", online: true, access, harnesses: ["claude", "codex"], projects: [] } as any],
  });
  seedAccountLabelCache("r", "claude", {
    labels: { subscription: "Main · Pro", [accWork]: "Work · Max", [accPersonal]: "Personal · Pro" },
    entries: {
      subscription: { name: "Main", detail: "Pro", label: "Main · Pro" },
      [accWork]: { name: "Work", detail: "Max", label: "Work · Max" },
      [accPersonal]: { name: "Personal", detail: "Pro", label: "Personal · Pro" },
    },
    probes: { [accWork]: "signedIn", [accPersonal]: "signedOut" },
  });
}

function makeSetup(overrides: Partial<FallbackSetup> = {}): FallbackSetup {
  return {
    saved: true,
    presets: [
      {
        id: "p1",
        name: "Work preset",
        steps: [
          { harness: "claude", source: accWork, model: "opus", effort: "high", permissionMode: "plan" },
          { harness: "claude", source: "anthropic", model: "sonnet" },
        ],
      },
    ],
    current: { harness: "claude", source: "subscription", model: "opus", effort: "high", permissionMode: "plan" },
    harnesses: [
      {
        harness: "claude",
        defaultMode: "plan",
        sources: [
          { source: "subscription", billing: { kind: "plan", label: "Claude plan" } },
          { source: accWork, billing: { kind: "plan", label: "Claude plan · 3f2a9c1e", source: accWork }, probe: "signedIn", sameAccountAs: "subscription" },
          { source: accPersonal, billing: { kind: "plan", label: "Claude plan · 9b8c7d6e", source: accPersonal }, probe: "signedOut" },
          { source: "anthropic", billing: { kind: "apiKey", label: "Anthropic API key" } },
          {
            source: "bedrock",
            billing: { kind: "provider", label: "Amazon Bedrock" },
            deployments: [
              { name: "us.anthropic.claude-sonnet-4-6-v1:0", model: "sonnet" },
              { name: "us.anthropic.claude-custom-v1:0" },
            ],
          },
        ],
        models: {
          models: [
            { id: "opus", label: "Opus 4.5", efforts: ["high", "max"] },
            { id: "sonnet", label: "Sonnet", efforts: ["low", "high"] },
          ],
          efforts: [{ id: "low", label: "Low" }, { id: "high", label: "High" }, { id: "max", label: "Max" }],
          permissionModes: [{ id: "plan", label: "Plan" }, { id: "default", label: "Ask first" }],
        },
      },
      {
        harness: "codex",
        defaultMode: "read-only",
        sources: [{ source: "subscription", billing: { kind: "plan", label: "ChatGPT plan" } }],
        models: {
          models: [{ id: "gpt", label: "GPT-5", efforts: ["medium"] }],
          efforts: [{ id: "medium", label: "Medium" }],
          permissionModes: [{ id: "read-only", label: "Read only" }],
        },
      },
    ],
    chain: {
      enabled: true,
      steps: [
        { harness: "claude", source: accWork, model: "opus", effort: "high", permissionMode: "plan" },
        { harness: "claude", source: accPersonal, model: "sonnet" },
        { harness: "claude", source: "anthropic", model: "sonnet" },
      ],
    },
    ...overrides,
  };
}

test("owner sees names & signed-out note; drive user sees opaque labels + owner note", () => {
  const setup = makeSetup();
  const state: LiveState = {
    mode: "live",
    status: "idle",
    requests: [],
    queue: [],
    fallbackChain: setup.chain,
    fallbackRun: {
      current: 0,
      next: 2,
      steps: {
        0: { state: "active" },
        1: { state: "unavailable", reason: "signedOut" },
        2: { state: "ready" },
      },
    },
  };

  seedAccess("manage");
  const ownerHtml = renderToStaticMarkup(
    <FallbackChainDialog runnerId="r" sessionId="claude:a" state={state} initialSetup={setup} onClose={() => {}} />,
  );
  expect(ownerHtml).toContain("Work");
  expect(ownerHtml).toContain("Max");
  expect(ownerHtml).toContain("Personal · signed out");
  expect(ownerHtml).toContain("Personal is signed out. Sign in under Settings → Accounts.");
  expect(ownerHtml).toContain("Step 2 will be skipped until Personal is signed in.");
  expect(ownerHtml).not.toContain("3f2a9c1e");

  seedAccess("drive");
  const driveHtml = renderToStaticMarkup(
    <FallbackChainDialog runnerId="r" sessionId="claude:a" state={state} initialSetup={setup} onClose={() => {}} />,
  );
  expect(driveHtml).toContain("Claude plan");
  expect(driveHtml).toContain("3f2a9c1e");
  expect(driveHtml).not.toContain("Work · Max");
  expect(driveHtml).not.toContain("Personal is signed out");

  // Expanded card for drive user includes the owner-names note.
  const expandedHtml = renderToStaticMarkup(
    <FallbackStepList
      items={setup.chain.steps.map((step, i) => ({ key: `k${i}`, step }))}
      harnesses={setup.harnesses}
      labelsByHarness={{}}
      isOwner={false}
      showRunStatus={false}
      hasCurrentField
      expandedKey="k0"
      onToggleExpand={() => {}}
      onUpdateStep={() => {}}
      duplicateIndices={new Map()}
    />,
  );
  expect(expandedHtml).toContain("Account names are shown to the runner owner.");
});

test("removed account never renders account: id, API pill & footer note render, and SourcePicker with zero options shows unavailable value (G11')", () => {
  seedAccess("manage");
  const setup = makeSetup({
    chain: {
      enabled: true,
      steps: [
        { harness: "claude", source: accRemoved, model: "opus" },
        { harness: "claude", source: "anthropic", model: "sonnet" },
      ],
    },
  });
  const html = renderToStaticMarkup(
    <FallbackChainDialog runnerId="r" sessionId="claude:a" initialSetup={setup} onClose={() => {}} />,
  );
  expect(html).toContain("Removed Claude account");
  expect(html).toContain("Login or key unavailable.");
  expect(html).not.toContain("account:");
  expect(html).toContain('class="t-move-api"');
  expect(html).toContain("Step 2 bills your Anthropic API key per token.");

  const zeroPickerHtml = renderToStaticMarkup(
    <SourcePicker harness="claude" choices={{ options: [] }} value={accRemoved} onChange={() => {}} />,
  );
  expect(zeroPickerHtml).toContain(">Removed Claude account</option>");
  expect(zeroPickerHtml.replace(/value="[^"]*"/g, "")).not.toContain("account:");
});

test("sameAccountAs warning, exact duplicate blocking with Remove duplicate button, and disabled reorder ends", () => {
  seedAccess("manage");
  const setup = makeSetup({
    chain: {
      enabled: true,
      steps: [
        { harness: "claude", source: "subscription", model: "opus", effort: "high", permissionMode: "plan" },
        { harness: "claude", source: accWork, model: "sonnet" },
        // Exact duplicate of step 1: empty permissionMode equals default "plan", effort undefined != "high" unless matched -> exact duplicate uses identical effort & default mode:
        { harness: "claude", source: "subscription", model: "opus", effort: "high" },
      ],
    },
  });
  const items: StepItem[] = setup.chain.steps.map((step, i) => ({ key: `k${i}`, step }));
  const validation = validateChainForSave(items, setup.harnesses, true, true);
  expect(validation.duplicateIndices.get(2)).toBe(0);

  const html = renderToStaticMarkup(
    <FallbackChainDialog runnerId="r" sessionId="claude:a" initialSetup={setup} onClose={() => {}} />,
  );
  expect(html).toContain("Same Claude account as step 1. It shares that step&#x27;s limit.");
  expect(html).toContain("Same as step 1. This step would never be used.");
  expect(html).toContain("Remove duplicate");
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Move step 1 up"/);
  expect(html).toMatch(/<button[^>]*aria-label="Move step 2 up"/);
  expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*aria-label="Move step 2 up"/);
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Move step 3 down"/);
  expect(html).toContain('aria-describedby="');
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*?<span[^>]*>Save<\/span>/);
});

test("retargetStep preserves valid model on same harness and resets on harness change; newStepForSource uses current model (G10)", () => {
  const setup = makeSetup();
  const sameHarness = retargetStep(
    { harness: "claude", source: "subscription", model: "sonnet", effort: "high", permissionMode: "plan" },
    "claude",
    "anthropic",
    setup.harnesses,
  );
  expect(sameHarness.step).toEqual({
    harness: "claude",
    source: "anthropic",
    model: "sonnet",
    effort: "high",
    permissionMode: "plan",
  });
  expect(sameHarness.resetNote).toBeUndefined();

  const crossHarness = retargetStep(
    { harness: "claude", source: "subscription", model: "opus", effort: "high", permissionMode: "plan" },
    "codex",
    "subscription",
    setup.harnesses,
  );
  expect(crossHarness.step).toEqual({ harness: "codex", source: "subscription", model: "gpt" });
  expect(crossHarness.resetNote).toBe("Model and mode reset for Codex.");

  const addedClaude = newStepForSource("claude", "anthropic", setup.harnesses, setup.current);
  expect(addedClaude.model).toBe("opus");

  const addedBedrock = newStepForSource("claude", "bedrock", setup.harnesses, {
    harness: "claude",
    source: "subscription",
    model: "sonnet",
  });
  expect(addedBedrock.model).toBe("us.anthropic.claude-sonnet-4-6-v1:0");
});

test("Bedrock supports alias-less model IDs, Start from this session on Bedrock, and older-runner warning (G5, G11')", () => {
  seedAccess("manage");
  const bedrockSetup = makeSetup({
    saved: false,
    current: {
      harness: "claude",
      source: "bedrock",
      model: "us.anthropic.claude-custom-v1:0",
      permissionMode: "plan",
    },
    chain: {
      enabled: false,
      steps: [],
    },
  });
  const emptyHtml = renderToStaticMarkup(
    <FallbackChainDialog runnerId="r" sessionId="claude:b" initialSetup={bedrockSetup} onClose={() => {}} />,
  );
  expect(emptyHtml).toContain("No steps yet. Each step is a login or key to try, in order.");
  expect(emptyHtml).toContain("Start from this session (Claude Code · Amazon Bedrock)");

  const customStep: FallbackStep = { harness: "claude", source: "bedrock", model: "us.anthropic.claude-custom-v1:0", permissionMode: "plan" };
  const expandedBedrockHtml = renderToStaticMarkup(
    <FallbackStepList
      items={[{ key: "b0", step: customStep }]}
      harnesses={bedrockSetup.harnesses}
      labelsByHarness={{}}
      isOwner
      showRunStatus={false}
      hasCurrentField
      expandedKey="b0"
      onToggleExpand={() => {}}
      onUpdateStep={() => {}}
      duplicateIndices={new Map()}
    />,
  );
  expect(expandedBedrockHtml).toContain("us.anthropic.claude-custom-v1:0");
  expect(expandedBedrockHtml).not.toContain("(unavailable)");

  // Older runner (no `current`): alias-less Bedrock deployment cannot resolve alias -> warns.
  const olderValidation = validateChainForSave([{ key: "b0", step: customStep }], bedrockSetup.harnesses, true, false);
  expect(olderValidation.olderRunnerBedrockError).toBe("Update the runner to use this Bedrock model");
});

test("toggle starts off when nothing is saved, presets & status tokens render, and Save sits in .t-dialog-actions outside .t-form", () => {
  seedAccess("manage");
  const unsavedSetup = makeSetup({ saved: false, chain: { enabled: true, steps: [{ harness: "claude", source: accWork, model: "opus" }] } });
  const unsavedHtml = renderToStaticMarkup(
    <FallbackChainDialog runnerId="r" sessionId="claude:a" initialSetup={unsavedSetup} onClose={() => {}} />,
  );
  expect(unsavedHtml).toContain("Use for this session");
  // Unsaved chain must start unchecked even if prefilled.
  const toggleMatch = unsavedHtml.match(/<input type="checkbox"([^>]*)>Use for this session/);
  expect(toggleMatch?.[1]).not.toContain("checked");
  expect(unsavedHtml).toContain("Presets on this runner (1)");
  expect(unsavedHtml).toContain("Work preset");
  expect(unsavedHtml).toContain("Work → Anthropic API key");
  expect(unsavedHtml).toContain("Save as preset…");
  // `.t-dialog-actions` footer sits outside the `.t-form` scroll container.
  const formEnd = unsavedHtml.lastIndexOf('<div class="t-dialog-actions');
  expect(formEnd).toBeGreaterThan(-1);

  const savedSetup = makeSetup();
  const until = new Date(2026, 5, 1, 15, 40).getTime();
  const stateWithRun: LiveState = {
    mode: "live",
    status: "idle",
    requests: [],
    queue: [],
    fallbackChain: savedSetup.chain,
    fallbackRun: {
      current: 0,
      next: 2,
      returnsOnNextMessage: 0,
      steps: {
        0: { state: "active" },
        1: { state: "waiting", until, reason: "limit" },
        2: { state: "backoff", until, reason: "error" },
      },
    },
  };
  const liveHtml = renderToStaticMarkup(
    <FallbackChainDialog runnerId="r" sessionId="claude:a" state={stateWithRun} initialSetup={savedSetup} onClose={() => {}} />,
  );
  expect(liveHtml).toContain('class="t-fallback-now"');
  expect(liveHtml).toContain("Running step 1");
  expect(liveHtml).toContain("If this runs out: step 3");
  expect(liveHtml).toContain("Running");
  expect(liveHtml).toContain("Waiting until");
  expect(liveHtml).toContain("Retry after");
});

test("older runner without FallbackSetup.current or fallbackRun hides Now card, Start from session, and step statuses (G11)", () => {
  seedAccess("manage");
  const olderSetup = makeSetup({ current: undefined, saved: true });
  const olderHtml = renderToStaticMarkup(
    <FallbackChainDialog
      runnerId="r"
      sessionId="claude:a"
      state={{ mode: "live", status: "idle", requests: [], queue: [], fallbackChain: olderSetup.chain }}
      initialSetup={olderSetup}
      onClose={() => {}}
    />,
  );
  expect(olderHtml).not.toContain('class="t-fallback-now"');
  expect(olderHtml).not.toContain("Start from this session");
  expect(olderHtml).not.toContain('class="t-fallback-state');

  expect(buildNowSummary(olderSetup.chain, undefined, undefined, olderSetup.harnesses, {}, true)).toBeUndefined();
});

test("G6'' and Round 10: turning chain off ALWAYS saves even with removed account, duplicate, and draft steps", () => {
  const setup = makeSetup();
  const items: StepItem[] = [
    { key: "k0", step: { harness: "claude", source: accRemoved, model: "opus" } },
    { key: "k1", step: { harness: "claude", source: "anthropic", model: "sonnet" } },
    { key: "k2", step: { harness: "claude", source: "anthropic", model: "sonnet" } }, // duplicate
    { key: "k3", step: { harness: "claude", source: "subscription", model: "" } }, // active draft
    { key: "k4", step: { harness: "claude", source: accRemoved, model: "" } }, // unavailable draft
  ];

  // Enabled: blocked by active draft (k3) and duplicate (k2); unavailable draft (k4) is dropped cleanly.
  const onValidation = validateChainForSave(items, setup.harnesses, true, true);
  expect(onValidation.blockingDraftIndex).toBe(3);
  expect(onValidation.duplicateIndices.get(2)).toBe(1);
  expect(onValidation.droppedDrafts).toBe(1);
  expect(onValidation.serialized).toEqual([
    { harness: "claude", source: accRemoved, model: "opus" },
    { harness: "claude", source: "anthropic", model: "sonnet" },
    { harness: "claude", source: "anthropic", model: "sonnet" },
  ]);

  // Disabled (Round 10): never blocked, keeps complete rows (including removed & duplicates), drops both drafts.
  const offValidation = validateChainForSave(items, setup.harnesses, false, true);
  expect(offValidation.blockingDraftIndex).toBeUndefined();
  expect(offValidation.emptyBlocked).toBe(false);
  expect(offValidation.droppedDrafts).toBe(2);
  expect(offValidation.serialized).toEqual([
    { harness: "claude", source: accRemoved, model: "opus" },
    { harness: "claude", source: "anthropic", model: "sonnet" },
    { harness: "claude", source: "anthropic", model: "sonnet" },
  ]);

  // UI check (G6', Round 10): with chain off, 1 complete step + 1 available draft + duplicate:
  // both Save and Save as preset... stay enabled, draft note renders, and duplicate warning still displays.
  seedAccess("manage");
  const offUiSetup = makeSetup({
    saved: true,
    chain: {
      enabled: false,
      steps: [
        { harness: "claude", source: "subscription", model: "opus", effort: "high", permissionMode: "plan" },
        { harness: "claude", source: "subscription", model: "opus", effort: "high" },
        { harness: "claude", source: accWork, model: "" },
      ],
    },
  });
  const offHtml = renderToStaticMarkup(
    <FallbackChainDialog runnerId="r" sessionId="claude:a" initialSetup={offUiSetup} onClose={() => {}} />,
  );
  expect(offHtml).toContain("1 unfinished step won&#x27;t be saved.");
  expect(offHtml).toContain("Same as step 1. This step would never be used.");
  expect(offHtml).not.toMatch(/<button(?:(?!<\/button>).)*disabled=""(?:(?!<\/button>).)*Save as preset…/);
  expect(offHtml).not.toMatch(/<button(?:(?!<\/button>).)*disabled=""(?:(?!<\/button>).)*>Save<\/span>/);
});
