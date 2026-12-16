// Words for checkpoint steps (SPEC §10 Checkpoints), shared by the runner and the web, and the one
// line that tells the agent about a restore (decision 8). After a restore, the next message the
// person sends goes to the agent with that line in front, tagged; the transcript (live and stored
// alike) shows the line quietly over the message, not as part of what the person typed.

import { stepWanted, type CheckpointStep, type RestoreNote } from "./checkpoints";

/** The tag the line starts with: readers split it off the message (splitRestoreNote). */
export const RESTORE_NOTE_TAG = "[Tether: files restored]";
/** Paths the line names, at most (the rest are counted) */
export const RESTORE_NOTE_SHOWN = 10;
/** and characters, at most */
const LINE_MAX = 900;

const oneLine = (s: string) => s.replace(/[\r\n\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Whether a call gets a step: one that may change files (decision 6); never reads, searches or Tether's own tools. */
export const mayHaveStep: (g: { name: string; kind: string }) => boolean = stepWanted;

/** "Edit src/a.ts", "Bash npm test", or the tool's name when that's all its label says. */
export function stepTitle(s: { name: string; label?: string }): string {
  const label = s.label?.trim();
  return label && label !== s.name ? `${s.name} ${label}` : s.name;
}

/**
 * Can a step's files be restored on its own, and how the restore reads (the step list and the tool
 * card alike). None (the runner refuses it) when it overlapped other calls, or when it's late: its
 * snapshot finished after the step began, so it may hold some of the step's own writes. `short`: the
 * reason in a few words, `why`: the whole of it.
 */
export function stepRestore(s: Pick<CheckpointStep, "point" | "overlap" | "late">): { label: string } | { label?: undefined; short: string; why: string } {
  if (s.overlap) return { short: "It ran alongside other calls.", why: "This step ran alongside other calls (parallel calls, a background command or a subagent), so there's no clean point to restore to. Restore the whole turn instead." };
  if (s.late) return { short: "Its snapshot finished after the step began.", why: "No restore to this step: its snapshot finished after the step began, so it may already hold some of the step's own changes. Restore the whole turn instead." };
  return { label: s.point === "afterPrevious" ? "Restore files to after the previous step" : "Restore files to before this step" };
}

/** What a restore put back, for labels: "before turn 3 · step 2 (Bash npm test)", "before turn 3". */
export function restoreTarget(r: { toN?: number; toStep?: string; toLabel?: string; toName?: string; toPoint?: "before" | "afterPrevious" }): string {
  const turn = `turn ${r.toN ?? "?"}`;
  if (!r.toStep) return `before ${turn}`;
  const k = r.toStep.split(".").pop();
  const what = r.toName || r.toLabel ? ` (${clip(oneLine(stepTitle({ name: r.toName ?? "", label: r.toLabel })), 80)})` : "";
  return `${r.toPoint === "afterPrevious" ? "after the step before" : "before"} ${turn} · step ${k}${what}`;
}

/**
 * The line for the agent: which files were restored, to before which step (or turn), and that the
 * conversation wasn't rewound. One line, whatever the paths and commands hold.
 */
export function restoreNoteLine(n: RestoreNote): string {
  const k = n.toStep?.split(".").pop();
  const call = n.toName ? `your ${oneLine(n.toName)} call${n.toLabel && n.toLabel !== n.toName ? ` "${clip(oneLine(n.toLabel), 160)}"` : ""}` : n.toLabel ? `the call "${clip(oneLine(n.toLabel), 160)}"` : "a call";
  const where = n.toStep ? ` (turn ${n.toN ?? "?"}, step ${k})` : "";
  const to = !n.toStep
    ? `before turn ${n.toN ?? "?"} of this conversation`
    : n.toPoint === "afterPrevious"
      ? `after the call before ${call}${where}`
      : `before ${call}${where}`;
  const head = n.undo ? `A file restore (to ${to}) was undone; files are back as they were before it` : `Files were restored to how they were ${to}`;
  const shown = n.paths.slice(0, RESTORE_NOTE_SHOWN).map((p) => oneLine(p));
  const more = Math.max(0, n.count - shown.length);
  const paths = n.count === 0 ? "; no file changed" : `: ${shown.join(", ")}${more ? `, and ${more} more` : ""}`;
  const tail = ". Only files changed; this conversation wasn't rewound, so read a file again before you edit it.";
  const body = `${head}${paths}`;
  return `${RESTORE_NOTE_TAG} ${clip(body, LINE_MAX - tail.length)}${tail}`;
}

/** A message with the line in front (the line alone when the message has no text: files only). */
export const withRestoreNote = (line: string, text: string): string => (text.trim() ? `${line}\n\n${text}` : line);

/** Whether a text starts with the tag (a person's own text that does is defanged: shared/fromTether.ts). */
export const isRestoreNote = (text: string): boolean => text.startsWith(`${RESTORE_NOTE_TAG} `);

/** A message's text without the line, and the line (without its tag) when it had one. */
export function splitRestoreNote(text: string): { note?: string; text: string } {
  if (!isRestoreNote(text)) return { text };
  const end = text.indexOf("\n");
  const line = end < 0 ? text : text.slice(0, end);
  const rest = end < 0 ? "" : text.slice(end).replace(/^\n\n?/, "");
  return { note: line.slice(RESTORE_NOTE_TAG.length + 1), text: rest };
}
