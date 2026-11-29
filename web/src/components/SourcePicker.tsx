import { isApiBilling } from "../../../shared/labels";
import { missingSourceLabel, type BillingSource, type SourceChoices, type SourceOption } from "../../../shared/credentials";
import type { HarnessId } from "../../../shared/transcript";

/** What a session will draw from: a choice when there are several, in the API colour on a key. */
export function SourcePicker({
  choices,
  value,
  onChange,
  accountLabels,
  harness = "claude",
  label: fieldLabel = "Source",
  ariaLabel,
}: {
  accountLabels?: Partial<Record<BillingSource, string>>;
  choices?: SourceChoices;
  value?: BillingSource;
  onChange: (source: BillingSource) => void;
  harness?: HarnessId;
  label?: string;
  ariaLabel?: string;
}) {
  const options = choices?.options ?? [];
  const inOptions = value !== undefined && options.some((o) => o.source === value);
  const picked = options.find((o) => o.source === value) ?? options[0];
  const missing = value !== undefined && !inOptions;
  if (!picked && !missing) return null;
  const optionText = (option: SourceOption) => accountLabels?.[option.source] || option.billing.label;
  const api = !missing && picked ? isApiBilling(picked.billing) : false;
  if (!missing && options.length === 1 && picked) {
    return (
      <div>
        <span className="t-field-label">{fieldLabel}</span>
        <div>{api ? <span className="t-move-api">{optionText(picked)}</span> : optionText(picked)}</div>
      </div>
    );
  }
  return (
    <label>
      <span className="t-field-label">{fieldLabel}</span>
      <select
        aria-label={ariaLabel ?? fieldLabel}
        className={`t-select${api ? " t-source-api" : ""}`}
        value={missing ? value : picked!.source}
        onChange={(e) => onChange(e.target.value as BillingSource)}
      >
        {missing && <option value={value}>{missingSourceLabel(harness, value!)}</option>}
        {options.map((o) => (
          <option key={o.source} value={o.source}>
            {optionText(o)}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Configured source models, including a single deployment on older runners. */
export const sourceModels = (option?: SourceOption): { name: string; model?: string }[] | undefined =>
  option?.deployments?.length ? option.deployments : option?.deployment ? [{ name: option.deployment }] : undefined;

/** Model choices for Azure and Bedrock. */
export function DeploymentPicker({
  deployments,
  value,
  onChange,
  label: fieldLabel = "Model",
  ariaLabel,
  empty,
}: {
  deployments: { name: string; model?: string }[];
  value?: string;
  onChange: (name: string) => void;
  label?: string;
  ariaLabel?: string;
  empty?: string;
}) {
  const missing = !!value && !deployments.some((d) => d.name === value);
  return (
    <label>
      <span className="t-field-label">{fieldLabel}</span>
      <select aria-label={ariaLabel ?? fieldLabel} className="t-select" value={value ?? ""} onChange={(e) => onChange(e.target.value)}>
        {empty !== undefined && <option value="">{empty}</option>}
        {missing && <option value={value}>{value} (unavailable)</option>}
        {deployments.map((d) => (
          <option key={d.name} value={d.name}>
            {d.model && d.model !== d.name ? `${d.name} · ${d.model}` : d.name}
          </option>
        ))}
      </select>
    </label>
  );
}
