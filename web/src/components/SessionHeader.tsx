import { BEDROCK_LABEL } from "../../../shared/credentials";
import { splitRemote, type StartedFrom } from "../../../shared/peerLink";
import { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { FolderIcon, ServerIcon, StopIcon } from "@heroicons/react/24/outline";
import { isApiBilling, contextDetail, contextPercent, effortLabel, findModel, modelLabel, permissionModeLabel } from "../../../shared/labels";
import { HARNESS_LABELS, type HarnessCapabilities, type LiveState, type ModelList, type SessionSummary } from "../../../shared/transcript";
import { useAccountLabel } from "../accountLabel";
import { rpc } from "../connection";
import { openSession } from "../route";
import type { Row } from "../sessionList";
import { loadModels, useStore } from "../store";
import { forkedFromTitle } from "../fork";
import { isNoFolder, rememberSetting } from "../newSession";
import { ShowSidebarButton } from "./SidebarToggle";
import { BillingChip, useSources } from "./BillingChip";
import { ChoiceMenu } from "./ChoiceMenu";
import { accessOf } from "../runners";
import { shownStatus } from "../sessionList";
import { StatusDot } from "./SessionRow";
import { StartedChips } from "./SubagentChips";
import { billingForDisplay, visibleNextBilling } from "../sourceMenu";

/** The runner's name, for the header's runner chip; none with only one runner to tell apart. */
const useRunnerLabel = (runnerId: string) =>
  useStore((s) => {
    if (s.runners.length < 2) return undefined;
    const r = s.runners.find((x) => x.id === runnerId);
    return r ? r.name || r.id : runnerId;
  });

/**
 * The session's title row (Railyard's header): the title (click to rename), its state, then the
 * runner and folder, and `actions` (the session menu, PR, Changes, Terminal, Files, Archive). Under
 * it, only when there's something to say: where it came from, its subagents and side chats,
 * and a turn that still runs with older settings. The model, effort, mode, source and context sit in
 * the composer's bar (SessionControls).
 */
export function SessionHeader({
  runnerId,
  session,
  state,
  models,
  children,
  startedBy,
  extra,
  sideChats,
  capabilities,
  viewOnly,
}: {
  runnerId: string;
  session: SessionSummary;
  state: LiveState;
  models?: ModelList;
  /** subagents, and the sessions its agent started (`spawned`) */
  children: Row[];
  /** the session whose agent started this one (tether_start, SPEC §6a) */
  startedBy?: { id: string; title: string };
  extra?: React.ReactNode;
  /** its side chats' chip (SPEC §16a), beside its subagents' */
  sideChats?: React.ReactNode;
  capabilities?: HarnessCapabilities;
  /** shared with you to view only (shared/access.ts): no composer, nothing to change */
  viewOnly?: boolean;
}) {
  const [error, setError] = useState<string>();
  const isChild = !!session.parentSessionId;
  const started = children.filter((c) => c.spawned);
  const runnerLabel = useRunnerLabel(runnerId);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleBusy, setTitleBusy] = useState(false);
  const titleInput = useRef<HTMLInputElement>(null);
  const editing = useRef(false);
  useEffect(() => { if (editingTitle) { titleInput.current?.focus(); titleInput.current?.select(); } }, [editingTitle]);
  const finishTitle = (save: boolean) => {
    if (!editing.current) return;
    editing.current = false;
    const title = titleInput.current?.value.trim();
    setEditingTitle(false);
    if (save && title && title !== session.title) {
      setTitleBusy(true);
      void call(rpc(runnerId, "renameSession", { sessionId: session.id, title })).finally(() => setTitleBusy(false));
    }
  };
  const call = async (p: Promise<unknown>) => {
    setError(undefined);
    try {
      await p;
    } catch (e) {
      setError((e as Error).message);
    }
  };
  // Changed during a turn on a harness where that counts from the next turn: the turn's own values.
  const turn = state.turnSettings;
  const modes = models?.permissionModes ?? [];
  // Tighter: earlier in the harness's list of modes (strictest first), so this turn runs looser than shown.
  const rank = (m?: string) => modes.findIndex((x) => x.id === m);
  // The harness says (by approval policy and sandbox, for any combination); else by the list's order.
  const tighter = turn?.looser ?? (turn?.permissionMode !== undefined && rank(state.permissionMode) >= 0 && rank(turn.permissionMode) > rank(state.permissionMode));
  const userHome = useStore((s) => s.runners.find((r) => r.id === runnerId)?.userHome);
  // Started with No folder: the runner's home folder, by that name.
  const folder = isNoFolder(session.projectPath, userHome) ? "No folder" : session.projectPath.replace(/\/+$/, "").split("/").pop() || session.projectPath;
  const origin = session.sideOf ? <SideOf runnerId={runnerId} parentId={session.sideOf} /> : session.forkedFrom ? <ForkedFrom runnerId={runnerId} from={session.forkedFrom} /> : undefined;
  // No composer here (a subagent, a harness Tether only reads): what it runs on, read-only, on this line.
  // A viewer (shared to view only) has no composer either, and can't switch the source.
  const readOnly = isChild || !!capabilities?.transcriptOnly || !!viewOnly;
  const chips = (
    <>
      {readOnly && <BillingChip compact runnerId={runnerId} session={session} state={state} capabilities={viewOnly && capabilities ? { ...capabilities, sourceSwitch: false } : capabilities} onSwitch={(source) => void (viewOnly || call(rpc(runnerId, "setSessionSource", { sessionId: session.id, source })))} />}
      {(capabilities?.transcriptOnly || viewOnly) && !isChild && (
        <span className="t-chip t-chip-info t-settings-chip" title="Set where this session runs">
          {[modelLabel(state.model, models?.models, state.modelResolved), state.effort && effortLabel(state.effort), state.permissionMode && permissionModeLabel(state.permissionMode)].filter(Boolean).join(" · ")}
        </span>
      )}
      {isChild && (
        <button type="button" className="t-chip" onClick={() => openSession(runnerId, session.parentSessionId!)}>
          ← Main session
        </button>
      )}
      {startedBy && !session.sideOf && (
        <button type="button" className="t-chip t-chip-link" title="Open the session whose agent started this one" onClick={() => openSession(runnerId, startedBy.id)}>
          ← Started by {startedBy.title ? `“${startedBy.title}”` : "another session"}
        </button>
      )}
      {session.startedFrom && !session.sideOf && <StartedFromChip from={session.startedFrom} />}
      <StartedChips runnerId={runnerId} started={started} />
      {sideChats}
    </>
  );

  return (
    <div className="t-header">
      <div className="t-header-top">
        <ShowSidebarButton />
        <div className="t-header-heading">
          {editingTitle ? <input ref={titleInput} className="t-title-input" aria-label="Session title" defaultValue={session.title} maxLength={200} onBlur={() => finishTitle(true)} onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === "Escape") { e.preventDefault(); finishTitle(e.key === "Enter"); }
          }} /> : <button type="button" className="t-header-title t-title-button" title={session.title} aria-label={`Rename session: ${session.title || "Untitled"}`} disabled={titleBusy} onClick={() => { editing.current = true; setEditingTitle(true); }}>{session.title || "Untitled"}</button>}
          <StatusDot status={shownStatus(state)} requests={state.requests.length} />
          {isChild && state.status === "running" && (
            <Button label="Stop" size="sm" variant="secondary" icon={<Icon icon={StopIcon} size="sm" />} onClick={() => void call(rpc(runnerId, "interrupt", { sessionId: session.id }))} />
          )}
        </div>
        <div className="t-header-context">
          {runnerLabel && (
            <span className="t-header-where t-header-runner" title={`Runner ${runnerLabel}`}>
              <Icon icon={ServerIcon} size="sm" />
              <span>{runnerLabel}</span>
            </span>
          )}
          <span className="t-header-where t-header-folder t-header-sub" title={session.projectPath}>
            <Icon icon={FolderIcon} size="sm" />
            <span>{isChild ? `${session.agentType ? `${session.agentType} · ` : "Subagent · "}${folder}` : folder}</span>
          </span>
        </div>
        {/* The menu, Changes, Terminal: pinned outside the chips (which scroll sideways on a phone), always on screen. */}
        {extra && <div className="t-header-pin">{extra}</div>}
      </div>
      {(origin || readOnly || startedBy || session.startedFrom || children.length > 0 || sideChats) && (
        <div className="t-header-meta">
          {origin}
          <div className="t-chips t-header-chips">{chips}</div>
        </div>
      )}
      {turn && !isChild && (
        <div className="t-inline-status t-turn-settings" role="status">
          <span>
            {turn.who === "background"
              ? `${turn.count === 1 ? "A background command still runs" : `${turn.count} background commands still run`} with${turn.mixed ? " up to" : ""}`
              : turn.who === "subagent"
                ? "A subagent still runs with"
                : "This turn still runs with"}{" "}
            {[
              turn.model !== undefined && `Model ${modelLabel(turn.model, models?.models)}`,
              turn.effort !== undefined && `Effort ${effortLabel(turn.effort)}`,
              turn.permissionMode !== undefined && `Mode ${permissionModeLabel(turn.permissionMode)}`,
            ]
              .filter(Boolean)
              .join(", ")}
            .
          </span>
          {tighter && (
            // A subagent's: stop just it (a newer turn, pinned as shown, goes on). Commands: just them.
            <Button
              label={turn.who === "background" ? (turn.count === 1 ? "Stop the command" : "Stop the commands") : turn.who === "subagent" && turn.subagentSessionId ? "Stop the subagent" : "Stop this turn"}
              size="sm"
              variant="secondary"
              onClick={() => void call(turn.who === "background" ? rpc(runnerId, "stopBackground", { sessionId: session.id }) : rpc(runnerId, "interrupt", { sessionId: turn.who === "subagent" && turn.subagentSessionId ? turn.subagentSessionId : session.id }))}
            />
          )}
        </div>
      )}
      {error && <div className="t-inline-status error">{error}</div>}
    </div>
  );
}

/**
 * The session's settings as chips in the composer's bar (Railyard's Model and Effort pickers): the
 * source it draws from (loud on an API key), Model, Effort, the permission mode and the fallback
 * chain, then how full the context is (ContextRing), which stays put while the settings scroll
 * sideways on a narrow bar. A subagent has none (it runs as its main session says).
 */
export function SessionControls({
  runnerId,
  session,
  state,
  models,
  capabilities,
  compact,
}: {
  runnerId: string;
  session: SessionSummary;
  state: LiveState;
  models?: ModelList;
  capabilities?: HarnessCapabilities;
  /** the context ring compacts (SessionView: only where a typed `/compact` would go) */
  compact?: CompactRing;
}) {
  const chain = state.fallbackChain;
  const [error, setError] = useState<string>();
  const isChild = !!session.parentSessionId;
  const canSetRetryThrottled = useStore((s) => accessOf(s.runners.find((r) => r.id === runnerId)) !== "view");
  const paid = isApiBilling(billingForDisplay(state));
  const nextBilling = visibleNextBilling(state);
  const account = useAccountLabel(runnerId, session.harness, !isChild && !session.sideOf);
  const billingLabelOf = (b: typeof state.nextBilling) => {
    if (!b) return "";
    const src = b.source ?? (b.kind === "plan" ? "subscription" : undefined);
    return (src && account.labels?.[src]) || b.label;
  };
  const nextBillingLabel = nextBilling ? billingLabelOf(nextBilling) : undefined;
  const pendingBillingLabel = state.nextBilling ? billingLabelOf(state.nextBilling) : "";
  const call = async (p: Promise<unknown>) => {
    setError(undefined);
    try {
      await p;
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const ensureModels = () => void (models ? undefined : loadModels(runnerId, session.harness, session.id));
  // "Default" reads as what it runs: stored, the session doesn't say, the list does.
  useEffect(() => {
    if (state.model === "default" && !state.modelResolved) ensureModels();
  }, [state.model, state.modelResolved, !!models]);
  // The source the next start uses, as the runner decides it: a harness that carries a source change
  // to a new thread (Codex) starts this thread on its confirmed source; one that switches in place
  // starts on the new one. While a carried change waits, the Model menu picks for the new source:
  // its models (deployments onto Azure), held for the new thread, never sent to the source being left.
  const sourcePending = !!capabilities?.sourceCarry && !!state.nextBilling;
  const menuBilling = state.nextBilling ?? state.billing;
  const menuSource = menuBilling?.label === "Azure" ? "azure" : menuBilling?.label === BEDROCK_LABEL ? "bedrock" : undefined;
  const pendingPick = sourcePending ? (menuSource ? state.nextDeployment : state.nextModel) : undefined;
  const { choices: sources, refresh: refreshSources } = useSources(runnerId, session.harness, !!menuSource);
  const providerModels = sources?.options.find((o) => o.source === menuSource)?.deployments?.map((d) => ({ id: d.name, label: d.model ? `${d.name} · ${d.model}` : d.name, description: undefined }));
  const current = findModel(models?.models ?? [], state.model);
  // A handoff TUI drives (SPEC §8): it takes no settings from Tether.
  const locked = state.mode === "terminal" && capabilities?.terminal === "handoff" ? `${HARNESS_LABELS[session.harness]} is open in the terminal. Change it there.` : undefined;
  // Changed during a turn on a harness where that counts from the next turn: the turn's own values.
  const turn = state.turnSettings;
  const nextTurn = (now: string, was: string | undefined, shown?: string) => (was !== undefined && was !== shown && (turn?.who === undefined || turn.who === "turn") ? `${now} from the next turn` : now);
  const efforts = current?.efforts ? (models?.efforts ?? []).filter((e) => current.efforts!.includes(e.id)) : (models?.efforts ?? []);
  if (isChild) return null;

  return (
    <>
      <div className={`t-chips t-controls${paid ? " t-paid-chips" : ""}`} data-testid="session-settings">
        <BillingChip
          compact
          runnerId={runnerId}
          session={session}
          state={state}
          capabilities={capabilities}
          onSwitch={(source) => void call(rpc(runnerId, "setSessionSource", { sessionId: session.id, source }))}
          onRetryThrottled={canSetRetryThrottled ? (on) => void call(rpc(runnerId, "setRetryThrottled", { sessionId: session.id, on })) : undefined}
        />
        {nextBilling && <span className={`t-chip t-chip-info t-next-source${isApiBilling(nextBilling) ? " t-next-api" : ""}`} title={`${nextBillingLabel} from the next start`}>Next: {nextBillingLabel}</span>}
        <div className="t-chip-options">
          <ChoiceMenu
            name="Model"
            customLabel={session.harness === "codex" && menuSource !== "bedrock" ? "Other model or deployment…" : undefined}
            value={sourcePending ? pendingPick ?? "" : current?.id ?? state.model}
            // While the TUI drives, its /model is what runs: Tether shows the last it knew.
            label={locked ? `Set in the terminal (last seen: ${modelLabel(state.model, models?.models, state.modelResolved)})` : sourcePending ? (pendingPick ? `${menuSource ? pendingPick : modelLabel(pendingPick, models?.models)} on ${pendingBillingLabel}` : `Model on ${pendingBillingLabel}`) : nextTurn(modelLabel(state.model, models?.models, state.modelResolved), turn?.model, state.model)}
            disabled={locked}
            choices={(menuSource ? providerModels ?? [] : models?.models ?? []).map((m) => ({ id: m.id, label: m.label, description: m.description }))}
            onOpen={() => { if (menuSource) refreshSources(); else ensureModels(); }}
            // A refusal shows in the chat, from the runner.
            onPick={(model) => {
              // A deployment or a pick for a source being switched to isn't a model a new session can start on.
              if (!menuSource && !sourcePending) rememberSetting(session.harness, { model });
              void rpc(runnerId, "setModel", { sessionId: session.id, model }).catch(() => {});
            }}
          />
          {state.nextDeployment && !sourcePending && <span className="t-chip t-chip-info t-next-deployment" title={`${state.nextDeployment} from the next message`}>Next: {state.nextDeployment}</span>}
          {(efforts.length > 0 || state.effort) && (
            <ChoiceMenu name="Effort" value={state.effort} label={locked ? `Set in the terminal (last seen: ${effortLabel(state.effort)})` : nextTurn(effortLabel(state.effort), turn?.effort, state.effort)} disabled={locked} choices={efforts} onOpen={ensureModels} onPick={(effort) => { rememberSetting(session.harness, { effort }); void call(rpc(runnerId, "setEffort", { sessionId: session.id, effort })); }} />
          )}
          {session.sideOf ? (
            <span className="t-chip t-chip-info" title="A side chat reads; it can't change anything (SPEC §16a)">Read only</span>
          ) : <ChoiceMenu
            name="Mode"
            value={state.permissionMode}
            // While Claude's TUI drives, its mode comes from its status line and hooks: the last they showed.
            label={locked ? `Set in the terminal (last seen: ${permissionModeLabel(state.permissionMode)})` : nextTurn(permissionModeLabel(state.permissionMode), turn?.permissionMode, state.permissionMode)}
            disabled={locked}
            choices={models?.permissionModes ?? []}
            onOpen={ensureModels}
            onPick={(mode) => {
              rememberSetting(session.harness, { mode });
              void call(rpc(runnerId, "setPermissionMode", { sessionId: session.id, mode }));
            }}
          />}
        </div>
        {error && <span className="t-controls-error" role="alert" title={error}>{error}</span>}
      </div>
      {/* Out of the settings' scroller: a narrow bar scrolls them, never this off the end. */}
      {hasContext(state.context) && <div className="t-chips t-context-slot"><ContextRing context={state.context} compact={compact} /></div>}
    </>
  );
}

/** The ring's press: compact the conversation (`/compact`, as typed; web/src/compact.ts). */
export interface CompactRing {
  go: () => void;
  /** it waits, as a typed `/compact` does: for what ("this turn", "Back to Tether") */
  after?: string;
  /** why it can't just now (offline, one already on its way): shown, and the press does nothing */
  wait?: string;
}

/**
 * A context the runner reported (SPEC §5 Live state: absent is unknown). A zero count is no usage yet,
 * which every adapter already reports as unknown (codex reportedContext, claude contextOf, ACP's
 * usage hook): shown as "0%" it would be made up. A real count under 0.5% still shows ("0%").
 */
const hasContext = (c?: { used: number; total: number }): c is { used: number; total: number } => !!c && c.total > 0 && c.used > 0;

/**
 * How full the context is, beside the session's settings, whenever it's known: quiet, then amber from
 * CONTEXT_WARN and red from CONTEXT_FULL. With `compact`, pressing it compacts the conversation.
 */
export function ContextRing({ context, compact }: { context?: { used: number; total: number }; compact?: CompactRing }) {
  if (!hasContext(context)) return null;
  const f = Math.min(1, context.used / context.total);
  const r = 6;
  const c = 2 * Math.PI * r;
  const ring = (
    <>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r={r} className="t-ring-track" />
        <circle cx="8" cy="8" r={r} className="t-ring-fill" strokeDasharray={`${f * c} ${c}`} transform="rotate(-90 8 8)" />
      </svg>
      <span>{contextPercent(context)}</span>
    </>
  );
  const cls = `t-chip t-context-ring${f >= CONTEXT_FULL ? " full" : f >= CONTEXT_WARN ? " warn" : ""}`;
  if (!compact) return <span role="img" className={`${cls} t-chip-info`} title={`${contextDetail(context)} (${contextPercent(context)})`} aria-label={`Context ${contextPercent(context)} full`}>{ring}</span>;
  const wait = compact.wait;
  return (
    <button
      type="button"
      className={`${cls}${wait ? " t-chip-off" : ""}`}
      title={`${contextDetail(context)} · ${wait ?? (compact.after ? `Click to compact after ${compact.after}` : "Click to compact")}`}
      aria-label={`Context ${contextPercent(context)} full: compact`}
      aria-disabled={wait ? true : undefined}
      onClick={() => { if (!wait) compact.go(); }}
    >
      {ring}
    </button>
  );
}
/** The share of the context from which the ring turns amber, and red. */
export const CONTEXT_WARN = 0.7;
export const CONTEXT_FULL = 0.9;

/** A fork's link back to the session it was made from (SPEC §16), by that session's title now. */
export function ForkedFrom({ runnerId, from }: { runnerId: string; from: NonNullable<SessionSummary["forkedFrom"]> }) {
  const title = useStore((s) => forkedFromTitle(s.summaries, runnerId, from));
  return (
    <div className="t-header-fork">
      <button type="button" className="t-link" title="Open the session this was forked from" onClick={() => openSession(runnerId, from.sessionId)}>
        Forked from {title ? `“${title}”` : "another session"}
      </button>
    </div>
  );
}

/** A side chat opened on its own (SPEC §16a): the session it's beside. */
function SideOf({ runnerId, parentId }: { runnerId: string; parentId: string }) {
  const title = useStore((s) => s.summaries[runnerId]?.sessions[parentId]?.title);
  return (
    <div className="t-header-fork">
      <button type="button" className="t-link" title="Open the session this side chat is beside" onClick={() => openSession(runnerId, parentId)}>
        Read-only side chat of {title ? `“${title}”` : "another session"}
      </button>
    </div>
  );
}

/**
 * A session an agent on another of the person's computers started (SPEC §9a): which computer, and a
 * link to the session that asked when that computer is connected here.
 */
export function StartedFromChip({ from, reachable: told }: { from: StartedFrom; reachable?: boolean }) {
  const connected = useStore((s) => s.runners.some((r) => r.id === from.runnerId && r.online));
  const reachable = told ?? connected;
  const { sessionId } = splitRemote(from.sessionId);
  const label = `← Started by an agent on ${from.computer}`;
  const title = `“${from.title || "Untitled"}” on ${from.computer} started this session${from.approved ? "; you approved it" : ""}.`;
  return reachable ? (
    <button type="button" className="t-chip t-chip-link" title={`${title} Open it.`} onClick={() => openSession(from.runnerId, sessionId)}>
      {label}
    </button>
  ) : (
    <span className="t-chip t-chip-info" title={title}>
      {label}
    </span>
  );
}
