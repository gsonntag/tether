// The fallback chain (SPEC fallback chains), inside the plan menu: whether the session switches when
// its plan runs out, and to what, in order. Each change saves at once (setFallbackChain); a step
// starts on its harness's first model, changeable in its row. Presets, and a step's own effort and
// mode, are kept as they are (the runner still has them) but not edited here.

import { useEffect, useState } from "react";
import { Icon } from "@astryxdesign/core/Icon";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, XMarkIcon } from "@heroicons/react/24/outline";
import type { BillingSource } from "../../../shared/credentials";
import { fallbackStepProblem, type FallbackHarness, type FallbackSetup, type FallbackStep } from "../../../shared/fallbackChain";
import { HARNESS_LABELS, type Choice, type HarnessId } from "../../../shared/transcript";
import { useAccountLabel } from "../accountLabel";
import { rpc } from "../connection";

const modelsFor = (catalog: FallbackHarness | undefined, source: string): Choice[] =>
  source === "azure"
    ? (catalog?.sources.find((o) => o.source === source)?.deployments?.map(({ name, model }) => ({ id: name, label: model ? `${name} · ${model}` : name })) ?? [])
    : (catalog?.models?.models ?? []);

export function FallbackSection({ runnerId, sessionId, active }: { runnerId: string; sessionId: string; active?: number }) {
  const [setup, setSetup] = useState<FallbackSetup>();
  const [error, setError] = useState<string>();
  const [adding, setAdding] = useState(false);
  const claude = useAccountLabel(runnerId, "claude", true);
  const codex = useAccountLabel(runnerId, "codex", true);
  const agy = useAccountLabel(runnerId, "antigravity", true);
  const labels = (h: HarnessId) => (h === "claude" ? claude.labels : h === "codex" ? codex.labels : h === "antigravity" ? agy.labels : undefined);

  useEffect(() => {
    let open = true;
    rpc(runnerId, "fallbackSetup", { sessionId }).then((s) => open && setSetup(s), (e: Error) => open && setError(e.message));
    return () => void (open = false);
  }, [runnerId, sessionId]);
  if (error) return <div className="t-where-note error t-plan-pad">{error}</div>;
  if (!setup) return <div className="t-where-note t-plan-pad">Loading…</div>;

  const chain = setup.chain;
  const save = (next: { enabled?: boolean; steps?: FallbackStep[]; continueOnReset?: boolean }) => {
    const merged = { enabled: next.enabled ?? chain.enabled, steps: next.steps ?? chain.steps, continueOnReset: next.continueOnReset ?? !!chain.continueOnReset };
    // On with no step yet: nothing to switch to, so it stays off until one is added.
    const enabled = merged.enabled && merged.steps.length > 0;
    setSetup({ ...setup, saved: true, chain: { ...chain, ...merged, enabled } });
    setError(undefined);
    void rpc(runnerId, "setFallbackChain", { sessionId, ...merged, enabled }).catch((e: Error) => setError(e.message));
  };
  const catalogOf = (h: HarnessId) => setup.harnesses.find((c) => c.harness === h);
  const sourceLabel = (h: HarnessId, source: BillingSource) => labels(h)?.[source] || catalogOf(h)?.sources.find((o) => o.source === source)?.billing.label || source;
  const steps = chain.steps;
  const move = (i: number, by: number) => {
    const next = [...steps];
    [next[i], next[i + by]] = [next[i + by]!, next[i]!];
    save({ steps: next });
  };
  const options = setup.harnesses.filter((c) => !c.unavailable).flatMap((c) => c.sources.map((o) => ({ harness: c.harness, source: o.source as BillingSource, catalog: c })));
  const add = (harness: HarnessId, source: BillingSource, catalog: FallbackHarness) => {
    setAdding(false);
    save({ enabled: true, steps: [...steps, { harness, source, model: modelsFor(catalog, source)[0]?.id ?? "" }] });
  };

  return (
    <div className="t-plan-fallback">
      <label className="t-where-item t-plan-toggle">
        <input type="checkbox" checked={chain.enabled} disabled={!steps.length} onChange={(e) => save({ enabled: e.target.checked })} />
        <span className="t-where-text">
          <span className="t-where-name">Switch when this plan runs out</span>
          <span className="t-where-sub">{steps.length ? `To the first of these that has room${active !== undefined && chain.enabled ? ` · now on ${active + 1} of ${steps.length}` : ""}` : "Add where to go next"}</span>
        </span>
      </label>
      {steps.length > 0 && (
        <ol className="t-plan-steps">
          {steps.map((step, i) => {
            const catalog = catalogOf(step.harness);
            const models = modelsFor(catalog, step.source);
            const problem = fallbackStepProblem(step, catalog);
            return (
              <li key={`${i}:${step.harness}:${step.source}`} className={`t-plan-step${active === i && chain.enabled ? " on" : ""}`}>
                <span className="t-plan-step-n">{i + 1}</span>
                <span className="t-where-text">
                  <span className="t-where-name">{HARNESS_LABELS[step.harness]} · {sourceLabel(step.harness, step.source)}</span>
                  <select className="t-plan-model" aria-label={`Model for step ${i + 1}`} value={step.model} onChange={(e) => save({ steps: steps.map((s, j) => (j === i ? { ...s, model: e.target.value, effort: undefined } : s)) })}>
                    {!models.some((m) => m.id === step.model) && <option value={step.model}>{step.model || "Choose a model"}</option>}
                    {models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                  </select>
                  {problem && <span className="t-where-sub error">{problem}</span>}
                </span>
                <button type="button" className="t-plan-icon" aria-label={`Move step ${i + 1} up`} disabled={!i} onClick={() => move(i, -1)}><Icon icon={ArrowUpIcon} size="sm" /></button>
                <button type="button" className="t-plan-icon" aria-label={`Move step ${i + 1} down`} disabled={i === steps.length - 1} onClick={() => move(i, 1)}><Icon icon={ArrowDownIcon} size="sm" /></button>
                <button type="button" className="t-plan-icon" aria-label={`Remove step ${i + 1}`} onClick={() => save({ steps: steps.filter((_, j) => j !== i) })}><Icon icon={XMarkIcon} size="sm" /></button>
              </li>
            );
          })}
        </ol>
      )}
      {adding ? (
        <div className="t-plan-add" role="listbox" aria-label="Add a fallback">
          {options.map((o) => (
            <button type="button" role="option" aria-selected={false} key={`${o.harness}:${o.source}`} className="t-where-item" onClick={() => add(o.harness, o.source, o.catalog)}>
              <span className="t-where-text">
                <span className="t-where-name">{HARNESS_LABELS[o.harness]} · {sourceLabel(o.harness, o.source)}</span>
              </span>
            </button>
          ))}
          {!options.length && <div className="t-where-empty">No other plans or keys on this runner.</div>}
        </div>
      ) : (
        <button type="button" className="t-where-item" disabled={steps.length >= 50} onClick={() => setAdding(true)}>
          <Icon icon={PlusIcon} size="sm" />
          <span className="t-where-name">Add a fallback…</span>
        </button>
      )}
      {steps.length > 0 && (
        <label className="t-where-item t-plan-toggle">
          <input type="checkbox" checked={!!chain.continueOnReset} disabled={!chain.enabled} onChange={(e) => save({ continueOnReset: e.target.checked })} />
          <span className="t-where-text">
            <span className="t-where-name">Keep going when a limit resets</span>
            <span className="t-where-sub">If every one runs out, it continues once one has room</span>
          </span>
        </label>
      )}
    </div>
  );
}
