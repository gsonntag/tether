import { resolveSourceModel, type BillingSource, type SourceChoices } from "./credentials";
import type { HarnessId, ModelList } from "./transcript";

export interface FallbackStep {
  harness: HarnessId;
  source: BillingSource;
  model: string;
  effort?: string;
  permissionMode?: string;
}

export interface FallbackChain {
  enabled: boolean;
  continueOnReset?: boolean;
  steps: FallbackStep[];
  active?: number;
}

export interface FallbackPreset {
  id: string;
  name: string;
  steps: FallbackStep[];
}

export type FallbackPresetEdit =
  | { action: "save"; name: string; steps: FallbackStep[] }
  | { action: "rename"; id: string; name: string }
  | { action: "delete"; id: string };

export interface FallbackHarness {
  harness: HarnessId;
  sources: SourceChoices["options"];
  unavailable?: boolean;
  models?: ModelList;
  defaultMode?: string;
}

export type FallbackStepReason = "signedOut" | "unavailable" | "permission" | "limit" | "error";
export type FallbackRunStepState = "checking" | "ready" | "active" | "waiting" | "backoff" | "unavailable";

export interface FallbackRunStep {
  state: FallbackRunStepState;
  until?: number;
  reason?: FallbackStepReason;
}

export interface FallbackRun {
  current?: number;
  next?: number;
  steps: Record<number, FallbackRunStep>;
  returnsOnNextMessage?: number;
  continueAt?: number;
}

export interface FallbackSetupCurrent {
  harness: HarnessId;
  source: BillingSource;
  model: string;
  effort?: string;
  permissionMode?: string;
}

export interface FallbackSetup {
  chain: FallbackChain;
  saved: boolean;
  presets: FallbackPreset[];
  harnesses: FallbackHarness[];
  current?: FallbackSetupCurrent;
}

export function fallbackStepProblem(step: FallbackStep, catalog?: FallbackHarness): string | undefined {
  if (!catalog || catalog.unavailable) return "Harness unavailable on this runner.";
  const source = catalog.sources.find((option) => option.source === step.source);
  if (!source) return "Login or key unavailable.";
  if (source.probe === "signedOut") return "Signed out";
  if (!catalog.models) return "Could not load models and permissions.";
  const model = catalog.models.models.find((option) => option.id === step.model);
  if (step.source === "azure") {
    if (!source.deployments?.some((option) => option.name === step.model)) return "Azure deployment unavailable.";
  } else if (step.source === "bedrock") {
    if (!resolveSourceModel(source.deployments ?? [], step.model)) return "Not set up on Bedrock.";
  } else if (!model) {
    return "Model unavailable.";
  }
  const effortModel = model ?? (step.source === "bedrock"
    ? catalog.models.models.find((option) => option.id === source.deployments?.find((d) => d.name === step.model)?.model)
    : undefined);
  if (step.effort && (!catalog.models.efforts?.some((option) => option.id === step.effort) ||
    (effortModel?.efforts && !effortModel.efforts.includes(step.effort)))) return "Effort unavailable for this model.";
  if (step.permissionMode ? !catalog.models.permissionModes?.some((mode) => mode.id === step.permissionMode) : !catalog.defaultMode) {
    return "No permission mode within this session's access.";
  }
}

export const FALLBACK_BACKOFF_MS = 10 * 60_000;

/** Why a step was backed off, persisted so the UI can distinguish limits from transient errors. */
export type FallbackStepWhy = "limit" | "limit-unknown-reset" | "error";

/** Runner-local progress keyed by the index in the saved order. */
export interface FallbackProgress {
  lastUserText?: string;
  steps: Record<number, { retryAt?: number; why?: FallbackStepWhy; sessionId?: string; after?: string }>;
}

export function fallbackOrder(length: number, current: number, progress: FallbackProgress, now: number, returning = false): number[] {
  return Array.from({ length }, (_, index) => index).filter((index) =>
    index !== current && (!returning || index < current) && (progress.steps[index]?.retryAt ?? 0) <= now);
}

/** Whether two steps represent the same effective target (empty effort/mode equal the resolved defaults, O6). */
export function sameStep(
  a: FallbackStep,
  b: FallbackStep,
  resolved?: { effort?: string; permissionMode?: string },
): boolean {
  return a.harness === b.harness
    && a.source === b.source
    && a.model === b.model
    && (a.effort ?? resolved?.effort) === (b.effort ?? resolved?.effort)
    && (a.permissionMode ?? resolved?.permissionMode) === (b.permissionMode ?? resolved?.permissionMode);
}

export interface FallbackStepEvaluation {
  eligible: boolean;
  sameAsCurrent?: boolean;
  state: Exclude<FallbackRunStepState, "checking" | "active">;
  until?: number;
  reason?: FallbackStepReason;
}

export function fallbackProblemReason(problem: string): FallbackStepReason {
  if (problem === "Signed out") return "signedOut";
  if (problem === "No permission mode within this session's access.") return "permission";
  return "unavailable";
}

/**
 * Shared step eligibility evaluation used by both `advanceFallback` and `computeFallbackRun`
 * so hop selection and live status cannot drift (R3', G2).
 */
export function fallbackEligibilityStep(input: {
  step: FallbackStep;
  index: number;
  catalog: FallbackHarness;
  progress?: FallbackProgress;
  fullResets?: readonly number[];
  current: FallbackStep;
  waking?: boolean;
  now: number;
}): FallbackStepEvaluation {
  const { step, index, catalog, progress, fullResets, current, waking, now } = input;
  const problem = fallbackStepProblem(step, catalog);
  if (problem) {
    return { eligible: false, state: "unavailable", reason: fallbackProblemReason(problem) };
  }
  const entry = progress?.steps[index];
  if (entry?.retryAt !== undefined && entry.retryAt > now) {
    return {
      eligible: false,
      state: entry.why === "limit" ? "waiting" : "backoff",
      until: entry.retryAt,
      reason: entry.why === "error" ? "error" : "limit",
    };
  }
  if (fullResets && fullResets.length > 0) {
    return {
      eligible: false,
      state: "waiting",
      until: Math.max(...fullResets),
      reason: "limit",
    };
  }
  if (!waking && sameStep(step, current, { effort: current.effort, permissionMode: catalog.defaultMode })) {
    return { eligible: false, sameAsCurrent: true, state: "ready" };
  }
  return { eligible: true, state: "ready" };
}
