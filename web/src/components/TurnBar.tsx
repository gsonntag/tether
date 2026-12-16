// The Changes pane's Turn scope (SPEC §10 Checkpoints): which turn to look at, and Restore files to
// before it (or Undo restore, for a restore). Restoring is direct, no confirm: it checkpoints the files
// first, so the restore shows up here as a checkpoint of its own whose Undo puts them back.
//
// A turn's steps (runners with checkpointSteps): under the picker, a compact list of its
// file-changing calls; picking one shows that step's diff, and the restore is to before it (or, for
// Codex, to after the previous step). A step that ran alongside other calls, or whose point was late, has no restore of its own.

import { Fragment } from "react";
import { Button } from "@astryxdesign/core/Button";
import type { CheckpointInfo, CheckpointList, CheckpointStep, SkipReason } from "../../../shared/checkpoints";
import { restoreTarget, stepRestore, stepTitle } from "../../../shared/restoreNote";

const time = (ms: number) => {
  const d = new Date(ms);
  const today = new Date().toDateString() === d.toDateString();
  return d.toLocaleString(undefined, today ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};

/** "Turn 3: fix the parser" or "Restored to before turn 3". */
export function checkpointLabel(c: CheckpointInfo, all: CheckpointInfo[]): string {
  if (c.kind === "turn") return `Turn ${c.n}${c.prompt ? `: ${c.prompt}` : ""}`;
  const to = all.find((x) => x.id === c.to);
  return to?.kind === "restore" ? `Undid the restore of ${time(to.at)}` : `Restored to ${restoreTarget(c)}`;
}

const WHY: Record<SkipReason, string> = {
  nested: "a nested repository",
  folder: "a folder is there",
  symlink: "under a symlink",
  blocked: "a file is where its folder goes",
  unreadable: "couldn't be read",
  ignored: "ignored",
  notTaken: "wasn't in that snapshot",
  outside: "not a path in the repository",
};

const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;

/** The turn's steps as a list: the whole turn, then each call (gaps where something else changed files). */
export function StepList({ turn, steps, picked, onPick }: { turn: CheckpointInfo; steps: CheckpointStep[]; picked?: string; onPick: (id: string | undefined) => void }) {
  return (
    <ol className="t-steps" aria-label="Steps">
      <li>
        <button type="button" className="t-step" aria-current={!picked ? "true" : undefined} onClick={() => onPick(undefined)}>
          <span className="t-step-n" aria-hidden>
            ○
          </span>
          <span className="t-step-name">Whole turn</span>
          <span className="t-step-label" />
          <span className="t-step-meta">{count(turn)}</span>
        </button>
      </li>
      {steps.map((s) => (
        <Fragment key={s.id}>
          {!!s.gapBefore && (
            <li className="t-step-gap" title="Files changed between the call before and this one, by something other than the agent (you, another session, a watcher)">
              ↯ Changed outside the agent · {files(s.gapBefore)}
            </li>
          )}
          <li>
            <button type="button" className="t-step" aria-current={picked === s.id ? "true" : undefined} title={stepTitle(s)} onClick={() => onPick(s.id)}>
              <span className="t-step-n">{s.k}</span>
              <span className="t-step-name">
                {s.sessionId ? "Subagent · " : ""}
                {s.name}
              </span>
              <span className="t-step-label">{s.label !== s.name ? s.label : ""}</span>
              <span className="t-step-meta">
                {s.files === undefined ? "" : s.files === 0 ? "no changes" : files(s.files)}
                {s.late && (
                  <span className="t-step-flag" title="Its point finished after the call may have started, so it may already hold the call's first writes: no restore to this step.">
                    late
                  </span>
                )}
                {s.outside && (
                  <span className="t-step-flag" title="It named a path outside the repository: nothing of that is kept or restored.">
                    outside
                  </span>
                )}
                {s.overlap && (
                  <span className="t-step-flag" title={stepRestoreWhy(s)}>
                    overlapped
                  </span>
                )}
              </span>
            </button>
          </li>
        </Fragment>
      ))}
      {!!turn.gapAfter && (
        <li className="t-step-gap" title="Files changed after the last call and before the turn ended, by something other than the agent">
          ↯ Changed outside the agent · {files(turn.gapAfter)}
        </li>
      )}
      {turn.stepsCut && <li className="t-step-gap">Later calls in this turn have no step of their own (too many).</li>}
      {turn.stepsBudget && <li className="t-step-gap">Later calls in this turn have no step of their own (taking them took too long in this repository).</li>}
    </ol>
  );
}

const stepRestoreWhy = (s: CheckpointStep) => {
  const r = stepRestore(s);
  return r.label === undefined ? r.why : undefined;
};

const count = (c: CheckpointInfo) => (c.open ? "not finished" : c.files === undefined ? "" : c.files === 0 ? "no changes" : `${c.files} file${c.files === 1 ? "" : "s"}`);

export function TurnBar({
  list,
  picked,
  onPick,
  onRestore,
  restoring,
  steps,
  step,
  onStep,
}: {
  list: CheckpointList;
  picked?: CheckpointInfo;
  onPick: (id: string) => void;
  onRestore: (id: string, step?: string) => void;
  restoring: boolean;
  /** the picked turn's steps (a runner with checkpointSteps, a turn that has them); absent: turns only */
  steps?: CheckpointStep[];
  /** the step picked in the list: its diff shows, and the restore is to it */
  step?: string;
  onStep?: (id: string | undefined) => void;
}) {
  const all = list.checkpoints;
  if (!all.length || !picked) return null;
  const isRestore = picked.kind === "restore";
  const others = list.others;
  const blocked = list.blocked;
  const shownSteps = !isRestore && steps?.length ? steps : undefined;
  const st = shownSteps?.find((s) => s.id === step);
  const stepR = st ? stepRestore(st) : undefined;
  return (
    <div className="t-turnbar">
      <select className="t-select t-turnbar-pick" aria-label="Turn" value={picked.id} onChange={(e) => onPick(e.target.value)}>
        {all.map((c) => {
          const n = count(c);
          return (
            <option key={c.id} value={c.id}>
              {time(c.at)} · {checkpointLabel(c, all)}
              {n ? ` (${n})` : ""}
              {c.late ? " · late" : ""}
            </option>
          );
        })}
      </select>
      {picked.late && <div className="t-turnbar-note">Its before snapshot finished late, so it may already hold the turn's first edits.</div>}
      {shownSteps && onStep && <StepList turn={picked} steps={shownSteps} picked={st?.id} onPick={onStep} />}
      {picked.skipped && picked.skipped.length > 0 && (
        <details className="t-turnbar-skipped" open={picked.skipped.length <= 5}>
          <summary>
            Left alone: {picked.skipped.length} path{picked.skipped.length === 1 ? "" : "s"}
          </summary>
          <ul>
            {picked.skipped.map((x) => (
              <li key={x.path}>
                <code>{x.path}</code> ({WHY[x.why] ?? x.why})
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="t-turnbar-restore">
        {stepR && stepR.label === undefined ? (
          // A step beside other calls (Codex), or a late one: no clean point (the runner refuses it); the turn's restore still works.
          <span className="t-turnbar-none" title={stepR.why}>
            No restore to this step
          </span>
        ) : (
          <Button
            label={isRestore ? "Undo restore" : (stepR?.label ?? "Restore files to before this turn")}
            size="sm"
            variant="secondary"
            isDisabled={!!blocked || restoring}
            onClick={() => onRestore(picked.id, st?.id)}
          />
        )}
        <span className="t-turnbar-note">
          {blocked ??
            (isRestore
              ? "Puts the files back as they were before this restore."
              : stepR
                ? stepR.label === undefined
                  ? `${stepR.short} There's no clean point to restore to. Pick Whole turn to restore the turn.`
                  : `The files the agent changed from this step on go back as they were ${st!.point === "afterPrevious" ? "just after the previous call" : "just before this call"}; your other edits stay as they are now. Ignored files, commits and staged changes stay too; the files as they are now are kept, so this can be undone.`
                : "Files the turn made go, ones it deleted come back. Ignored files, commits and staged changes stay as they are; the files as they are now are kept, so this can be undone.")}
          {others.length > 0 && (
            <>
              {" "}
              Also changes the files of {others.map((o, i) => (
                <span key={o.id}>
                  {i ? ", " : ""}
                  <b>{o.title || "Untitled"}</b>
                  {o.status !== "idle" ? ` (${o.status})` : ""}
                </span>
              ))}
              , in the same repository.
            </>
          )}
        </span>
      </div>
    </div>
  );
}
