import { hasSourceModels, resolveSourceModel, type BillingSource, type SourceChoices } from "./credentials";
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

export interface FallbackSetup {
  chain: FallbackChain;
  saved: boolean;
  presets: FallbackPreset[];
  harnesses: FallbackHarness[];
}

export function fallbackStepProblem(step: FallbackStep, catalog?: FallbackHarness): string | undefined {
  if (!catalog || catalog.unavailable) return "Harness unavailable on this runner.";
  const source = catalog.sources.find((option) => option.source === step.source);
  if (!source) return "Login or key unavailable.";
  if (source.probe === "signedOut") return "Signed out";
  if (!catalog.models) return "Could not load models and permissions.";
  const model = catalog.models.models.find((option) => option.id === step.model);
  if (hasSourceModels(step.source)) {
    // A source with its own models (Azure's deployments, Bedrock's models) names one of them: Azure by
    // its exact name, Bedrock by its id or an unambiguous alias.
    const deployments = source.deployments ?? [];
    const named = step.source === "azure" ? deployments.find((option) => option.name === step.model)?.name : resolveSourceModel(deployments, step.model);
    if (!named) return step.source === "azure" ? "Azure deployment unavailable." : "Not set up on Bedrock.";
  } else if (!model) {
    return "Model unavailable.";
  }
  const effortModel = model ?? (hasSourceModels(step.source)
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
