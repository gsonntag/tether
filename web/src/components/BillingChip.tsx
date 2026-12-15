import { useEffect, useState } from "react";
import { Icon } from "@astryxdesign/core/Icon";
import { Popover } from "@astryxdesign/core/Popover";
import { ArrowsRightLeftIcon, CheckIcon } from "@heroicons/react/24/outline";
import { FallbackSection } from "./FallbackSection";
import { ChevronDownIcon } from "@heroicons/react/16/solid";
import { costChip } from "../../../shared/costs";
import type { BillingSource, SourceChoices } from "../../../shared/credentials";
import { isApiBilling, planChip, planLines, usageChip } from "../../../shared/labels";
import { UNKNOWN_BILLING, type HarnessCapabilities, type HarnessId, type LiveState, type SessionSummary } from "../../../shared/transcript";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { invalidateAccountLabelCache, useAccountLabel } from "../accountLabel";
import { isAccountSource } from "../../../shared/credentials";
import { rpc } from "../connection";
import { navigate } from "../route";
import { billingForDisplay, CURRENT_SOURCE, sourceMenu } from "../sourceMenu";
import { useStore } from "../store";

const known = new Map<string, SourceChoices>();

/** The runner's answer, kept between sessions so the chip doesn't change shape. None: a plain chip. */
export function useSources(runnerId: string, harness: HarnessId, wanted: boolean) {
  const key = `${runnerId}\0${harness}`;
  const [, loaded] = useState(0);
  const refresh = () => {
    if (!wanted) return;
    void rpc(runnerId, "billingSources", { harness }).then((c) => known.set(key, c), () => known.delete(key)).then(() => loaded((n) => n + 1));
  };
  const link = useStore((s) => s.link);
  const online = useStore((s) => s.runners.find((r) => r.id === runnerId)?.online);
  useEffect(() => {
    if (link === "open" && online) refresh();
  }, [key, wanted, link, online]);
  return { choices: wanted ? known.get(key) : undefined, refresh };
}

/**
 * What the session draws from, loud on a key, and the way to change it.
 */
/** An account's name as a chip short of room says it: its first part, an email's name ("dev@example.com · Max" -> "dev"). */
export const shortAccount = (label: string) => {
  const first = label.split(" · ")[0]!.trim();
  return first.includes("@") ? first.split("@")[0]! : first;
};

/** `compact`: in the composer's bar, the account by its short name (the whole name in its tooltip and label). */
export function BillingChip({ runnerId, session, state, capabilities, onSwitch, onRetryThrottled, compact }: { runnerId: string; session: SessionSummary; state: LiveState; capabilities?: HarnessCapabilities; onSwitch: (source: BillingSource) => void; onRetryThrottled?: (on: boolean) => void; compact?: boolean }) {
  // A side chat keeps its session's source (SPEC §16a).
  const changeable = !session.parentSessionId && !session.sideOf && !!capabilities?.sourceSwitch;
  const { choices, refresh } = useSources(runnerId, session.harness, changeable);
  const account = useAccountLabel(runnerId, session.harness, !session.parentSessionId && !session.sideOf);
  const [renaming, setRenaming] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const billing = billingForDisplay(state) ?? UNKNOWN_BILLING;
  const shownSource = billing.source ?? (billing.kind === "plan" ? "subscription" : undefined);
  const billingLabel = (shownSource && account.labels?.[shownSource]) || billing.label;
  const displayBilling = billingLabel === billing.label ? billing : { ...billing, label: billingLabel };
  const usage = usageChip(displayBilling, state.plan);
  const limits = billing.kind === "plan" ? planChip(state.plan) : undefined;
  const cost = costChip(state.cost);
  const paid = isApiBilling(billing);
  const showSessionCost = paid || !!state.cost;
  // An owner's account name (G8) goes with the limits, in the chip and its hover.
  const ownerLabel = shownSource ? account.labels?.[shownSource] : undefined;
  const chip = paid ? { className: "t-chip t-paid-badge", title: billingLabel }
    : { className: "t-chip t-chip-info t-usage-chip", title: limits && ownerLabel ? [ownerLabel, usage.detail].filter(Boolean).join("\n") : usage.detail };
  const body = paid ? <><span>{billingLabel}</span><span className="t-api-cost" title={cost.detail}>{cost.text}</span></>
    : limits ? (ownerLabel ? <><span className="t-chip-account">{compact ? (account.entries?.[shownSource!]?.short || shortAccount(ownerLabel)) : ownerLabel}</span><span className="t-chip-limits"> · {limits.text}</span></> : limits.text) : usage.text;

  const planSource = billing.source ?? "subscription";
  const planName = account.labels?.[planSource] || choices?.options.find((o) => o.source === planSource)?.billing.label || (billing.kind === "plan" ? billing.label : "Plan limits");
  const plan = planLines(state.plan);
  const showRetryThrottled = onRetryThrottled && !session.parentSessionId && !session.sideOf && state.retryThrottled !== undefined;
  // The fallback chain lives here too (a main session; a side chat follows its session).
  const fallback = !session.parentSessionId && !session.sideOf && !!capabilities?.sourceSwitch;
  const hasMenu = !!choices || plan.length > 0 || showSessionCost || showRetryThrottled || fallback;
  if (!hasMenu) return <span {...chip}>{body}</span>;

  // The plan this session is on, when it's a subscription the owner can name (per runner).
  const renameEntry = !paid && (planSource === "subscription" || isAccountSource(planSource)) ? account.entries?.[planSource] : undefined;
  const menu = choices ? sourceMenu(session.harness, state, choices, account.labels) : undefined;
  // The owner (who sees account names) can sign in another Claude plan from here.
  const addPlan = session.harness === "claude" && !!account.labels;
  const pick = (value: string) => {
    if (menu && value !== menu.value && value !== CURRENT_SOURCE) onSwitch(value as BillingSource);
    setMenuOpen(false);
  };
  const go = (f: () => void) => () => (setMenuOpen(false), f());
  const content = (
    <div className="t-where-pop t-plan-pop">
      {plan.length > 0 && (
        <div className="t-plan-pad">
          <div className="t-where-head">{planName}</div>
          {plan.map((line) => <div key={line} className="t-where-note">{line}</div>)}
        </div>
      )}
      {showSessionCost && (
        <div className="t-plan-pad">
          <div className="t-where-head">API key spend this session</div>
          <div className="t-where-note" title={cost.detail}>{cost.text}</div>
        </div>
      )}
      {menu && menu.items.length > 0 && (
        <>
          <div className="t-where-sep" />
          <div className="t-where-head">Plan or key</div>
          <div role="radiogroup" aria-label="Source">
            {menu.items.map((i) => (
              <button type="button" role="radio" aria-checked={i.value === menu.value} key={i.value} className="t-where-item" disabled={!!i.reason} onClick={() => pick(i.value)}>
                <span className="t-where-text">
                  <span className="t-where-name">{i.label}</span>
                  {i.reason && <span className="t-where-sub">{i.reason}</span>}
                </span>
                {i.value === menu.value && <Icon icon={CheckIcon} size="sm" />}
              </button>
            ))}
          </div>
        </>
      )}
      {showRetryThrottled && (
        <label className="t-where-item t-plan-toggle">
          <input type="checkbox" checked={!!state.retryThrottled} onChange={(e) => onRetryThrottled!(e.target.checked)} />
          <span className="t-where-text">
            <span className="t-where-name">Keep retrying when throttled</span>
            <span className="t-where-sub">Wait up to six hours for this API key to recover</span>
          </span>
        </label>
      )}
      {fallback && (
        <>
          <div className="t-where-sep" />
          <div className="t-where-head">If this plan runs out</div>
          <FallbackSection runnerId={runnerId} sessionId={session.id} active={state.fallbackChain?.active} />
        </>
      )}
      {(addPlan || menu?.addKey || renameEntry?.accountId) && <div className="t-where-sep" />}
      {addPlan && (
        <button type="button" className="t-where-item" onClick={go(() => navigate({ page: "accounts" }))}>
          <span className="t-where-name">Add Claude plan…</span>
        </button>
      )}
      {menu?.addKey && (
        <button type="button" className="t-where-item" onClick={go(() => navigate({ page: "credentials" }))}>
          <span className="t-where-name">Add API key…</span>
        </button>
      )}
      {renameEntry?.accountId && (
        <button type="button" className="t-where-item" onClick={go(() => setRenaming(true))}>
          <span className="t-where-name">Rename this plan…</span>
        </button>
      )}
    </div>
  );
  return (
    <>
      <Popover
        content={content}
        isOpen={menuOpen}
        onOpenChange={(o) => {
          setMenuOpen(o);
          if (!o) return;
          refresh();
          account.refresh();
          void rpc(runnerId, "refreshPlan", { harness: session.harness }).catch(() => {});
        }}
        width={340}
        padding={0}
        label="Plan"
        placement="above"
        alignment="start"
      >
        <button type="button" {...chip} className={`${chip.className} t-source-chip`} aria-label={`Source: ${paid ? `${billingLabel}, ${cost.text}` : limits ? `${billingLabel}, ${limits.text}` : usage.text}`}>
          {state.fallbackChain?.enabled && <ArrowsRightLeftIcon className="t-chip-fallback" aria-label="Fallback on" />}
          {body}
          <ChevronDownIcon aria-hidden />
        </button>
      </Popover>
      {renaming && renameEntry?.accountId && (
        <RenamePlanDialog
          current={renameEntry.displayName ?? ""}
          placeholder={renameEntry.name}
          onClose={() => setRenaming(false)}
          onSave={async (displayName) => {
            await rpc(runnerId, "renameHarnessAccount", { harness: session.harness, accountId: renameEntry.accountId!, displayName, ...(isAccountSource(planSource) ? { source: planSource } : {}) });
            invalidateAccountLabelCache(runnerId, session.harness);
            account.refresh();
          }}
        />
      )}
    </>
  );
}

/** Names a Claude plan on this runner: blank goes back to its email. */
function RenamePlanDialog({ current, placeholder, onClose, onSave }: { current: string; placeholder: string; onClose: () => void; onSave: (name: string) => Promise<void> }) {
  const [name, setName] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await onSave(name.trim());
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} width={400} purpose="form">
      <DialogHeader title="Rename plan" subtitle="Shown in the message box and Settings on this computer" onOpenChange={(o) => !o && onClose()} />
      <form className="t-form" style={{ padding: 16 }} onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <input className="t-search" aria-label="Plan name" placeholder={placeholder} value={name} maxLength={80} autoFocus onChange={(e) => setName(e.target.value)} />
        {error && <div className="t-form-error" role="alert">{error}</div>}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <Button label={busy ? "Saving…" : "Save"} variant="primary" type="submit" isDisabled={busy} />
        </div>
      </form>
    </Dialog>
  );
}
