import { isAccountSource, isBillingSource, isCredentialSource, missingSourceLabel, resolveSourceModel, sourceLabel, type BillingSource, type SourceOption } from "../../shared/credentials";
import { fallbackStepProblem, sameStep, type FallbackChain, type FallbackHarness, type FallbackRun, type FallbackRunStep, type FallbackSetup, type FallbackStep } from "../../shared/fallbackChain";
import { effortLabel, isApiBilling, modelLabel, permissionModeLabel } from "../../shared/labels";
import { HARNESS_LABELS, type HarnessId, type LiveState } from "../../shared/transcript";
import type { CachedAccounts } from "./accountLabel";

export interface StepItem {
  key: string;
  step: FallbackStep;
}

export type LabelsByHarness = Partial<Record<HarnessId, CachedAccounts>>;

export interface ResolvedSourceDisplay {
  name: string;
  detail?: string;
  fullText: string;
  api: boolean;
  signedOut: boolean;
  missing: boolean;
  option?: SourceOption;
}

export const ALL_HARNESSES: HarnessId[] = ["claude", "codex", "antigravity"];

export function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

export function stepsEqual(a: FallbackStep[], b: FallbackStep[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((s, i) => {
    const o = b[i]!;
    return s.harness === o.harness && s.source === o.source && s.model === o.model &&
      (s.effort || undefined) === (o.effort || undefined) &&
      (s.permissionMode || undefined) === (o.permissionMode || undefined);
  });
}

export function resolveStepSource(
  step: FallbackStep,
  catalog: FallbackHarness | undefined,
  labelsByHarness: LabelsByHarness,
  isOwner: boolean,
): ResolvedSourceDisplay {
  const option = catalog?.sources.find((entry) => entry.source === step.source);
  const labelData = labelsByHarness[step.harness];
  const entry = labelData?.entries?.[step.source];
  const api = option ? isApiBilling(option.billing) : (isBillingSource(step.source) && ["anthropic", "openai", "azure", "bedrock"].includes(step.source));
  const ownerSignedOut = isOwner && isAccountSource(step.source) &&
    (labelData?.probes?.[step.source] === "signedOut" || option?.probe === "signedOut");

  if (!option) {
    const fallbackName = isOwner && entry?.name && ownerSignedOut
      ? `${entry.name} · signed out`
      : missingSourceLabel(step.harness, step.source);
    return {
      name: fallbackName,
      fullText: fallbackName,
      api,
      signedOut: ownerSignedOut,
      missing: true,
    };
  }

  if (isOwner && entry) {
    const name = ownerSignedOut ? `${entry.name} · signed out` : entry.name;
    const detail = ownerSignedOut ? undefined : entry.detail;
    return {
      name,
      ...(detail ? { detail } : {}),
      fullText: detail ? `${name} · ${detail}` : name,
      api,
      signedOut: ownerSignedOut,
      missing: false,
      option,
    };
  }

  const rawLabel = option.billing.label || sourceLabel(step.harness, step.source);
  const dot = rawLabel.indexOf(" · ");
  if (dot > 0) {
    const name = rawLabel.slice(0, dot);
    const detail = rawLabel.slice(dot + 3);
    return { name, detail, fullText: rawLabel, api, signedOut: ownerSignedOut, missing: false, option };
  }
  return { name: rawLabel, fullText: rawLabel, api, signedOut: ownerSignedOut, missing: false, option };
}

export function stepDisplayModel(step: FallbackStep, catalog: FallbackHarness | undefined, option?: SourceOption): string {
  if (!step.model) return "Choose a model";
  if (step.source === "azure" || step.source === "bedrock") {
    const deployments = option?.deployments ?? [];
    const matched = deployments.find((d) => d.name === step.model) ??
      (step.source === "bedrock" ? deployments.find((d) => d.name === resolveSourceModel(deployments, step.model)) : undefined);
    if (matched) return matched.model && matched.model !== matched.name ? `${matched.name} · ${matched.model}` : matched.name;
    return modelLabel(step.model, catalog?.models?.models);
  }
  return modelLabel(step.model, catalog?.models?.models);
}

export function stepSubline(step: FallbackStep, catalog: FallbackHarness | undefined, option?: SourceOption): string {
  const harness = HARNESS_LABELS[step.harness] ?? step.harness;
  const model = stepDisplayModel(step, catalog, option);
  const effort = `${effortLabel(step.effort)} effort`;
  const mode = permissionModeLabel(step.permissionMode ?? catalog?.defaultMode);
  return `${harness} · ${model} · ${effort} · ${mode}`;
}

export function effectiveStepProblem(
  step: FallbackStep,
  catalog: FallbackHarness | undefined,
  src: ResolvedSourceDisplay,
  hasCurrentField: boolean,
): string | undefined {
  if (src.signedOut && isAccountSource(step.source)) {
    const cleanName = src.name.replace(/ · signed out$/, "");
    return `${cleanName} is signed out. Sign in under Settings → Accounts.`;
  }
  if (!hasCurrentField && step.source === "bedrock" && src.option?.deployments) {
    const dep = src.option.deployments.find((d) => d.name === step.model || d.model === step.model);
    if (dep && !dep.model && !catalog?.models?.models.some((m) => m.id === step.model)) {
      return "Update the runner to use this Bedrock model";
    }
  }
  if (!step.model) return undefined;
  return fallbackStepProblem(step, catalog);
}

export function stepStatusBadge(
  runStep: FallbackRunStep | undefined,
  signedOut: boolean,
  problem: string | undefined,
): { text: string; tone: "active" | "wait" | "bad" } | undefined {
  if (!runStep) return undefined;
  if (runStep.state === "active") return { text: "Running", tone: "active" };
  if (runStep.state === "waiting") return { text: runStep.until ? `Waiting until ${formatClock(runStep.until)}` : "Waiting", tone: "wait" };
  if (runStep.state === "backoff") return { text: runStep.until ? `Retry after ${formatClock(runStep.until)}` : "Retrying shortly", tone: "wait" };
  if (runStep.state === "checking") return { text: "Checking…", tone: "wait" };
  if (runStep.state === "unavailable" || signedOut || problem) return { text: "Can't run", tone: "bad" };
  return undefined;
}

/** Retargets a step cleanly when its source or harness changes, preserving valid settings on the same harness. */
export function retargetStep(
  step: FallbackStep,
  targetHarness: HarnessId,
  targetSource: BillingSource,
  harnesses: FallbackHarness[],
  preferredModel?: string,
): { step: FallbackStep; resetNote?: string } {
  const catalog = harnesses.find((h) => h.harness === targetHarness);
  const option = catalog?.sources.find((s) => s.source === targetSource);
  const models = catalog?.models?.models ?? [];
  const deployments = option?.deployments ?? [];

  if (step.harness === targetHarness) {
    let nextModel = "";
    if (targetSource === "azure" || targetSource === "bedrock") {
      const resolved = deployments.find((d) => d.name === step.model)?.name ??
        (targetSource === "bedrock" ? resolveSourceModel(deployments, step.model) : undefined);
      nextModel = resolved ?? deployments[0]?.name ?? "";
    } else {
      const candidate = step.model && models.some((m) => m.id === step.model) ? step.model : undefined;
      nextModel = candidate ?? (preferredModel && models.some((m) => m.id === preferredModel) ? preferredModel : undefined) ?? models[0]?.id ?? "";
    }
    const modelObj = models.find((m) => m.id === nextModel);
    const validEffort = step.effort && catalog?.models?.efforts.some((e) => e.id === step.effort) &&
      (!modelObj?.efforts || modelObj.efforts.includes(step.effort))
      ? step.effort
      : undefined;
    const validMode = step.permissionMode && catalog?.models?.permissionModes.some((m) => m.id === step.permissionMode)
      ? step.permissionMode
      : undefined;
    return {
      step: {
        harness: targetHarness,
        source: targetSource,
        model: nextModel,
        ...(validEffort ? { effort: validEffort } : {}),
        ...(validMode ? { permissionMode: validMode } : {}),
      },
    };
  }

  let nextModel = "";
  if (targetSource === "azure" || targetSource === "bedrock") {
    nextModel = deployments[0]?.name ?? "";
  } else {
    nextModel = (preferredModel && models.some((m) => m.id === preferredModel) ? preferredModel : undefined) ?? models[0]?.id ?? "";
  }
  return {
    step: { harness: targetHarness, source: targetSource, model: nextModel },
    resetNote: `Model and mode reset for ${HARNESS_LABELS[targetHarness]}.`,
  };
}

export function newStepForSource(
  harness: HarnessId,
  source: BillingSource,
  harnesses: FallbackHarness[],
  current?: FallbackSetup["current"],
): FallbackStep {
  const catalog = harnesses.find((h) => h.harness === harness);
  const option = catalog?.sources.find((s) => s.source === source);
  const deployments = option?.deployments ?? [];
  const models = catalog?.models?.models ?? [];
  const preferred = current?.harness === harness ? current.model : undefined;
  let model = "";
  if (source === "azure" || source === "bedrock") {
    model = (preferred ? resolveSourceModel(deployments, preferred) : undefined) ?? deployments[0]?.name ?? "";
  } else {
    model = (preferred && models.some((m) => m.id === preferred) ? preferred : undefined) ?? models[0]?.id ?? "";
  }
  return { harness, source, model };
}

export interface SerializedChainValidation {
  serialized: FallbackStep[];
  droppedDrafts: number;
  blockingDraftIndex?: number;
  duplicateIndices: Map<number, number>; // item index -> earlier item index
  emptyBlocked: boolean;
  olderRunnerBedrockError?: string;
}

export function validateChainForSave(
  items: StepItem[],
  harnesses: FallbackHarness[],
  enabled: boolean,
  hasCurrentField: boolean,
): SerializedChainValidation {
  const serialized: FallbackStep[] = [];
  const keptOrigIndices: number[] = [];
  let droppedDrafts = 0;
  let blockingDraftIndex: number | undefined;
  let olderRunnerBedrockError: string | undefined;

  for (let i = 0; i < items.length; i++) {
    const step = items[i]!.step;
    const catalog = harnesses.find((h) => h.harness === step.harness);
    const option = catalog?.sources.find((s) => s.source === step.source);
    if (!step.model) {
      const sourceUnavailable = !catalog || catalog.unavailable || !option;
      if (enabled && !sourceUnavailable) {
        if (blockingDraftIndex === undefined) blockingDraftIndex = i;
      } else {
        droppedDrafts++;
      }
      continue;
    }
    let outStep = step;
    if (!hasCurrentField && step.source === "bedrock" && option?.deployments) {
      const dep = option.deployments.find((d) => d.name === step.model);
      if (dep) {
        if (dep.model) outStep = { ...step, model: dep.model };
        else if (!catalog?.models?.models.some((m) => m.id === step.model)) {
          olderRunnerBedrockError ??= "Update the runner to use this Bedrock model";
        }
      }
    }
    serialized.push(outStep);
    keptOrigIndices.push(i);
  }

  const duplicateIndices = new Map<number, number>();
  for (let a = 0; a < serialized.length; a++) {
    for (let b = a + 1; b < serialized.length; b++) {
      const origA = keptOrigIndices[a]!;
      const origB = keptOrigIndices[b]!;
      if (duplicateIndices.has(origB)) continue;
      const cat = harnesses.find((h) => h.harness === serialized[b]!.harness);
      if (sameStep(serialized[a]!, serialized[b]!, { permissionMode: cat?.defaultMode })) {
        duplicateIndices.set(origB, origA);
      }
    }
  }

  return {
    serialized,
    droppedDrafts,
    blockingDraftIndex,
    duplicateIndices,
    emptyBlocked: enabled && serialized.length === 0,
    olderRunnerBedrockError,
  };
}

export function findSameAccountStepIndex(
  items: StepItem[],
  index: number,
  harnesses: FallbackHarness[],
): number | undefined {
  const step = items[index]!.step;
  if (step.harness !== "claude") return undefined;
  const catalog = harnesses.find((h) => h.harness === "claude");
  const opt = catalog?.sources.find((s) => s.source === step.source);
  for (let i = 0; i < index; i++) {
    const other = items[i]!.step;
    if (other.harness !== "claude" || other.source === step.source) continue;
    const otherOpt = catalog?.sources.find((s) => s.source === other.source);
    if ((opt?.sameAccountAs && other.source === opt.sameAccountAs) ||
      (otherOpt?.sameAccountAs && step.source === otherOpt.sameAccountAs)) {
      return i;
    }
  }
  return undefined;
}

export function buildNowSummary(
  chain: FallbackChain | undefined,
  run: FallbackRun | undefined,
  state: Pick<LiveState, "fallbackWaiting" | "nextBilling"> | undefined,
  harnesses: FallbackHarness[],
  labelsByHarness: LabelsByHarness,
  isOwner: boolean,
): {
  mode: "waiting" | "exhausted" | "normal";
  headline?: string;
  nextLine?: string;
  returnLine?: string;
  continueLine?: string;
} | undefined {
  if (!chain?.enabled || !run) return undefined;
  const labelFor = (idx: number) => {
    const st = chain.steps[idx]!;
    const cat = harnesses.find((h) => h.harness === st.harness);
    const disp = resolveStepSource(st, cat, labelsByHarness, isOwner);
    return { st, cat, disp };
  };

  if (state?.fallbackWaiting) {
    return {
      mode: "waiting",
      headline: run.next !== undefined
        ? `Waiting for background work before switching to step ${run.next + 1}. Stop to cancel.`
        : "Waiting for background work before switching. Stop to cancel.",
    };
  }

  const hasAvailable = Object.values(run.steps).some((s) => s.state === "active" || s.state === "ready" || s.state === "checking");
  if (!hasAvailable && run.next === undefined) {
    let earliestIdx: number | undefined;
    let earliestUntil: number | undefined;
    for (let i = 0; i < chain.steps.length; i++) {
      const st = run.steps[i];
      if (st?.state === "waiting" && st.until !== undefined && (earliestUntil === undefined || st.until < earliestUntil)) {
        earliestUntil = st.until;
        earliestIdx = i;
      }
    }
    return {
      mode: "exhausted",
      headline: earliestIdx !== undefined && earliestUntil !== undefined
        ? `Every step is waiting. Step ${earliestIdx + 1} frees up at ${formatClock(earliestUntil)}.`
        : "Every step is waiting.",
      continueLine: run.continueAt !== undefined
        ? `Tether sends “continue” at ${formatClock(run.continueAt)}.`
        : "Send a message after then.",
    };
  }

  const curInfo = run.current !== undefined && chain.steps[run.current] ? labelFor(run.current) : undefined;
  const nextInfo = run.next !== undefined && chain.steps[run.next] ? labelFor(run.next) : undefined;
  const retInfo = run.returnsOnNextMessage !== undefined && !state?.nextBilling && chain.steps[run.returnsOnNextMessage]
    ? labelFor(run.returnsOnNextMessage)
    : undefined;

  return {
    mode: "normal",
    ...(curInfo ? {
      headline: `Running step ${run.current! + 1} · ${HARNESS_LABELS[curInfo.st.harness]} · ${curInfo.disp.name} · ${stepDisplayModel(curInfo.st, curInfo.cat, curInfo.disp.option)}`,
    } : {}),
    ...(nextInfo ? {
      nextLine: `If this runs out: step ${run.next! + 1} · ${HARNESS_LABELS[nextInfo.st.harness]} · ${nextInfo.disp.name}`,
    } : {}),
    ...(retInfo ? {
      returnLine: `Back to step ${run.returnsOnNextMessage! + 1} (${retInfo.disp.name}) at your next message.`,
    } : {}),
  };
}

/** Synthesize minimal read-only harness catalogs from saved steps with zero RPC (PR 5 viewer / chip). */
export function viewerHarnessesFromChain(chain: FallbackChain | undefined): FallbackHarness[] {
  if (!chain) return [];
  const byHarness = new Map<HarnessId, Map<BillingSource, SourceOption>>();
  for (const step of chain.steps) {
    let sources = byHarness.get(step.harness);
    if (!sources) {
      sources = new Map();
      byHarness.set(step.harness, sources);
    }
    if (!sources.has(step.source)) {
      const api = isCredentialSource(step.source);
      sources.set(step.source, {
        source: step.source,
        billing: {
          kind: api ? (step.source === "azure" || step.source === "bedrock" ? "provider" : "apiKey") : "plan",
          label: sourceLabel(step.harness, step.source),
          ...(isAccountSource(step.source) ? { source: step.source } : {}),
        },
      });
    }
  }
  return Array.from(byHarness.entries(), ([harness, sources]) => ({
    harness,
    sources: Array.from(sources.values()),
  }));
}

export interface FallbackChipDisplay {
  value: string;
  title: string;
  info: boolean;
  api: boolean;
}

/** Formats header chip value, classes, and tooltip from live state (falling back on older runners). */
export function fallbackChipDisplay(input: {
  sessionHarness: HarnessId;
  chain?: FallbackChain;
  run?: FallbackRun;
  fallbackWaiting?: boolean;
  switching?: { step: number };
  nextBilling?: LiveState["nextBilling"];
  labelsByHarness?: LabelsByHarness;
  isOwner: boolean;
}): FallbackChipDisplay {
  const { sessionHarness, chain, run, fallbackWaiting, switching, nextBilling, labelsByHarness = {}, isOwner } = input;
  if (!chain?.enabled) {
    return { value: "Off", title: "Fallback chain is off.", info: false, api: false };
  }

  const harnesses = viewerHarnessesFromChain(chain);
  const nowSummary = run
    ? buildNowSummary(chain, run, { fallbackWaiting, nextBilling }, harnesses, labelsByHarness, isOwner)
    : undefined;
  const fullTitle = nowSummary
    ? [nowSummary.headline, nowSummary.nextLine, nowSummary.returnLine, nowSummary.continueLine].filter(Boolean).join(" ")
    : undefined;

  if (fallbackWaiting || switching) {
    const stepNum = switching ? switching.step + 1 : undefined;
    return {
      value: "Switching…",
      title: fallbackWaiting
        ? (fullTitle || "Waiting for background work before switching fallback step.")
        : stepNum
          ? `Switching to step ${stepNum}…`
          : "Switching fallback step…",
      info: true,
      api: false,
    };
  }

  if (nowSummary?.mode === "exhausted" && run) {
    return {
      value: run.continueAt !== undefined ? `Waiting · ${formatClock(run.continueAt)}` : "Waiting",
      title: fullTitle || "Every fallback step is waiting.",
      info: true,
      api: false,
    };
  }

  const activeIdx = run?.current ?? chain.active;
  const activeStep = activeIdx !== undefined && activeIdx >= 0 && activeIdx < chain.steps.length
    ? chain.steps[activeIdx]
    : undefined;
  if (activeStep && activeIdx !== undefined) {
    const labelData = labelsByHarness[activeStep.harness];
    const ownerName = isOwner ? labelData?.entries?.[activeStep.source]?.name : undefined;
    const stepLabel = activeStep.harness !== sessionHarness
      ? (HARNESS_LABELS[activeStep.harness] ?? activeStep.harness)
      : (ownerName || sourceLabel(activeStep.harness, activeStep.source));
    const value = `${activeIdx + 1} of ${chain.steps.length} · ${stepLabel}`;
    const api = isCredentialSource(activeStep.source);
    return {
      value,
      title: fullTitle || `Fallback step ${activeIdx + 1} of ${chain.steps.length}: ${stepLabel}.`,
      info: false,
      api,
    };
  }

  const count = chain.steps.length;
  return {
    value: `On · ${count} ${count === 1 ? "step" : "steps"}`,
    title: fullTitle || `Fallback chain enabled with ${count} ${count === 1 ? "step" : "steps"}.`,
    info: false,
    api: false,
  };
}
