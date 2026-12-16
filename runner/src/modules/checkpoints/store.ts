// What checkpoints remember per session, beside the commits in the repo: one small JSON file each in
// the module's folder (mode 600), written whole through a temporary file. The refs keep the
// snapshots alive in the repo; this keeps their order, times and labels.

import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { CheckpointInfo, CheckpointStep, RestoreNote } from "../../../../shared/checkpoints";

/** What a snapshot left out (snap.ts Snap): a restore to it never removes those. */
export interface LeftOut {
  /** untracked paths the snapshot left out (too big, unreadable): a restore to it never removes them */
  left?: string[];
  /** how many it left out (`left` keeps the first LEFT_KEPT): past those, a restore to it removes no untracked file */
  leftCount?: number;
  /** the snapshot took no untracked file: a restore to it removes none */
  noUntracked?: true;
}

/**
 * A point inside a turn (a step): the commit of the files just before one file-changing call. Points
 * chain: each commit's parent is the point before it (the turn's before for the first), and the
 * turn's after is a child of the last, so the turn's one ref keeps them all.
 */
export interface Step extends CheckpointStep, LeftOut {
  before: string;
  /** the files right after the call (commands and unknown tools; Codex's calls; a targeted one's, as the next point is taken) */
  after?: string;
  /** a targeted point's paths, from the repo's root (its after takes them again) */
  paths?: string[];
  /** Codex: the call itself overlapped another (the harness said so): the next step's point isn't clean either */
  overlapSelf?: true;
}

export interface Checkpoint extends Omit<CheckpointInfo, "steps"> {
  /** the commit of the files before */
  before: string;
  /** and after (none while open) */
  after?: string;
  /** untracked paths the before snapshot left out (too big, unreadable): a restore to it never removes them */
  left?: string[];
  /** how many it left out (`left` keeps the first LEFT_KEPT): past those, a restore to it removes no untracked file */
  leftCount?: number;
  /** a restore's undo: paths kept as raw bytes (no filters or line-ending conversion), written back the same way */
  raw?: string[];
  /** the before snapshot took no untracked file: a restore to it removes none */
  noUntracked?: true;
  /** when the before snapshot started (a turn: `at` is when the turn did) */
  snapAt?: number;
  /** a turn's steps, in order */
  points?: Step[];
  /** the newest point's commit while the turn is open (the ref points at it): the next one's parent */
  tip?: string;
  /** what the snapshot the tip's tree came from left out (the before's, or a full point's) */
  tipLeft?: LeftOut;
  /** a restore: the paths it put back (RestoreNote) */
  restored?: { paths: string[]; count: number };
}

export interface SessionCheckpoints {
  sessionId: string;
  /** the repo's top folder the refs are in */
  root: string;
  /** the next checkpoint's number */
  next: number;
  /** oldest first */
  items: Checkpoint[];
  /** the newest restore, until the next message tells the agent (decision 8; R2 sends it) */
  note?: RestoreNote;
}

/**
 * A session id as one ref name component (and file name), one to one: letters, digits and `-` stay,
 * `_` becomes `__`, any other byte `_XX` (hex). Past 120 characters, the start and a hash of the whole.
 */
export function refSafe(sessionId: string): string {
  let s = "";
  for (const b of Buffer.from(sessionId, "utf8")) {
    const c = String.fromCharCode(b);
    s += /[A-Za-z0-9-]/.test(c) ? c : c === "_" ? "__" : `_${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  if (!s) return "_";
  return s.length <= 120 ? s : `${s.slice(0, 96)}-${createHash("sha256").update(sessionId).digest("hex").slice(0, 20)}`;
}

export const refName = (sessionId: string, n: number) => `refs/tether/checkpoints/${refSafe(sessionId)}/${n}`;

export class CheckpointStore {
  private cache = new Map<string, SessionCheckpoints | null>();

  constructor(private dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  private file(sessionId: string) {
    return join(this.dir, `${refSafe(sessionId)}.json`);
  }

  get(sessionId: string): SessionCheckpoints | undefined {
    if (!this.cache.has(sessionId)) {
      let v: SessionCheckpoints | null = null;
      try {
        const raw = JSON.parse(readFileSync(this.file(sessionId), "utf8"));
        if (raw?.sessionId === sessionId && Array.isArray(raw.items)) v = raw;
      } catch {}
      this.cache.set(sessionId, v);
    }
    return this.cache.get(sessionId) ?? undefined;
  }

  put(v: SessionCheckpoints) {
    this.cache.set(v.sessionId, v);
    const f = this.file(v.sessionId);
    // Nothing to keep (a note moved here from a carried session is kept, with no checkpoints of its own).
    if (!v.items.length && !v.note) return void rmSync(f, { force: true });
    const tmp = `${f}.tmp`;
    writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, f);
  }

  /** every session with checkpoints on disk */
  sessions(): string[] {
    const out: string[] = [];
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const id = JSON.parse(readFileSync(join(this.dir, f), "utf8"))?.sessionId;
        if (typeof id === "string") out.push(id);
      } catch {}
    }
    return out;
  }
}
