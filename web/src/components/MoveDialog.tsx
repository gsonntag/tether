import { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { effortLabel, findModel, isApiBilling, modelLabel, permissionModeLabel, prettyModel } from "../../../shared/labels";
import { resolveSourceModel, type BillingSource } from "../../../shared/credentials";
import type { MoveOptions } from "../../../shared/move";
import { CLAUDE_UNSET, type HarnessCapabilities, type HarnessId, type LiveState, type SessionSummary } from "../../../shared/transcript";
import { useAccountLabel } from "../accountLabel";
import { rpc } from "../connection";
import { forkSession, useForking } from "../fork";
import { openSession } from "../route";
import { asksWorktree, canPin, offersCanText } from "../runners";
import { pinMenuLabel } from "../sessionList";
import { failedSend, loadModels, modelListKey, setArchived, setPinned, useStore } from "../store";
import { focusComposerOf } from "./SessionView";
import { EllipsisHorizontalIcon } from "@heroicons/react/24/outline";
import { sourceModels, DeploymentPicker, SourcePicker } from "./SourcePicker";

/** Archive (or Unarchive) a session from its page: in a worktree Tether made, asks about it first. `via`: for the runner's archive log. */
export function useArchive(runnerId: string, session: SessionSummary, via: string) {
  const [busy, setBusy] = useState(false);
  const archive = async () => {
    if (busy) return;
    // In a worktree Tether made: ask what becomes of it first (ArchiveWorktreeDialog).
    if (asksWorktree(useStore.getState().runners, runnerId, session)) return useStore.setState({ archiveAsk: { runnerId, session } });
    setBusy(true);
    try {
      await setArchived(runnerId, session.id, !session.archived, undefined, via);
    } catch (e) {
      // Shown once, in the chat, like the session's other errors.
      failedSend(runnerId, session.id, `Archive failed: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };
  return { archive, busy };
}

/** The session's menu, in the header: Side chat, Fork (SPEC §16), Change session harness and its dialog (SPEC §15), Pin, Session can text me, Archive. */
export function SessionMenu({ runnerId, session, state, canMove, canFork, onSideChat }: { runnerId: string; session: SessionSummary; state: LiveState; canMove: boolean; canFork?: boolean; onSideChat?: () => void }) {
  const [open, setOpen] = useState(false);
  const { archive, busy: archiveBusy } = useArchive(runnerId, session, "the session menu");
  const forking = useForking(session.id);
  const [pinBusy, setPinBusy] = useState(false);
  const pinLabel = pinMenuLabel(session, useStore((s) => canPin(s.runners, runnerId)));
  // "Session can text me" (SPEC §11 Texting): only where the runner takes it, for its owner, on a main session.
  const textMe = useStore((s) => offersCanText(s.runners.find((r) => r.id === runnerId), session));
  const setCanText = (canText: boolean) => void rpc(runnerId, "setCanText", { sessionId: session.id, canText }).catch((e) => failedSend(runnerId, session.id, `Texting change failed: ${(e as Error).message}`));
  const pin = async () => {
    if (pinBusy) return;
    setPinBusy(true);
    try {
      await setPinned(runnerId, session.id, !session.pinned, !!session.archived);
    } catch (e) {
      failedSend(runnerId, session.id, `${session.pinned ? "Unpin" : "Pin"} failed: ${(e as Error).message}`);
    } finally {
      setPinBusy(false);
    }
  };
  return (
    <>
      <DropdownMenu
        renderTrigger={(p) => (
          <button type="button" className="t-chip t-chip-more" {...p} aria-label="Session menu" title="More">
            <EllipsisHorizontalIcon aria-hidden />
          </button>
        )}
      >
        {onSideChat && <DropdownMenuItem label="Side chat" onClick={onSideChat} />}
        {canFork && <DropdownMenuItem label={forking ? "Forking…" : "Fork"} isDisabled={forking} onClick={() => void forkSession(runnerId, session.id)} />}
        {canMove && <DropdownMenuItem label="Change session harness" onClick={() => setOpen(true)} />}
        {pinLabel && <DropdownMenuItem label={pinLabel} isDisabled={pinBusy} onClick={() => void pin()} />}
        {textMe && <DropdownMenuCheckboxItem label="Session can text me" description="Its questions and answers come to your phone, and your plain texts can go to it." value={!!state.canText} onChange={setCanText} />}
        <DropdownMenuItem label={session.archived ? "Unarchive" : "Archive"} isDisabled={archiveBusy} onClick={() => void archive()} />
      </DropdownMenu>
      {open && <MoveDialog runnerId={runnerId} session={session} state={state} onClose={() => setOpen(false)} />}
    </>
  );
}

function MoveDialog({ runnerId, session, state, onClose }: { runnerId: string; session: SessionSummary; state: LiveState; onClose: () => void }) {
  const [options, setOptions] = useState<MoveOptions>();
  const [picked, setPicked] = useState<HarnessId>();
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    rpc(runnerId, "moveOptions", { sessionId: session.id }).then(setOptions, (e) => setError((e as Error).message));
  }, [runnerId, session.id]);

  const targets = options?.targets ?? [];
  const target = targets.find((t) => t.harness === picked) ?? targets[0];
  const harness = target?.harness;
  const account = useAccountLabel(runnerId, harness ?? "claude", !!harness);
  const models = useStore((s) => (harness ? s.modelLists[modelListKey(runnerId, harness)] : undefined));
  const [sources, setSources] = useState<Partial<Record<HarnessId, BillingSource>>>({});
  const source = harness ? (sources[harness] ?? target?.sources?.default) : undefined;
  const option = target?.sources?.options.find((o) => o.source === source);
  // Azure and Bedrock use the model list for the selected source.
  const deployments = sourceModels(option) ?? (target?.deployment ? [{ name: target.deployment }] : undefined);
  const deployment = deployments && ((source === "bedrock" ? resolveSourceModel(deployments, model) : deployments.find((d) => d.name === model)?.name) ?? deployments[0]?.name);
  useEffect(() => {
    // The same harness carries on with what the session runs.
    setModel(target?.sameHarness ? (state.model ?? "") : "");
    setEffort(target?.sameHarness ? (state.effort ?? "") : "");
    if (harness) void loadModels(runnerId, harness);
  }, [runnerId, harness]);

  // Unset: what a new session there runs. Claude's are spelled out (CLAUDE_UNSET), the rest "Default".
  const isClaude = harness === "claude";
  const listed = models?.models.length ? models.models : isClaude ? [{ id: CLAUDE_UNSET.model, label: prettyModel(CLAUDE_UNSET.model) }] : [{ id: "default", label: "Default" }];
  const unpicked = isClaude ? (findModel(listed, CLAUDE_UNSET.model)?.id ?? CLAUDE_UNSET.model) : "default";
  const shownModel = findModel(listed, model)?.id ?? unpicked;
  const efforts = findModel(listed, shownModel)?.efforts ?? [];
  const unsetEffort = isClaude && efforts.includes(CLAUDE_UNSET.effort) ? CLAUDE_UNSET.effort : "";
  const validEffort = efforts.includes(effort) ? effort : "";

  const move = async () => {
    if (!harness || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const { sessionId } = await rpc(runnerId, "moveSession", { sessionId: session.id, harness, ...(source ? { source } : {}), ...(deployments ? { model: deployment } : model && model !== "default" && findModel(listed, model) ? { model } : {}), ...(validEffort ? { effort: validEffort } : {}) });
      onClose();
      focusComposerOf(runnerId, sessionId);
      openSession(runnerId, sessionId);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const blocked = options?.blocked;
  return (
    <Dialog isOpen onOpenChange={(o) => !o && !busy && onClose()} width={420} purpose="form">
      <DialogHeader title="Change session harness" onOpenChange={(o) => !o && !busy && onClose()} />
      <div className="t-form" style={{ padding: 16 }}>
        {targets.length > 1 && (
          <div className="t-seg" role="radiogroup" aria-label="Agent">
            {targets.map((t) => (
              <button type="button" role="radio" aria-checked={t.harness === harness} key={t.harness} className={`t-seg-opt${t.harness === harness ? " on" : ""}`} onClick={() => setPicked(t.harness)}>
                {t.label}
              </button>
            ))}
          </div>
        )}
        {targets.length === 1 && <div className="t-move-to">{target!.label}</div>}
        {options && !targets.length && <div className="t-form-error">No other agent or source on this runner.</div>}
        {target && (
          <>
            <SourcePicker choices={target.sources} value={source} accountLabels={account.labels} onChange={(s) => setSources((x) => ({ ...x, [target.harness]: s }))} />
            {deployments ? (
              <DeploymentPicker deployments={deployments} value={deployment} onChange={setModel} />
            ) : (<label>
              <span className="t-field-label">Model</span>
              <select className="t-select" value={shownModel} onChange={(e) => setModel(e.target.value)}>
                {listed.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id === "default" ? modelLabel("default", models?.models) : m.label}
                  </option>
                ))}
              </select>
            </label>)}
            {efforts.length > 0 && !deployments && (
              <label>
                <span className="t-field-label">Effort</span>
                <select className="t-select" value={validEffort || unsetEffort} onChange={(e) => setEffort(e.target.value)}>
                  {!isClaude && <option value="">Default</option>}
                  {efforts.map((e) => (
                    <option key={e} value={e}>
                      {effortLabel(e)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <dl className="t-move-facts">
              <dt>Mode</dt>
              <dd>{permissionModeLabel(target.permissionMode)}</dd>
              {!target.sources && target.billing && (
                <>
                  <dt>Billing</dt>
                  <dd>{(() => {
                    const src = target.billing.source ?? (target.billing.kind === "plan" ? "subscription" : undefined);
                    const lbl = (src && account.labels?.[src]) || target.billing.label;
                    return isApiBilling(target.billing) ? <span className="t-move-api">{lbl}</span> : lbl;
                  })()}</dd>
                </>
              )}
            </dl>
          </>
        )}
        {options?.background && <div className="t-inline-status">Background work stays here.</div>}
        {blocked && <div className="t-form-error">{blocked}</div>}
        {error && <div className="t-form-error">{error}</div>}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <Button label="Cancel" variant="secondary" isDisabled={busy} onClick={onClose} />
          <Button label={busy ? "Changing…" : "Change"} variant="primary" isDisabled={!target || !!blocked || busy} onClick={() => void move()} />
        </div>
      </div>
    </Dialog>
  );
}
