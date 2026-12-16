// Turn checkpoints (SPEC §10 Checkpoints): what the runner's checkpoints keep for a session and send
// to the Changes pane's Turn scope. The snapshots themselves are commits under hidden refs in the
// session's repo; this is their list. Inside a turn, a point before each file-changing call (a
// step), chained under the turn's one ref.

import type { ToolKind } from "./transcript";

/** One snapshot pair: a turn (before → after), or a restore (the files before it → after it). */
export interface CheckpointInfo {
  /** unique within the session */
  id: string;
  /** the session's count (turns and restores together), as in the ref's name */
  n: number;
  kind: "turn" | "restore";
  /** when the turn (or restore) started, ms */
  at: number;
  endedAt?: number;
  /** a turn: the start of the message that began it */
  prompt?: string;
  /** a turn: the transcript message it began with, when the harness said */
  msgId?: string;
  /** files that differ between before and after (none yet while it runs) */
  files?: number;
  /** no after snapshot (yet): still running, or cut off by a restart. Its diff is against the working tree */
  open?: true;
  /** a restore: the checkpoint whose before it put back */
  to?: string;
  /** a restore: that checkpoint's turn number, for its label */
  toN?: number;
  /** a restore: the paths it left alone, and why */
  skipped?: Skipped[];
  /** a turn: its before snapshot finished well after the turn started, so it may hold the turn's first edits */
  late?: true;
  /** a turn: its steps (points before file-changing calls), listed by `checkpointSteps`. Absent: none, or an older runner */
  steps?: number;
  /** a turn: it had more file-changing calls than STEPS_PER_TURN, and the later ones have no point of their own */
  stepsCut?: true;
  /** a turn: taking its points took longer than STEP_BUDGET_MS in all (a big repo), so its later calls have no point of their own */
  stepsBudget?: true;
  /** a turn with steps: files changed after its last call ended and before the turn did, by something other than the agent */
  gapAfter?: number;
  /** a restore: the step whose before it put back ("<n>.<k>"), when it was a step's */
  toStep?: string;
  /** a restore to a step: that step's label (its command or paths), for the restore's own */
  toLabel?: string;
  /** a restore to a step: that step's tool ("Bash"), for the restore's own label */
  toName?: string;
  /** a restore to a step: which point it put back (before that step, or after the one before it: Codex) */
  toPoint?: "before" | "afterPrevious";
}

/**
 * A point inside a turn: the files just before one file-changing tool call, or (Codex, decision 9)
 * just after the call before it. Its diff is from this point to the call's end (or the next point).
 */
export interface CheckpointStep {
  /** "<n>.<k>": the turn's checkpoint id and the step's number in it, from 1 */
  id: string;
  k: number;
  /** the transcript's tool part (the tool card); absent when the harness gave no id Tether could match */
  toolId?: string;
  /** a subagent's session, when the call ran in one (its steps are on the main session's turn) */
  sessionId?: string;
  /** the tool as the harness names it, and what it is */
  name: string;
  kind: ToolKind;
  /** a line for the list: the command, or the path(s) it names (≤ 140 characters) */
  label: string;
  /** when the call asked to run, ms */
  at: number;
  /** files that differ between this point and the next (the turn's end, or the working tree while it runs) */
  files?: number;
  /** the point finished after the call may have started (past STEP_WAIT_MS, or Codex's next call began first): it may hold the call's first writes, so no step restore (the runner refuses it; the turn's restore still works). A point that couldn't start within the wait isn't taken at all: the step reuses the point before */
  late?: true;
  /** only the paths the tool named were taken afresh; the rest is as at the point before */
  targeted?: true;
  /** the tool named a path outside the repo: nothing of it to restore */
  outside?: true;
  /** files changed between the previous call's end and this point, by something other than the agent */
  gapBefore?: number;
  /**
   * What the point is. `before`: the files just before this call (Claude, OpenCode): "Restore files
   * to before this step". `afterPrevious`: the files just after the call before it (Codex, decision
   * 9): "Restore files to after the previous step", offered only without `overlap`.
   */
  point: "before" | "afterPrevious";
  /**
   * The point isn't clean: the call ran beside another (parallel calls, subagents' calls at the same
   * time, a command left running in the background, any call after one), or (Codex's `afterPrevious`)
   * the call before it did, a subagent's turn ran between them, or this call had started before the
   * point was taken. No step restore (the runner refuses it); the turn's restore still works.
   */
  overlap?: true;
}

/** `checkpointSteps`: a turn's steps, in order. */
export interface CheckpointSteps {
  steps: CheckpointStep[];
}

/** `toolCheckpoint`: the step a tool card's call has, and whether a restore could run now. */
export interface ToolCheckpoint {
  checkpointId: string;
  step: CheckpointStep;
  blocked?: string;
}

/**
 * What a restore put back, kept until the session's next message tells the agent (decision 8: files
 * only, the conversation isn't rewound). The newest restore's; an undo replaces it.
 */
export interface RestoreNote {
  /** the restore's own checkpoint */
  checkpointId: string;
  at: number;
  /** a restore of a restore: the undo */
  undo?: true;
  /** what it put back: turn n, and the step when it was one */
  toN?: number;
  toStep?: string;
  toLabel?: string;
  /** that step's tool ("Bash") */
  toName?: string;
  /** before that step, or after the step before it (Codex) */
  toPoint?: "before" | "afterPrevious";
  /** the paths it wrote or removed (the first RESTORE_NOTE_PATHS), and how many */
  paths: string[];
  count: number;
}

/**
 * Why a restore left a path alone: in or is a nested repository; a folder where a file goes; under a
 * symlink, or a file in its folder's place; couldn't be read; ignored by the restored rules; not
 * taken in that snapshot (too big, unreadable, or untracked files weren't taken); not a repo path.
 */
export type SkipReason = "nested" | "folder" | "symlink" | "blocked" | "unreadable" | "ignored" | "notTaken" | "outside";
export interface Skipped {
  path: string;
  why: SkipReason;
}

export interface OtherSession {
  id: string;
  title: string;
  status: "idle" | "running" | "waiting";
}

export interface CheckpointList {
  /** `notRepo`: the folder isn't in a git repo, so nothing is taken */
  state: "ok" | "notRepo";
  root?: string;
  /** newest first */
  checkpoints: CheckpointInfo[];
  /** live sessions in the same repo: a restore changes their files too */
  others: OtherSession[];
  /** why a restore can't run now (this session or another live one in the repo is working, or it has waiting messages) */
  blocked?: string;
}

export interface RestoreResult {
  /** the restore's own checkpoint: its before is the files as they were, to undo it */
  checkpoint: CheckpointInfo;
  written: number;
  removed: number;
  skipped: Skipped[];
}

/** Tools that change no files, whatever kind the classifier gives them (Claude Code's own). */
const NO_FILES = new Set(["askuserquestion", "exitplanmode", "enterplanmode", "bashoutput", "taskoutput", "killshell", "killbash", "taskstop", "listmcpresourcestool", "readmcpresourcetool", "skill", "slashcommand", "croncreate", "crondelete", "cronlist", "schedulewakeup"]);
/** Whether a call gets a point: one that may change files (decision 6): edits, writes, commands, unknown and MCP tools (not Tether's own). */
export const stepWanted = (g: { name: string; kind: string }) => (g.kind === "edit" || g.kind === "write" || g.kind === "shell" || g.kind === "other") && !NO_FILES.has(g.name.toLowerCase()) && !g.name.startsWith("mcp__tether__");

/** Steps (points) kept in a turn, at most: later calls in it have no point of their own */
export const STEPS_PER_TURN = 100;
/** and in a session: past it, the oldest turns lose their steps (thinned to the turn's before and after) */
export const STEPS_PER_SESSION = 2000;
/** How long a file-changing call waits for its point, at most; a point done later is marked late */
export const STEP_WAIT_MS = 3000;
/** How long a turn's points may take in all; past it, its later calls have no point of their own (`stepsBudget`; the turn's own pair stays) */
export const STEP_BUDGET_MS = 30_000;
/** A restore note keeps this many paths */
export const RESTORE_NOTE_PATHS = 50;

/** Checkpoints kept per session, at most */
export const CHECKPOINTS_MAX = 200;
/** and for this long */
export const CHECKPOINT_TTL_MS = 14 * 24 * 60 * 60_000;
/** Untracked files bigger than this stay out of snapshots (and so restores leave them alone). */
export const CHECKPOINT_FILE_BYTES_MAX = 32 * 1024 * 1024;

/** A restore streams a big file into a temporary file beside it, named so; snapshots and diffs leave such files out, and the next restore sweeps any a crash left. */
export const RESTORE_TMP_PREFIX = ".tether-restore-";
export const RESTORE_TMP_RE = /^\.tether-restore-[0-9a-f]{12}$/;
/** the pathspec that leaves them out */
export const RESTORE_TMP_EXCLUDE = `:(exclude,glob)**/${RESTORE_TMP_PREFIX}*`;
