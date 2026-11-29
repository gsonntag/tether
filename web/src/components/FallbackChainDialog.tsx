import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { DropdownMenu, DropdownMenuGroup, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { ArrowDownIcon, ArrowUpIcon } from "@heroicons/react/24/solid";
import { hasSourceModels, resolveSourceModel, type BillingSource } from "../../../shared/credentials";
import type { FallbackChain, FallbackHarness, FallbackPreset, FallbackPresetEdit, FallbackRun, FallbackSetup, FallbackStep } from "../../../shared/fallbackChain";
import { effortLabel, isApiBilling, modelLabel, permissionModeLabel } from "../../../shared/labels";
import { HARNESS_LABELS, type HarnessId, type LiveState } from "../../../shared/transcript";
import { useAccountLabel } from "../accountLabel";
import { rpc } from "../connection";
import {
  ALL_HARNESSES,
  buildNowSummary,
  effectiveStepProblem,
  findSameAccountStepIndex,
  newStepForSource,
  resolveStepSource,
  retargetStep,
  stepStatusBadge,
  stepSubline,
  stepsEqual,
  validateChainForSave,
  viewerHarnessesFromChain,
  type LabelsByHarness,
  type StepItem,
} from "../fallbackStatus";
import { accessOf } from "../runners";
import { useStore, viewKey } from "../store";
import { DeploymentPicker, SourcePicker } from "./SourcePicker";

let nextKeySeq = 0;
const makeStepItem = (step: FallbackStep): StepItem => ({ key: `step-${++nextKeySeq}`, step });

/** Shared "Now" summary card rendered inside FallbackChainDialog and PR 5's read-only viewer. */
export function FallbackNowCard({
  chain,
  run,
  state,
  harnesses,
  labelsByHarness,
  isOwner,
  dirty,
}: {
  chain: FallbackChain | undefined;
  run: FallbackRun | undefined;
  state: Pick<LiveState, "fallbackWaiting" | "nextBilling"> | undefined;
  harnesses: FallbackHarness[];
  labelsByHarness: LabelsByHarness;
  isOwner: boolean;
  dirty?: boolean;
}) {
  if (!chain?.enabled || !run) return null;
  if (dirty) {
    return (
      <div className="t-fallback-now" role="status">
        <span>Unsaved changes</span>
      </div>
    );
  }
  const summary = buildNowSummary(chain, run, state, harnesses, labelsByHarness, isOwner);
  if (!summary) return null;
  if (summary.mode === "exhausted") {
    const dot = summary.headline?.indexOf(". ");
    const boldPart = dot && dot > 0 ? summary.headline!.slice(0, dot + 1) : summary.headline;
    const restPart = dot && dot > 0 ? summary.headline!.slice(dot + 2) : undefined;
    return (
      <div className="t-fallback-now" role="status">
        <div>
          <strong>{boldPart}</strong>
          {restPart ? ` ${restPart}` : null}
        </div>
        {summary.continueLine && <div className="t-fallback-step-sub">{summary.continueLine}</div>}
      </div>
    );
  }
  if (summary.mode === "waiting") {
    return (
      <div className="t-fallback-now" role="status">
        <div>{summary.headline}</div>
      </div>
    );
  }
  return (
    <div className="t-fallback-now" role="status">
      {summary.headline && (() => {
        const dot = summary.headline.indexOf(" · ");
        return dot > 0 ? (
          <div><strong>{summary.headline.slice(0, dot)}</strong>{summary.headline.slice(dot)}</div>
        ) : (
          <div><strong>{summary.headline}</strong></div>
        );
      })()}
      {summary.nextLine && <div className="t-fallback-step-sub">{summary.nextLine}</div>}
      {summary.returnLine && <div className="t-fallback-step-sub">{summary.returnLine}</div>}
    </div>
  );
}

/** Shared step-card list supporting interactive editing and read-only viewing. */
export function FallbackStepList({
  items,
  harnesses,
  labelsByHarness,
  isOwner,
  fallbackRun,
  showRunStatus,
  hasCurrentField,
  expandedKey,
  onToggleExpand,
  onUpdateStep,
  onMove,
  onMoveToTop,
  onRemove,
  preferredModel,
  duplicateIndices,
  readonly,
  moveButtonRefs,
}: {
  items: StepItem[];
  harnesses: FallbackHarness[];
  labelsByHarness: LabelsByHarness;
  isOwner: boolean;
  fallbackRun?: FallbackRun;
  showRunStatus: boolean;
  hasCurrentField: boolean;
  expandedKey?: string;
  onToggleExpand?: (key: string) => void;
  onUpdateStep?: (key: string, next: FallbackStep, resetNote?: string) => void;
  onMove?: (index: number, offset: -1 | 1) => void;
  onMoveToTop?: (index: number) => void;
  onRemove?: (index: number) => void;
  preferredModel?: string;
  duplicateIndices: Map<number, number>;
  readonly?: boolean;
  moveButtonRefs?: React.MutableRefObject<Map<string, { up?: HTMLButtonElement | null; down?: HTMLButtonElement | null }>>;
}) {
  const baseId = useId();
  return (
    <ol className="t-fallback-steps" aria-label="Steps in priority order">
      {items.map(({ key, step }, index) => {
        const catalog = harnesses.find((h) => h.harness === step.harness);
        const src = resolveStepSource(step, catalog, labelsByHarness, isOwner);
        const runStep = showRunStatus ? fallbackRun?.steps[index] : undefined;
        const viewerProblem = readonly && runStep?.state === "unavailable"
          ? (runStep.reason === "signedOut"
            ? "Signed out"
            : runStep.reason === "permission"
              ? "Exceeds this session's current permissions."
              : "Unavailable on this runner.")
          : undefined;
        const problem = readonly ? viewerProblem : effectiveStepProblem(step, catalog, src, hasCurrentField);
        const dupOf = duplicateIndices.get(index);
        const sameAccOf = dupOf === undefined ? findSameAccountStepIndex(items, index, harnesses) : undefined;
        const badge = stepStatusBadge(runStep, !readonly && src.signedOut, problem);
        const isExpanded = !readonly && expandedKey === key;
        const warnId = `${baseId}-warn-${index}`;
        const hasWarning = dupOf !== undefined || sameAccOf !== undefined || !!problem;
        const line2 = stepSubline(step, catalog, src.option);
        const isActive = runStep?.state === "active";

        const models = catalog?.models?.models ?? [];
        const deployments = src.option?.deployments ?? [];
        const depForBedrock = step.source === "bedrock"
          ? deployments.find((d) => d.name === step.model || d.model === step.model)
          : undefined;
        const effortModel = step.source === "bedrock"
          ? (depForBedrock?.model ? models.find((m) => m.id === depForBedrock.model) : models.find((m) => m.id === step.model))
          : models.find((m) => m.id === step.model);
        const efforts = catalog?.models?.efforts.filter((e) => !effortModel?.efforts || effortModel.efforts.includes(e.id)) ?? [];
        const modes = catalog?.models?.permissionModes ?? [];
        const selectedMode = modes.find((m) => m.id === (step.permissionMode ?? ""));
        const selectedModelObj = models.find((m) => m.id === step.model);

        const availableHarnesses = harnesses.filter((h) => !h.unavailable && h.sources.length > 0);
        const harnessChoices = availableHarnesses.some((h) => h.harness === step.harness)
          ? availableHarnesses.map((h) => h.harness)
          : [step.harness, ...availableHarnesses.map((h) => h.harness)];

        const resolvedBedrockValue = step.source === "bedrock"
          ? (deployments.some((d) => d.name === step.model)
            ? step.model
            : (resolveSourceModel(deployments, step.model) ?? step.model))
          : step.model;

        const setBtnRef = (dir: "up" | "down") => (el: HTMLButtonElement | null) => {
          if (!moveButtonRefs) return;
          const prev = moveButtonRefs.current.get(key) ?? {};
          prev[dir] = el;
          moveButtonRefs.current.set(key, prev);
        };

        const titleLine = (
          <>
            <span className="t-fallback-step-main">
              <span className="t-fallback-step-title">
                <span>{index + 1} · </span>
                {src.api ? (
                  <span className="t-move-api">{src.name}</span>
                ) : (
                  <>
                    <strong>{src.name}</strong>
                    {src.detail && <span className="t-fallback-step-plan"> · {src.detail}</span>}
                  </>
                )}
              </span>
              <span className="t-fallback-step-sub">{line2}</span>
            </span>
            {badge && (
              <span className={`t-fallback-state${badge.tone === "wait" ? " wait" : badge.tone === "bad" ? " bad" : ""}`}>
                {badge.text}
              </span>
            )}
          </>
        );

        return (
          <li key={key} className={`t-fallback-step${isActive ? " on" : ""}`}>
            <div className="t-fallback-step-head">
              {readonly ? (
                <div className="t-fallback-step-toggle" aria-describedby={hasWarning ? warnId : undefined}>
                  {titleLine}
                </div>
              ) : (
                <button
                  type="button"
                  className="t-fallback-step-toggle"
                  aria-expanded={isExpanded}
                  aria-describedby={hasWarning ? warnId : undefined}
                  onClick={() => onToggleExpand?.(key)}
                >
                  {titleLine}
                </button>
              )}
              {!readonly && (
                <div className="t-fallback-step-order">
                  <IconButton
                    ref={setBtnRef("up")}
                    label={`Move step ${index + 1} up`}
                    size="sm"
                    variant="ghost"
                    isDisabled={index === 0}
                    icon={<Icon icon={ArrowUpIcon} />}
                    onClick={() => onMove?.(index, -1)}
                  />
                  <IconButton
                    ref={setBtnRef("down")}
                    label={`Move step ${index + 1} down`}
                    size="sm"
                    variant="ghost"
                    isDisabled={index === items.length - 1}
                    icon={<Icon icon={ArrowDownIcon} />}
                    onClick={() => onMove?.(index, 1)}
                  />
                </div>
              )}
            </div>

            {hasWarning && (
              <div id={warnId} className="t-fallback-warn" role="status">
                {dupOf !== undefined && (
                  <>
                    <span>Same as step {dupOf + 1}. This step would never be used.</span>
                    {!readonly && onRemove && (
                      <Button label="Remove duplicate" size="sm" variant="secondary" onClick={() => onRemove(index)} />
                    )}
                  </>
                )}
                {dupOf === undefined && sameAccOf !== undefined && (
                  <span>Same Claude account as step {sameAccOf + 1}. It shares that step's limit.</span>
                )}
                {dupOf === undefined && sameAccOf === undefined && problem && <span>{problem}</span>}
              </div>
            )}

            {isExpanded && onUpdateStep && (
              <div className="t-fallback-step-fields">
                <div>
                  <span className="t-field-label">Harness</span>
                  <div className="t-seg" role="radiogroup" aria-label={`Step ${index + 1} harness`}>
                    {harnessChoices.map((h) => (
                      <button
                        key={h}
                        type="button"
                        role="radio"
                        aria-checked={step.harness === h}
                        className={`t-seg-opt${step.harness === h ? " on" : ""}`}
                        onClick={() => {
                          if (h === step.harness) return;
                          const targetCat = harnesses.find((c) => c.harness === h);
                          const nextSrc = targetCat?.sources[0]?.source ?? "subscription";
                          const ret = retargetStep(step, h, nextSrc, harnesses, preferredModel);
                          onUpdateStep(key, ret.step, ret.resetNote);
                        }}
                      >
                        {HARNESS_LABELS[h] ?? h}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <SourcePicker
                    harness={step.harness}
                    label={`Step ${index + 1} source`}
                    ariaLabel={`Step ${index + 1} source`}
                    choices={{ options: catalog?.sources ?? [] }}
                    value={step.source}
                    accountLabels={labelsByHarness[step.harness]?.labels}
                    onChange={(nextSource) => {
                      const ret = retargetStep(step, step.harness, nextSource, harnesses, preferredModel);
                      onUpdateStep(key, ret.step, ret.resetNote);
                    }}
                  />
                  {!isOwner && <div className="t-inline-status">Account names are shown to the runner owner.</div>}
                </div>

                {hasSourceModels(step.source) ? (
                  <DeploymentPicker
                    label={`Step ${index + 1} model`}
                    ariaLabel={`Step ${index + 1} model`}
                    deployments={deployments}
                    value={resolvedBedrockValue}
                    empty={step.model ? undefined : "Choose a model"}
                    onChange={(model) => onUpdateStep(key, { ...step, model, effort: undefined })}
                  />
                ) : (
                  <div>
                    <label>
                      <span className="t-field-label">Step {index + 1} model</span>
                      <select
                        aria-label={`Step ${index + 1} model`}
                        className="t-select"
                        value={step.model}
                        onChange={(e) => onUpdateStep(key, { ...step, model: e.target.value, effort: undefined })}
                      >
                        <option value="">Choose a model</option>
                        {step.model && !models.some((m) => m.id === step.model) && (
                          <option value={step.model}>{modelLabel(step.model, models)} (unavailable)</option>
                        )}
                        {models.map((m) => (
                          <option key={m.id} value={m.id}>{m.label}</option>
                        ))}
                      </select>
                    </label>
                    {selectedModelObj?.description && (
                      <div className="t-inline-status">{selectedModelObj.description}</div>
                    )}
                  </div>
                )}

                <div className="t-fallback-pair">
                  <label>
                    <span className="t-field-label">Step {index + 1} effort</span>
                    <select
                      aria-label={`Step ${index + 1} effort`}
                      className="t-select"
                      value={step.effort ?? ""}
                      onChange={(e) => onUpdateStep(key, { ...step, effort: e.target.value || undefined })}
                    >
                      <option value="">Default</option>
                      {step.effort && !efforts.some((e) => e.id === step.effort) && (
                        <option value={step.effort}>{effortLabel(step.effort)} (unavailable)</option>
                      )}
                      {efforts.map((e) => (
                        <option key={e.id} value={e.id}>{e.label}</option>
                      ))}
                    </select>
                  </label>

                  <label>
                    <span className="t-field-label">Step {index + 1} permissions</span>
                    <select
                      aria-label={`Step ${index + 1} permissions`}
                      className="t-select"
                      value={step.permissionMode ?? ""}
                      onChange={(e) => onUpdateStep(key, { ...step, permissionMode: e.target.value || undefined })}
                    >
                      <option value="">Default (matches this session, never higher)</option>
                      {step.permissionMode && !modes.some((m) => m.id === step.permissionMode) && (
                        <option value={step.permissionMode}>{permissionModeLabel(step.permissionMode)} (unavailable)</option>
                      )}
                      {modes.map((m) => (
                        <option key={m.id} value={m.id}>{m.label}</option>
                      ))}
                    </select>
                  </label>
                </div>
                {selectedMode?.description && (
                  <div className="t-inline-status">{selectedMode.description}</div>
                )}

                <div className="t-fallback-step-foot">
                  <Button label="Move to top" size="sm" variant="secondary" isDisabled={index === 0} onClick={() => onMoveToTop?.(index)} />
                  <Button label="Remove step" size="sm" variant="secondary" className="t-fallback-remove-btn" onClick={() => onRemove?.(index)} />
                </div>
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

export function FallbackChainDialog({
  runnerId,
  sessionId,
  state: propState,
  initialSetup,
  onClose,
}: {
  runnerId: string;
  sessionId: string;
  state?: LiveState;
  initialSetup?: FallbackSetup;
  onClose: () => void;
}) {
  const hasDom = typeof document !== "undefined" && typeof document.createElement === "function";
  const vk = viewKey(runnerId, sessionId);
  const reactiveRunner = useStore((s) => s.runners.find((r) => r.id === runnerId));
  const reactiveOpenState = useStore((s) => s.views[vk]?.state);
  const runner = hasDom ? reactiveRunner : useStore.getState().runners.find((r) => r.id === runnerId);
  const storeState = hasDom ? reactiveOpenState : useStore.getState().views[vk]?.state;
  const state = propState ?? storeState;
  const isOwner = accessOf(runner) === "manage";

  const [setup, setSetup] = useState<FallbackSetup | undefined>(initialSetup);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [items, setItems] = useState<StepItem[]>(() => (initialSetup?.chain.steps ?? []).map(makeStepItem));
  const [enabled, setEnabled] = useState(() => (initialSetup?.saved ? initialSetup.chain.enabled : false));
  const [continueOnReset, setContinueOnReset] = useState(() => !!initialSetup?.chain.continueOnReset);
  const [expandedKey, setExpandedKey] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [saveError, setSaveError] = useState<string>();

  const [autoTurnedOn, setAutoTurnedOn] = useState(false);
  const userToggledRef = useRef(false);
  const [resetNote, setResetNote] = useState<string>();
  const [undoRemove, setUndoRemove] = useState<{ index: number; item: StepItem; stepNum: number }>();
  const [undoPreset, setUndoPreset] = useState<{ name: string; prevItems: StepItem[] }>();

  const [presetError, setPresetError] = useState<string>();
  const [presetModal, setPresetModal] = useState<
    | { kind: "save" }
    | { kind: "rename"; preset: FallbackPreset }
    | { kind: "delete"; preset: FallbackPreset }
  >();
  const [presetName, setPresetName] = useState("");
  const [presetBusy, setPresetBusy] = useState(false);

  const moveRefs = useRef(new Map<string, { up?: HTMLButtonElement | null; down?: HTMLButtonElement | null }>());
  const [pendingFocus, setPendingFocus] = useState<{ key: string; dir: "up" | "down" }>();

  // Unconditional label hooks for every supported harness (G8).
  const claudeLabels = useAccountLabel(runnerId, "claude", true);
  const codexLabels = useAccountLabel(runnerId, "codex", true);
  const antigravityLabels = useAccountLabel(runnerId, "antigravity", true);

  const labelsByHarness: LabelsByHarness = useMemo(() => {
    const map = new Map<HarnessId, typeof claudeLabels>([
      ["claude", claudeLabels],
      ["codex", codexLabels],
      ["antigravity", antigravityLabels],
    ]);
    const out: LabelsByHarness = {};
    for (const h of ALL_HARNESSES) {
      const l = map.get(h);
      if (l?.labels || l?.entries || l?.probes) {
        out[h] = { labels: l.labels ?? {}, entries: l.entries ?? {}, probes: l.probes ?? {} };
      }
    }
    return out;
  }, [claudeLabels, codexLabels, antigravityLabels]);

  useEffect(() => {
    if (initialSetup && reloadNonce === 0) return;
    let open = true;
    setLoadError(undefined);
    setSetup(undefined);
    rpc(runnerId, "fallbackSetup", { sessionId }).then((result) => {
      if (!open) return;
      setSetup(result);
      setItems(result.chain.steps.map(makeStepItem));
      setEnabled(result.saved ? result.chain.enabled : false);
      setContinueOnReset(!!result.chain.continueOnReset);
      userToggledRef.current = false;
      setAutoTurnedOn(false);
    }, (e: Error) => {
      if (open) setLoadError(e.message || "Couldn't load fallback chain.");
    });
    return () => { open = false; };
  }, [runnerId, sessionId, reloadNonce]);

  useEffect(() => {
    if (!pendingFocus) return;
    const rec = moveRefs.current.get(pendingFocus.key);
    const preferred = pendingFocus.dir === "up" ? rec?.up : rec?.down;
    const fallback = pendingFocus.dir === "up" ? rec?.down : rec?.up;
    const target = preferred && !preferred.disabled ? preferred : fallback;
    target?.focus();
    setPendingFocus(undefined);
  }, [pendingFocus, items]);

  const noteDeliberateEdit = () => {
    if (setup && !setup.saved && !userToggledRef.current && !enabled) {
      setEnabled(true);
      setAutoTurnedOn(true);
    }
  };

  const harnesses = setup?.harnesses ?? [];
  const stepList = items.map((i) => i.step);
  const dirty = !!setup && (!stepsEqual(stepList, setup.chain.steps) || enabled !== (setup.saved ? setup.chain.enabled : false) || continueOnReset !== !!setup.chain.continueOnReset);
  const orderDirty = !!setup && !stepsEqual(stepList, setup.chain.steps);
  const stepsDirtyForStatus = !!setup && !stepsEqual(stepList, setup.chain.steps);

  const validation = useMemo(
    () => validateChainForSave(items, harnesses, enabled, !!setup?.current),
    [items, harnesses, enabled, setup?.current],
  );
  const presetBlocked = !setup || validation.serialized.length === 0 || (enabled && (
    validation.blockingDraftIndex !== undefined ||
    validation.duplicateIndices.size > 0 ||
    !!validation.olderRunnerBedrockError
  ));

  const saveBlocked = !setup || busy || (enabled && (
    validation.emptyBlocked ||
    validation.blockingDraftIndex !== undefined ||
    validation.duplicateIndices.size > 0 ||
    !!validation.olderRunnerBedrockError
  ));

  const moveStep = (index: number, offset: -1 | 1) => {
    const moved = items[index];
    if (!moved) return;
    noteDeliberateEdit();
    setUndoRemove(undefined);
    setUndoPreset(undefined);
    setItems((old) => {
      const next = [...old];
      [next[index], next[index + offset]] = [next[index + offset]!, next[index]!];
      return next;
    });
    setPendingFocus({ key: moved.key, dir: offset === -1 ? "up" : "down" });
  };

  const moveToTop = (index: number) => {
    if (index <= 0) return;
    const moved = items[index];
    if (!moved) return;
    noteDeliberateEdit();
    setUndoRemove(undefined);
    setUndoPreset(undefined);
    setItems((old) => {
      const next = [...old];
      const [picked] = next.splice(index, 1);
      if (picked) next.unshift(picked);
      return next;
    });
  };

  const removeStep = (index: number) => {
    const removed = items[index];
    if (!removed) return;
    noteDeliberateEdit();
    setUndoPreset(undefined);
    setUndoRemove({ index, item: removed, stepNum: index + 1 });
    setItems((old) => old.filter((_, i) => i !== index));
    if (expandedKey === removed.key) setExpandedKey(undefined);
  };

  const addSourceStep = (harness: HarnessId, source: BillingSource) => {
    if (items.length >= 50) return;
    noteDeliberateEdit();
    setUndoRemove(undefined);
    setUndoPreset(undefined);
    const item = makeStepItem(newStepForSource(harness, source, harnesses, setup?.current));
    setItems((old) => [...old, item]);
    setExpandedKey(item.key);
  };

  const submitSave = async () => {
    if (saveBlocked) return;
    setBusy(true);
    setSaveError(undefined);
    try {
      await rpc(runnerId, "setFallbackChain", { sessionId, enabled, steps: validation.serialized, continueOnReset });
      onClose();
    } catch (e) {
      setSaveError((e as Error).message || "Couldn't save fallback chain.");
    } finally {
      setBusy(false);
    }
  };

  const runPresetAction = async (edit: FallbackPresetEdit) => {
    setPresetBusy(true);
    setPresetError(undefined);
    try {
      const presets = await rpc(runnerId, "editFallbackPreset", edit);
      setSetup((old) => old && { ...old, presets });
      setPresetModal(undefined);
      setPresetName("");
    } catch (e) {
      setPresetError((e as Error).message || "Preset update failed.");
    } finally {
      setPresetBusy(false);
    }
  };

  const addMenuGroups = harnesses.filter((h) => !h.unavailable && h.sources.length > 0);

  return (
    <Dialog isOpen onOpenChange={(open) => !open && !busy && !presetBusy && onClose()} width={520} purpose="form">
      <DialogHeader
        title="Fallback chain"
        subtitle="When this session hits a usage limit, it moves to the next step."
        onOpenChange={(open) => !open && !busy && !presetBusy && onClose()}
      />
      <div className="t-form" style={{ padding: 16 }}>
        {!setup && !loadError && (
          <div className="t-inline-status" role="status">
            <span className="t-css-spinner" aria-hidden /> Loading logins and models…
          </div>
        )}
        {loadError && (
          <div className="t-form-error" role="alert">
            <div>{loadError}</div>
            <Button label="Try again" size="sm" variant="secondary" onClick={() => setReloadNonce((n) => n + 1)} />
          </div>
        )}
        {setup && (
          <>
            {setup.saved && setup.chain.enabled && state?.fallbackRun && (
              <FallbackNowCard
                chain={setup.chain}
                run={state.fallbackRun}
                state={state}
                harnesses={harnesses}
                labelsByHarness={labelsByHarness}
                isOwner={isOwner}
                dirty={dirty}
              />
            )}

            <div>
              <label className="t-check">
                <input
                  type="checkbox"
                  checked={enabled}
                  disabled={busy}
                  onChange={(e) => {
                    userToggledRef.current = true;
                    setAutoTurnedOn(false);
                    setEnabled(e.target.checked);
                  }}
                />
                Use for this session
              </label>
              {autoTurnedOn && (
                <div className="t-inline-status">Turned on. Untick to save without using it.</div>
              )}
            </div>

            <div>
              <label className="t-check">
                <input
                  type="checkbox"
                  checked={continueOnReset}
                  disabled={busy || !enabled}
                  onChange={(e) => setContinueOnReset(e.target.checked)}
                />
                Continue when a limit resets
              </label>
              <div className="t-inline-status">
                If every step is waiting, Tether sends “continue” a minute after the first one frees up.
              </div>
            </div>

            <div>
              <span className="t-field-label">Order</span>
              {items.length === 0 ? (
                <div className="t-fallback-now">
                  <div className="t-dialog-text">No steps yet. Each step is a login or key to try, in order.</div>
                  {setup.current && (() => {
                    const cur = setup.current;
                    const cat = harnesses.find((h) => h.harness === cur.harness);
                    const fakeStep: FallbackStep = { ...cur };
                    const disp = resolveStepSource(fakeStep, cat, labelsByHarness, isOwner);
                    return (
                      <div>
                        <Button
                          label={`Start from this session (${HARNESS_LABELS[cur.harness]} · ${disp.name})`}
                          variant="primary"
                          size="sm"
                          onClick={() => {
                            noteDeliberateEdit();
                            const item = makeStepItem({ ...cur });
                            setItems([item]);
                            setExpandedKey(item.key);
                          }}
                        />
                      </div>
                    );
                  })()}
                </div>
              ) : (
                <FallbackStepList
                  items={items}
                  harnesses={harnesses}
                  labelsByHarness={labelsByHarness}
                  isOwner={isOwner}
                  fallbackRun={state?.fallbackRun}
                  showRunStatus={setup.saved && enabled && !stepsDirtyForStatus}
                  hasCurrentField={!!setup.current}
                  expandedKey={expandedKey}
                  onToggleExpand={(k) => setExpandedKey((old) => (old === k ? undefined : k))}
                  onUpdateStep={(k, next, note) => {
                    noteDeliberateEdit();
                    setUndoPreset(undefined);
                    if (note) setResetNote(note);
                    setItems((old) => old.map((entry) => (entry.key === k ? { ...entry, step: next } : entry)));
                  }}
                  onMove={moveStep}
                  onMoveToTop={moveToTop}
                  onRemove={removeStep}
                  preferredModel={setup.current?.model}
                  duplicateIndices={validation.duplicateIndices}
                  moveButtonRefs={moveRefs}
                />
              )}
              {resetNote && <div className="t-inline-status" role="status">{resetNote}</div>}
              {undoRemove && (
                <div className="t-inline-status" role="status">
                  Step {undoRemove.stepNum} removed.{" "}
                  <Button
                    label="Undo"
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      const restored = undoRemove;
                      setUndoRemove(undefined);
                      setItems((old) => {
                        const next = [...old];
                        next.splice(Math.min(restored.index, next.length), 0, restored.item);
                        return next;
                      });
                    }}
                  />
                </div>
              )}
            </div>

            <div className="t-azure-foot">
              <DropdownMenu
                menuMaxHeight={360}
                renderTrigger={(p) => (
                  <Button label="Add step" variant="secondary" size="sm" isDisabled={busy || items.length >= 50 || addMenuGroups.length === 0} {...p} />
                )}
              >
                {addMenuGroups.map((cat) => {
                  const ordered = [...cat.sources].sort((a, b) => Number(isApiBilling(a.billing)) - Number(isApiBilling(b.billing)));
                  return (
                    <DropdownMenuGroup key={cat.harness} title={HARNESS_LABELS[cat.harness] ?? cat.harness}>
                      {ordered.map((opt) => {
                        const inStepIdx = items.findIndex((i) => i.step.harness === cat.harness && i.step.source === opt.source);
                        const lbl = (isOwner ? labelsByHarness[cat.harness]?.labels?.[opt.source] : undefined) || opt.billing.label;
                        return (
                          <DropdownMenuItem
                            key={`${cat.harness}:${opt.source}`}
                            label={lbl}
                            description={inStepIdx >= 0 ? `In step ${inStepIdx + 1}` : undefined}
                            onClick={() => addSourceStep(cat.harness, opt.source)}
                          />
                        );
                      })}
                    </DropdownMenuGroup>
                  );
                })}
              </DropdownMenu>
              {items.length >= 50 && <span className="t-inline-status">You can add up to 50 steps.</span>}
            </div>

            <details className="t-credential-rates">
              <summary>Presets on this runner ({setup.presets.length})</summary>
              <div className="t-fallback-preset-list">
                {undoPreset && (
                  <div className="t-inline-status" role="status">
                    Loaded “{undoPreset.name}”.{" "}
                    <Button
                      label="Undo"
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setItems(undoPreset.prevItems);
                        setUndoPreset(undefined);
                      }}
                    />
                  </div>
                )}
                {setup.presets.map((preset) => {
                  const summaryText = preset.steps.map((st) => {
                    const cat = harnesses.find((h) => h.harness === st.harness);
                    return resolveStepSource(st, cat, labelsByHarness, isOwner).name;
                  }).join(" → ");
                  return (
                    <div key={preset.id} className="t-fallback-preset-row">
                      <div className="t-fallback-preset-info">
                        <span className="t-fallback-preset-name">{preset.name}</span>
                        <span className="t-fallback-preset-summary">{summaryText}</span>
                      </div>
                      <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                        <Button
                          label="Use"
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            const prevItems = items;
                            noteDeliberateEdit();
                            setUndoRemove(undefined);
                            setUndoPreset({ name: preset.name, prevItems });
                            setItems(preset.steps.map(makeStepItem));
                            setExpandedKey(undefined);
                          }}
                        />
                        <Button
                          label="Rename…"
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            setPresetError(undefined);
                            setPresetName(preset.name);
                            setPresetModal({ kind: "rename", preset });
                          }}
                        />
                        <Button
                          label="Delete…"
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            setPresetError(undefined);
                            setPresetModal({ kind: "delete", preset });
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
                <div>
                  <Button
                    label="Save as preset…"
                    size="sm"
                    variant="secondary"
                    isDisabled={presetBlocked}
                    onClick={() => {
                      setPresetError(undefined);
                      setPresetName("");
                      setPresetModal({ kind: "save" });
                    }}
                  />
                </div>
                {presetError && <div role="alert" className="t-form-error">{presetError}</div>}
              </div>
            </details>

            {setup.saved && setup.chain.active !== undefined && orderDirty && (
              <div className="t-inline-status">
                Saving a new order starts again from step 1 and clears waiting times.
              </div>
            )}

            {validation.droppedDrafts > 0 && (
              <div className="t-inline-status" role="status">
                {validation.droppedDrafts} unfinished {validation.droppedDrafts === 1 ? "step" : "steps"} won't be saved.
              </div>
            )}

            {enabled && validation.blockingDraftIndex !== undefined && (
              <div role="alert" className="t-form-error">
                Pick a model for step {validation.blockingDraftIndex + 1}.
              </div>
            )}

            {enabled && validation.olderRunnerBedrockError && (
              <div role="alert" className="t-form-error">{validation.olderRunnerBedrockError}</div>
            )}

            {items.map(({ key, step }, idx) => {
              const cat = harnesses.find((h) => h.harness === step.harness);
              const src = resolveStepSource(step, cat, labelsByHarness, isOwner);
              if (src.api && !src.missing) {
                return (
                  <div key={`${key}-api-note`} className="t-inline-status t-fallback-api-note">
                    Step {idx + 1} bills your {src.name} per token.
                  </div>
                );
              }
              if (src.signedOut) {
                const cleanName = src.name.replace(/ · signed out$/, "");
                return (
                  <div key={`${key}-out-note`} className="t-inline-status">
                    Step {idx + 1} will be skipped until {cleanName} is signed in.
                  </div>
                );
              }
              return null;
            })}

            {saveError && <div role="alert" className="t-form-error">{saveError}</div>}
          </>
        )}
      </div>

      <div className="t-dialog-actions t-fallback-footer">
        <Button label="Cancel" variant="secondary" isDisabled={busy} onClick={onClose} />
        <Button
          label={busy ? "Saving…" : "Save"}
          variant="primary"
          isDisabled={saveBlocked}
          onClick={() => void submitSave()}
        />
      </div>

      {presetModal && (
        <Dialog isOpen onOpenChange={(o) => !o && !presetBusy && setPresetModal(undefined)} width={400} purpose="form">
          <DialogHeader
            title={
              presetModal.kind === "save" ? "Save as preset"
                : presetModal.kind === "rename" ? "Rename preset"
                : "Delete preset"
            }
            onOpenChange={(o) => !o && !presetBusy && setPresetModal(undefined)}
          />
          {presetModal.kind === "delete" ? (
            <div className="t-form" style={{ padding: 16 }}>
              <p className="t-dialog-text">Delete “{presetModal.preset.name}” for everyone on this runner?</p>
              {presetError && <div role="alert" className="t-form-error">{presetError}</div>}
              <div className="t-dialog-actions">
                <Button label="Cancel" variant="secondary" isDisabled={presetBusy} onClick={() => setPresetModal(undefined)} />
                <Button
                  label={presetBusy ? "Deleting…" : "Delete"}
                  variant="primary"
                  isDisabled={presetBusy}
                  onClick={() => void runPresetAction({ action: "delete", id: presetModal.preset.id })}
                />
              </div>
            </div>
          ) : (
            <form
              className="t-form"
              style={{ padding: 16 }}
              onSubmit={(e) => {
                e.preventDefault();
                if (!presetName.trim() || presetBusy) return;
                if (presetModal.kind === "save") {
                  void runPresetAction({ action: "save", name: presetName.trim(), steps: validation.serialized });
                } else {
                  void runPresetAction({ action: "rename", id: presetModal.preset.id, name: presetName.trim() });
                }
              }}
            >
              <label>
                <span className="t-field-label">Preset name</span>
                <input
                  className="t-search"
                  autoFocus
                  required
                  maxLength={80}
                  value={presetName}
                  onChange={(e) => setPresetName(e.target.value)}
                />
              </label>
              {presetError && <div role="alert" className="t-form-error">{presetError}</div>}
              <div className="t-dialog-actions">
                <Button label="Cancel" variant="secondary" isDisabled={presetBusy} onClick={() => setPresetModal(undefined)} />
                <Button
                  label={presetBusy ? "Saving…" : presetModal.kind === "save" ? "Save preset" : "Rename"}
                  variant="primary"
                  type="submit"
                  isDisabled={presetBusy || !presetName.trim()}
                />
              </div>
            </form>
          )}
        </Dialog>
      )}
    </Dialog>
  );
}

/** Read-only fallback chain viewer for view access, built from live state with zero RPC (PR 5). */
export function FallbackViewerDialog({
  state,
  onClose,
}: {
  state: LiveState;
  onClose: () => void;
}) {
  const chain = state.fallbackChain;
  const harnesses = useMemo(() => viewerHarnessesFromChain(chain), [chain]);
  const items = useMemo(
    () => (chain?.steps ?? []).map((step, i): StepItem => ({ key: `view-${i}`, step })),
    [chain],
  );
  return (
    <Dialog isOpen onOpenChange={(open) => !open && onClose()} width={520} purpose="form">
      <DialogHeader
        title="Fallback chain"
        subtitle="When this session hits a usage limit, it moves to the next step."
        onOpenChange={(open) => !open && onClose()}
      />
      <div className="t-form" style={{ padding: 16 }}>
        {!chain?.enabled && <div className="t-inline-status">Fallback chain is off for this session.</div>}
        {chain?.enabled && state.fallbackRun && (
          <FallbackNowCard
            chain={chain}
            run={state.fallbackRun}
            state={state}
            harnesses={harnesses}
            labelsByHarness={{}}
            isOwner={false}
          />
        )}
        {chain?.enabled && !state.fallbackRun && state.fallbackWaiting && (
          <div className="t-fallback-now" role="status">
            <div>Waiting for background work before switching fallback step.</div>
          </div>
        )}
        {items.length > 0 && (
          <div>
            <span className="t-field-label">Order</span>
            <FallbackStepList
              items={items}
              harnesses={harnesses}
              labelsByHarness={{}}
              isOwner={false}
              fallbackRun={state.fallbackRun}
              showRunStatus={!!chain?.enabled && !!state.fallbackRun}
              hasCurrentField={!!state.fallbackRun}
              duplicateIndices={new Map()}
              readonly
            />
          </div>
        )}
      </div>
      <div className="t-dialog-actions t-fallback-footer">
        <Button label="Close" variant="secondary" onClick={onClose} />
      </div>
    </Dialog>
  );
}
