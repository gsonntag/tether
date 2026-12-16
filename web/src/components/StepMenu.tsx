// A tool card's ⋯ (SPEC §10 Checkpoints): for a call that may have changed files, on a runner with
// checkpoint steps. Opening it asks the runner which step the call has (`toolCheckpoint`, only then:
// no fetch per card); the menu offers Show changes (Diff → Turn, on that step) and the restore to it,
// worded by its point ("to before this step", Codex's "to after the previous step"), or why there's
// none. A restore shows its result on the card, with Undo (a restore of the restore, as in Diff).

import { useState } from "react";
import { DropdownMenu, type DropdownMenuItemData } from "@astryxdesign/core/DropdownMenu";
import { EllipsisHorizontalIcon } from "@heroicons/react/24/outline";
import type { RestoreResult, ToolCheckpoint } from "../../../shared/checkpoints";
import { mayHaveStep, stepRestore } from "../../../shared/restoreNote";
import type { ToolPart } from "../../../shared/transcript";
import { rpc } from "../connection";
import { useRowState, useSessionCtx } from "./sessionContext";

/** What a card's restore did, kept with the card (rows unmount far from the viewport). */
export type CardRestore =
  | { state: "busy" }
  | { state: "done"; id: string; label: string; written: number; removed: number; skipped: number; epoch: number }
  | { state: "undoing"; id: string; label: string; epoch: number }
  | { state: "undone" }
  | { state: "error"; text: string; id?: string; label?: string; epoch?: number };

/** Whether a card gets the ⋯: a call that may change files, finished, on a main session with steps. */
export const hasStepMenu = (p: Pick<ToolPart, "name" | "kind" | "status">, steps: unknown) => !!steps && p.status !== "running" && mayHaveStep(p);

/** The menu's rows for what `toolCheckpoint` said (undefined: still asking). */
export function stepMenuItems(got: ToolCheckpoint | null | undefined, error: string | undefined, act: { show(): void; restore(): void }): DropdownMenuItemData[] {
  if (error) return [{ id: "error", label: "Couldn't look up this call's step", description: error, isDisabled: true }];
  if (got === undefined) return [{ id: "loading", label: "Looking up its step…", isDisabled: true }];
  if (got === null) return [{ id: "none", label: "No checkpoint for this call", description: "It ran before steps were kept, or past a turn's limit.", isDisabled: true }];
  const r = stepRestore(got.step);
  return [
    { id: "show", label: "Show changes", onClick: act.show },
    r.label !== undefined
      ? { id: "restore", label: r.label, onClick: act.restore, isDisabled: !!got.blocked, ...(got.blocked ? { description: got.blocked } : {}) }
      : { id: "restore", label: <span title={r.why}>No restore to this step</span>, description: `${r.short} Restore the whole turn in Diff.`, isDisabled: true },
  ];
}

const counted = (r: Pick<RestoreResult, "written" | "removed">) =>
  [r.written && `${r.written} written`, r.removed && `${r.removed} removed`].filter(Boolean).join(", ") || "nothing changed";

/** A card's restore result, kept with the card (its ⋯ sets it, its line shows it). */
export const useCardRestore = (part: ToolPart) => useRowState<CardRestore | undefined>(`step:${part.id}`, undefined);

export function StepMenu({ part, setResult }: { part: ToolPart; setResult: (r: CardRestore | undefined) => void }) {
  const { runnerId, sessionId, steps } = useSessionCtx();
  const [got, setGot] = useState<ToolCheckpoint | null>();
  const [error, setError] = useState<string>();
  const look = () => {
    setGot(undefined);
    setError(undefined);
    rpc(runnerId, "toolCheckpoint", { sessionId, toolId: part.id }).then(setGot, (e) => setError((e as Error).message));
  };
  const restore = async () => {
    if (!got) return;
    const label = stepRestore(got.step).label ?? "";
    setResult({ state: "busy" });
    try {
      const r = await rpc(runnerId, "restoreCheckpoint", { sessionId, checkpointId: got.checkpointId, step: got.step.id });
      // Its Undo stays while this is the newest restore and no turn has started since (steps.epoch).
      const epoch = steps?.restored() ?? 0;
      setResult({ state: "done", id: r.checkpoint.id, label, written: r.written, removed: r.removed, skipped: r.skipped.length, epoch });
    } catch (e) {
      setResult({ state: "error", text: (e as Error).message });
    }
  };
  if (!steps) return null;
  return (
    <DropdownMenu
      onOpenChange={(open) => open && look()}
      placement="below"
      alignment="end"
      renderTrigger={(p) => (
        <button type="button" className="t-tool-more" {...p} aria-label="Step menu" title="Show changes, restore files">
          <EllipsisHorizontalIcon aria-hidden />
        </button>
      )}
      items={stepMenuItems(got, error, { show: () => got && steps.show(got.checkpointId, got.step.id), restore: () => void restore() })}
    />
  );
}

/** The card's line after a restore: what it did, Undo, or why it couldn't. */
export function CardRestoreLine({ result, setResult }: { result: CardRestore | undefined; setResult: (r: CardRestore | undefined) => void }) {
  const { runnerId, sessionId, steps } = useSessionCtx();
  if (!result) return null;
  const undo = async (id: string, label: string, epoch: number) => {
    setResult({ state: "undoing", id, label, epoch });
    try {
      await rpc(runnerId, "restoreCheckpoint", { sessionId, checkpointId: id });
      setResult({ state: "undone" });
      steps?.restored();
    } catch (e) {
      setResult({ state: "error", text: (e as Error).message, id, label, epoch });
    }
  };
  // Another restore came since, or a turn started: undoing this one now would undo more than it did.
  const current = (epoch: number | undefined) => epoch !== undefined && epoch === steps?.epoch;
  const close = (
    <button type="button" className="t-link t-tool-restored-close" aria-label="Dismiss" onClick={() => setResult(undefined)}>
      ×
    </button>
  );
  return (
    <div className={`t-tool-restored${result.state === "error" ? " error" : ""}`} role="status">
      {result.state === "busy" ? (
        "Restoring files…"
      ) : result.state === "done" ? (
        <>
          <span>
            {result.label.replace(/^Restore files/, "Restored files")} ({counted(result)}
            {result.skipped ? `, ${result.skipped} left alone` : ""}). {current(result.epoch) ? "The next message tells the agent." : "To undo it now, use Diff → Turn."}
          </span>
          {current(result.epoch) && (
            <button type="button" className="t-link" onClick={() => void undo(result.id, result.label, result.epoch)}>
              Undo
            </button>
          )}
          {close}
        </>
      ) : result.state === "undoing" ? (
        "Undoing the restore…"
      ) : result.state === "undone" ? (
        <>
          <span>Undid the restore: the files are back as they were.</span>
          {close}
        </>
      ) : (
        <>
          <span>{result.id ? "Couldn't undo the restore" : "Couldn't restore"}: {result.text}</span>
          {result.id && result.label !== undefined && current(result.epoch) && (
            <button type="button" className="t-link" onClick={() => void undo(result.id!, result.label!, result.epoch!)}>
              Try again
            </button>
          )}
          {close}
        </>
      )}
    </div>
  );
}
