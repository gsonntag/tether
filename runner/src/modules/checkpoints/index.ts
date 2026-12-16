// Turn checkpoints (SPEC §10 Checkpoints): at each turn's start, and again at its end, the session's
// repo working tree is snapshotted into a commit under refs/tether/checkpoints/<session>/<n>
// (snap.ts: the real index, HEAD and stash are never touched). The Changes pane's Turn scope diffs a
// turn's pair; Restore puts the files back to a turn's start, after checkpointing them as they are,
// so the restore is a checkpoint too and can be undone the same way.
//
// Ordering. turnStarted comes when the core marks the session running, before it hands the message
// to the harness; the snapshot starts then, not awaited (a turn never waits on git). The harness
// needs a model round trip before its first write, so the before snapshot normally holds none of
// the turn's edits; one that finished over LATE_MS after the turn started is marked `late` (it may
// hold the turn's first edits). Each session's jobs run in order. Snapshots in a repo run side by
// side; a restore has the repo to itself (nothing else snapshots or restores meanwhile), holds its
// session (what's sent waits in the queue) and is refused while any live session in the repo works.
// Looking at an open turn snapshots outside both, so it never delays a turn's start. A turn the
// runner restart cut off has no end snapshot: the next turn's start closes it.
//
// Steps. Inside a turn, a point before each file-changing call (edit, write, shell, unknown and MCP
// tools; never reads or searches), chained under the turn's one ref: each point's commit is a child
// of the one before, and the turn's after a child of the last. The harness's pre-tool hook reaches
// here through the core's tool gates (core/toolGates.ts), awaited up to STEP_WAIT_MS: a point done
// later is marked late. A call that names its files (an edit, a patch) is a targeted point: the
// point before, with just those files taken afresh (only they are hashed); a command or an unknown tool takes
// the whole working tree, through the session's own kept index (snap.ts KeptIndex), and a point
// after it too, so what it changed is known. An unchanged tree adds no commit. Codex has no
// pre-tool hook Tether can use yet: its points are taken after each call (decision 9), so "before
// call N" is "after call N−1". A point that couldn't start within the call's wait isn't taken (the
// step is late, on the point before), and past STEP_BUDGET_MS of points in a turn, its later calls
// get none (`stepsBudget`). Calls running at the same time (parallel calls, subagents', any call
// after a command left in the background) overlap: their steps offer no restore, as Codex's.
//
// A step's restore puts back only the files the agent's calls changed from that step on (and later
// turns' and restores'), each as just before the first of them changed it: the person's other
// edits stay as they are (stepTarget). A turn's restore puts back every file.
//
// Started by the git module (its gitDiff answers the turn scope from here); the core knows nothing
// of it but the gates.

import { join } from "node:path";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { CHECKPOINT_TTL_MS, CHECKPOINTS_MAX, RESTORE_NOTE_PATHS, STEP_BUDGET_MS, STEP_WAIT_MS, STEPS_PER_SESSION, STEPS_PER_TURN, stepWanted, type CheckpointInfo, type CheckpointList, type CheckpointStep, type OtherSession, type RestoreNote, type RestoreResult, type ToolCheckpoint } from "../../../../shared/checkpoints";
import type { GitDiff } from "../../../../shared/gitDiff";
import { restoreNoteLine, splitRestoreNote } from "../../../../shared/restoreNote";
import { waitingNow } from "../../../../shared/schedule";
import type { Msg, SessionSummary } from "../../../../shared/transcript";
import type { ModuleContext, SessionLook } from "..";
import { currentBranch, diffRange, repoRoot } from "../git/diff";
import { changedFiles, changedPaths, commitTree, LEFT_KEPT, overlayTree, restoreTo, snapshot, snapshotPaths, treeOf, updateRefs, type KeptIndex, type PathsSnap, type Snap } from "./snap";
import { CheckpointStore, refName, refSafe, type Checkpoint, type LeftOut, type SessionCheckpoints, type Step } from "./store";
import type { GateCall, GateEnd, ToolGate } from "../../core/toolGates";
import { isAbsolute, relative, resolve, dirname, basename } from "node:path";

const PROMPT_MAX = 140;
/** A before snapshot done later than this after its turn started is marked late. */
export const LATE_MS = 2000;

/** A call between its before and its after (Claude, OpenCode): whether another ran meanwhile. */
interface InFlight {
  overlapped: boolean;
  /** its step, once taken */
  step?: Step;
}

interface Turn {
  at: number;
  /** calls that may change files running now, by call (tool id, else name): another starting meanwhile overlaps them */
  inflight: Map<string, InFlight>;
  /** a command was left running in the background (Claude's run_in_background): every later call overlaps it */
  background?: boolean;
  /** ms spent taking this turn's points (STEP_BUDGET_MS) */
  spent: number;
  /** when the newest point was done (Codex's after-only points: a call that started earlier makes the next step late) */
  tipAt?: number;
  prompt?: string;
  msgId?: string;
  rec?: Checkpoint;
  /** ended `recovering` (a rate-limit retry follows): the retry continues this turn */
  recovering?: boolean;
  /** started again after `recovering`: a message that isn't the retried one starts a new turn */
  resumed?: boolean;
}

export interface CheckpointsOpts {
  dir: string;
  look(id: string): SessionLook | undefined;
  open(id: string): Promise<SessionLook>;
  list(): SessionSummary[];
  /** holds every main session in a folder (stored ones and new ones too): what's sent waits in its queue until the release */
  holdFolder?(folder: string, why: string): () => void;
  log(line: string): void;
  now?: () => number;
  /** tests: STEPS_PER_TURN, STEPS_PER_SESSION and STEP_BUDGET_MS instead */
  stepsPerTurn?: number;
  stepsPerSession?: number;
  stepBudgetMs?: number;
}

const info = ({ before: _b, after: _a, left: _l, leftCount: _c, noUntracked: _n, snapAt: _s, raw: _r, points, tip: _t, tipLeft: _tl, restored: _rs, ...rest }: Checkpoint): CheckpointInfo => ({ ...rest, ...(points?.length ? { steps: points.length } : {}) });
const stepInfo = ({ before: _b, after: _a, left: _l, leftCount: _c, noUntracked: _n, paths: _p, overlapSelf: _o, ...rest }: Step): CheckpointStep => rest;
const leftOf = (s: LeftOut): LeftOut => ({ ...(s.left ? { left: s.left, leftCount: s.leftCount } : {}), ...(s.noUntracked ? { noUntracked: true as const } : {}) });

/**
 * What a targeted point leaves out: the point it was taken on's (`l`), less the paths it took afresh,
 * plus the files it couldn't take (too big, unreadable). Those aren't in its tree, so a restore to
 * it leaves them alone rather than removing them. Past LEFT_KEPT listed, the count says there are
 * more (a restore to it then removes no untracked file).
 */
export function leftAfter(l: LeftOut, s: Pick<PathsSnap, "taken" | "omitted">): LeftOut {
  if (!s.omitted.length && !(l.left?.length && s.taken.length)) return l;
  const had = l.left ?? [];
  const taken = new Set(s.taken);
  const kept = had.filter((p) => !taken.has(p));
  const listed = new Set(kept);
  const add = s.omitted.filter((p) => !listed.has(p));
  const all = [...kept, ...add];
  const count = Math.max((l.leftCount ?? had.length) - (had.length - kept.length) + add.length, all.length);
  return { ...(all.length || count ? { left: all.slice(0, LEFT_KEPT), leftCount: count } : {}), ...(l.noUntracked ? { noUntracked: true as const } : {}) };
}

/** Whether a call gets a point: one that may change files (decision 6; shared/checkpoints.ts, adapters ask it too). */
export { stepWanted };
/** Calls whose effect isn't known from their input: a point after them too. */
const opaque = (kind: string) => kind === "shell" || kind === "other";
/** A call's key among the turn's running ones. */
const callKey = (c: ToolGate & { childSessionId?: string }) => (c.callId ? `call\0${c.callId}` : undefined) ?? c.toolId ?? `${c.childSessionId ?? ""}\0${c.name}`;
/** A command Claude Code leaves running in the background: its writes come after its call ends. */
const backgrounded = (c: ToolGate) => c.kind === "shell" && (c.input as { run_in_background?: unknown } | undefined)?.run_in_background === true;

const LABEL_MAX = 140;
const clip = (s: string) => {
  const t = s.trim().replace(/\s+/g, " ");
  return t.length > LABEL_MAX ? `${t.slice(0, LABEL_MAX - 1)}…` : t;
};
const commandOf = (input: any): string | undefined => {
  const c = input?.command ?? input?.cmd;
  return Array.isArray(c) ? c.join(" ") : typeof c === "string" ? c : undefined;
};

/**
 * The files a call names, from its input: an edit's or a write's path, an apply_patch's headers.
 * Undefined when it names none Tether can tell (a command, an unknown tool): a full snapshot then.
 */
export function namedPaths(g: { name: string; kind: string; input: unknown; paths?: string[] }): string[] | undefined {
  if (g.paths?.length) return g.paths;
  if (g.kind !== "edit" && g.kind !== "write") return undefined;
  const i = g.input as any;
  const one = i?.file_path ?? i?.filePath ?? i?.notebook_path ?? i?.path;
  if (typeof one === "string" && one) return [one];
  const patch = typeof i?.patchText === "string" ? i.patchText : typeof i?.patch === "string" ? i.patch : typeof i?.input === "string" ? i.input : typeof i === "string" ? i : undefined;
  if (patch) {
    const out: string[] = [];
    for (const m of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) out.push((m[1] ?? m[2])!.trim());
    return out.length ? out : undefined;
  }
  return undefined;
}

/** A path a tool named, from the repo's root; undefined when it's outside the repo. */
export function repoPath(root: string, cwd: string, p: string): string | undefined {
  const abs = resolve(cwd, p);
  // The folder's real path (macOS /var → /private/var; the file itself, and new folders it goes in, may not exist yet).
  const r = relative(real(root), resolve(realAncestor(dirname(abs)), basename(abs)));
  if (!r || r.startsWith("..") || isAbsolute(r)) return undefined;
  return r.split("\\").join("/");
}
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
/** A folder's real path, through its nearest existing ancestor when it isn't there yet (the rest put back on it). */
export function realAncestor(p: string): string {
  const rest: string[] = [];
  for (let at = p; ; ) {
    try {
      return join(realpathSync(at), ...rest.reverse());
    } catch {
      const up = dirname(at);
      if (up === at) return p;
      rest.push(basename(at));
      at = up;
    }
  }
}
const inside = (root: string, p: string) => p === root || p.startsWith(root.endsWith("/") ? root : `${root}/`);
const snapOf = (c: Checkpoint, tree: string): Snap => ({ tree, ...(c.left ? { left: c.left, leftCount: c.leftCount } : {}), ...(c.noUntracked ? { noUntracked: true } : {}), ...(c.raw ? { raw: c.raw } : {}) });

/** What keeps a session from being restored under (or beside), if anything: why, in a few words. */
function busyWhy(look: SessionLook): string | undefined {
  if (look.status === "running") return "working";
  if (look.status === "waiting") return "waiting on you";
  if (look.busy || look.background) return "still running something (a command, a subagent or a background task)";
  if (look.state.restartWait) return "waiting for its harness from before a restart";
  if (look.state.retry) return "waiting to retry after a rate limit";
  if (look.state.mode === "terminal") return "driven from its terminal";
  return undefined;
}

/**
 * Why a commit can't run now, if it can't (git actions): this session or another live one in the
 * repo (or holding it) is doing something, so files may be half-written. Messages waiting in a queue
 * don't count: they wait for the commit's repo lock like any turn's snapshot.
 */
export function commitBlockedWhy(look: SessionLook, others: { s: OtherSession; look?: SessionLook }[] = []): string | undefined {
  const why = busyWhy(look);
  if (why === "working") return "The session is working. Commit when its turn ends.";
  if (why === "waiting on you") return "The session is waiting on you. Answer it first.";
  if (why) return `The session is ${why}. Commit when that's done.`;
  for (const o of others) {
    const w = o.look ? busyWhy(o.look) : o.s.status === "running" ? "working" : o.s.status === "waiting" ? "waiting on you" : undefined;
    if (w) return `“${o.s.title || "Another session"}” in this repository is ${w}. Commit when it's done.`;
  }
  return undefined;
}

/** Why a restore can't run now, if it can't: this session, or another live one in the repo. */
export function blockedWhy(look: SessionLook, others: { s: OtherSession; look?: SessionLook }[] = []): string | undefined {
  const why = busyWhy(look);
  if (why === "working") return "The session is working. Wait for its turn to finish, or stop it.";
  if (why === "waiting on you") return "The session is waiting on you. Answer it or stop it first.";
  if (why) return `The session is ${why}. Wait for that first.`;
  // Scheduled messages not due yet don't count (SPEC §9): they wait out the restore's hold anyway.
  if (waitingNow(look.state.queue ?? [], Date.now())) return "The session has messages waiting to go. Send or cancel them first.";
  for (const o of others) {
    const w = o.look ? busyWhy(o.look) : o.s.status === "running" ? "working" : o.s.status === "waiting" ? "waiting on you" : undefined;
    if (w) return `“${o.s.title || "Another session"}” in this repository is ${w}. Wait for it first.`;
  }
  return undefined;
}

export class Checkpoints {
  readonly store: CheckpointStore;
  private tmp: string;
  private chains = new Map<string, Promise<unknown>>();
  /** per repo: the restore chain, and the snapshots running now */
  private locks = new Map<string, { excl: Promise<void>; shared: Set<Promise<unknown>> }>();
  private turns = new Map<string, Turn>();
  /** each session's kept index (snap.ts KeptIndex) while its turn is open */
  private kept = new Map<string, KeptIndex>();
  private now: () => number;

  constructor(private o: CheckpointsOpts) {
    this.store = new CheckpointStore(o.dir);
    this.tmp = join(o.dir, "tmp");
    rmSync(this.tmp, { recursive: true, force: true });
    mkdirSync(this.tmp, { recursive: true });
    this.now = o.now ?? Date.now;
  }

  /** `f` after everything queued under `key` (errors don't break the chain). */
  serial<T>(key: string, f: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const run = prev.then(f, f);
    const tail = run.catch(() => {});
    this.chains.set(key, tail);
    void tail.then(() => this.chains.get(key) === tail && this.chains.delete(key));
    return run;
  }

  private lock(root: string) {
    let l = this.locks.get(root);
    if (!l) this.locks.set(root, (l = { excl: Promise.resolve(), shared: new Set() }));
    return l;
  }

  /** `f` beside other snapshots in the repo, but never during a restore there. */
  shared<T>(root: string, f: () => Promise<T>): Promise<T> {
    const l = this.lock(root);
    const run = l.excl.then(f);
    l.shared.add(run);
    void run.then(() => l.shared.delete(run), () => l.shared.delete(run));
    return run;
  }

  /** `f` with the repo to itself: after the snapshots running now, before any asked for later. */
  exclusive<T>(root: string, f: () => Promise<T>): Promise<T> {
    const l = this.lock(root);
    const running = [...l.shared];
    const run = l.excl.then(() => Promise.allSettled(running)).then(f);
    l.excl = run.then(() => {}, () => {});
    return run;
  }

  /** Everything queued for a session so far is done (tests, and the list before it answers). */
  settled(sessionId: string): Promise<void> {
    return this.serial(`s:${sessionId}`, async () => {});
  }

  // ---------- core events ----------

  turnStarted(sessionId: string, from?: string) {
    if (from === "waiting") return; // the same turn goes on after an answer
    const look = this.o.look(sessionId);
    if (!look || look.summary.parentSessionId) return;
    const prev = this.turns.get(sessionId);
    if (prev?.recovering) return void Object.assign(prev, { recovering: false, resumed: true });
    this.startTurn(sessionId, look.summary.projectPath);
  }

  private startTurn(sessionId: string, path: string): Turn {
    const t: Turn = { at: this.now(), inflight: new Map(), spent: 0 };
    this.turns.set(sessionId, t);
    this.serial(`s:${sessionId}`, () => this.begin(sessionId, path, t)).catch((e) => this.o.log(`${sessionId}: no checkpoint at the turn's start: ${(e as Error).message}`));
    return t;
  }

  turnEnded(sessionId: string, recovering?: boolean) {
    const t = this.turns.get(sessionId);
    if (!t) return;
    if (recovering) return void (t.recovering = true);
    this.turns.delete(sessionId);
    this.serial(`s:${sessionId}`, () => this.finish(sessionId, t))
      .catch((e) => this.o.log(`${sessionId}: no checkpoint at the turn's end: ${(e as Error).message}`))
      .finally(() => this.dropKept(sessionId));
  }

  /** The session's kept index (made on first use). */
  private keptOf(sessionId: string): KeptIndex {
    let k = this.kept.get(sessionId);
    if (!k) this.kept.set(sessionId, (k = { path: join(this.tmp, `kept-${refSafe(sessionId)}`), extra: [], gone: new Map() }));
    return k;
  }

  /** Its kept index goes once nothing of the turn is queued (the next turn seeds a new one). */
  private dropKept(sessionId: string) {
    if (this.turns.has(sessionId)) return;
    const k = this.kept.get(sessionId);
    if (!k) return;
    this.kept.delete(sessionId);
    rmSync(k.path, { force: true });
    rmSync(`${k.path}.lock`, { force: true });
  }

  /**
   * The turn's first message from the person labels its checkpoint. After a rate-limit retry
   * resumed the turn, a different message means something else was sent instead: a new turn.
   */
  message(sessionId: string, msg: Msg) {
    let t = this.turns.get(sessionId);
    if (!t || msg.role !== "user" || msg.origin || msg.localCommand) return;
    // A restore's line for the agent (decision 8) isn't what the message asks.
    const raw = msg.parts.find((p) => p.type === "text")?.text;
    const text = raw === undefined ? undefined : splitRestoreNote(raw).text.trim().replace(/\s+/g, " ");
    if (!text) return;
    const prompt = text.length > PROMPT_MAX ? `${text.slice(0, PROMPT_MAX - 1)}…` : text;
    if (t.msgId) {
      const look = this.o.look(sessionId);
      if (!t.resumed || msg.id === t.msgId || prompt === t.prompt || !look) return;
      this.turnEnded(sessionId);
      t = this.startTurn(sessionId, look.summary.projectPath);
    }
    t.prompt = prompt;
    t.msgId = msg.id;
    if (t.rec) {
      Object.assign(t.rec, { prompt: t.prompt, msgId: t.msgId });
      const sc = this.store.get(sessionId);
      if (sc) this.store.put(sc);
    }
  }

  // ---------- taking them ----------

  private async record(sessionId: string, root: string): Promise<SessionCheckpoints> {
    const sc = this.store.get(sessionId);
    if (sc && sc.root === root) return sc;
    // The folder is in another repo now: the old repo's refs go, and the list starts afresh.
    if (sc?.items.length) {
      const old = sc.root;
      await this.shared(old, () => updateRefs(old, {}, sc.items.map((c) => refName(sessionId, c.n)))).catch((e) => this.o.log(`${sessionId}: couldn't remove the checkpoints in ${old}: ${(e as Error).message}`));
    }
    return { sessionId, root, next: sc?.next ?? 1, items: [] };
  }

  private async begin(sessionId: string, path: string, t: Turn) {
    const root = await repoRoot(path).catch(() => undefined);
    if (!root) return;
    const sc = await this.record(sessionId, root);
    await this.shared(root, async () => {
      const snapAt = this.now();
      const snap = await snapshot(root, this.tmp, this.keptOf(sessionId));
      t.tipAt = this.now();
      const late = this.now() - t.at > LATE_MS;
      const before = await commitTree(root, snap.tree, "Tether checkpoint");
      const last = sc.items.at(-1);
      if (last?.open) await this.close(root, sessionId, last, snap.tree);
      const rec: Checkpoint = {
        id: String(sc.next),
        n: sc.next,
        kind: "turn",
        at: t.at,
        snapAt,
        before,
        open: true,
        ...(late ? { late: true as const } : {}),
        ...(snap.left ? { left: snap.left, leftCount: snap.leftCount } : {}),
        ...(snap.noUntracked ? { noUntracked: true as const } : {}),
        ...(t.prompt ? { prompt: t.prompt } : {}),
        ...(t.msgId ? { msgId: t.msgId } : {}),
      };
      sc.items.push(rec);
      sc.next++;
      const drop = this.prune(sc);
      await updateRefs(root, { [refName(sessionId, rec.n)]: before }, drop);
      t.rec = rec;
      this.store.put(sc);
    });
  }

  private async finish(sessionId: string, t: Turn) {
    const rec = t.rec;
    const sc = this.store.get(sessionId);
    if (!rec || !sc || !rec.open) return;
    await this.shared(sc.root, async () => {
      await this.settleLast(sc.root, rec);
      const snap = await snapshot(sc.root, this.tmp, this.keptOf(sessionId));
      const last = rec.points?.at(-1);
      // Something else changed files after the last call: a gap before the turn's end (counted, not listed).
      if (last?.after && last.point === "before") {
        const afterTree = await treeOf(sc.root, last.after);
        if (afterTree && afterTree !== snap.tree) rec.gapAfter = await changedFiles(sc.root, afterTree, snap.tree);
      }
      await this.close(sc.root, sessionId, rec, snap.tree);
      this.store.put(sc);
    });
  }

  /** Gives an open checkpoint its after snapshot: a child of its newest point (its before, with no steps). */
  private async close(root: string, sessionId: string, rec: Checkpoint, tree: string) {
    const beforeTree = await treeOf(root, rec.before);
    rec.after = await this.point(root, rec, tree);
    rec.files = beforeTree ? (beforeTree === tree ? 0 : await changedFiles(root, beforeTree, tree)) : undefined;
    rec.endedAt = this.now();
    delete rec.open;
    delete rec.tip;
    delete rec.tipLeft;
    await updateRefs(root, { [refName(sessionId, rec.n)]: rec.after });
  }

  /** `tree` as the turn's next point: a commit on its newest one, or that one when nothing changed. Moves the tip. */
  private async point(root: string, rec: Checkpoint, tree: string): Promise<string> {
    const tip = rec.tip ?? rec.before;
    if ((await treeOf(root, tip)) === tree) return tip;
    rec.tip = await commitTree(root, tree, "Tether checkpoint", tip);
    return rec.tip;
  }

  // ---------- steps ----------

  /**
   * A call is about to run (the core's tool gate, awaited up to STEP_WAIT_MS): a point before it,
   * when it may change files and the session's turn is open.
   */
  beforeTool(c: GateCall): Promise<void> {
    if (!stepWanted(c)) return Promise.resolve();
    const t = this.turns.get(c.sessionId);
    if (!t) return Promise.resolve();
    // Calls at the same time (parallel calls, subagents', one after a background command): none of
    // their points is clean, as with Codex's (decision 9). Told here, as the gates come, not in the queue.
    const f: InFlight = { overlapped: t.inflight.size > 0 || !!t.background };
    for (const o of t.inflight.values()) this.overlaps(c.sessionId, o);
    t.inflight.set(callKey(c), f);
    return this.serial(`s:${c.sessionId}`, () => this.stepBefore(c, t, f)).catch((e) => this.o.log(`${c.sessionId}: no point before ${c.name}: ${(e as Error).message}`));
  }

  /** A call ended: a point after a command or unknown tool, or (Codex, afterOnly) the call's step itself. Queued, never awaited. */
  afterTool(c: GateEnd) {
    if (!stepWanted(c)) return;
    const t = this.turns.get(c.sessionId);
    if (!t) return;
    if (!c.afterOnly) {
      t.inflight.delete(callKey(c));
      // Its writes go on after it ends: every later call overlaps it, and it them.
      if (backgrounded(c)) t.background = true;
    }
    if (!c.afterOnly && !opaque(c.kind)) return;
    this.serial(`s:${c.sessionId}`, () => (c.afterOnly ? this.stepAfterOnly(c, t) : this.stepAfter(c, t, backgrounded(c)))).catch((e) => this.o.log(`${c.sessionId}: no point after ${c.name}: ${(e as Error).message}`));
  }

  /**
   * A call's tool card says it ended (done, failed, denied): it isn't running any more, whether or
   * not an after gate came (OpenCode has none for a call that failed or was denied; Claude Code none
   * for a denied one). Its point after, if any, is the after gate's.
   */
  toolEnded(sessionId: string, toolId: string) {
    const t = this.turns.get(this.rootId(sessionId));
    t?.inflight.delete(toolId);
  }

  /** A running call another one started beside: it overlaps, and so does its step once it has one. */
  private overlaps(sessionId: string, f: InFlight) {
    if (f.overlapped && (!f.step || f.step.overlap)) return;
    f.overlapped = true;
    if (!f.step) return;
    f.step.overlap = true;
    // Its step is taken already: kept so.
    this.serial(`s:${sessionId}`, async () => {
      const sc = this.store.get(sessionId);
      if (sc) this.store.put(sc);
    }).catch(() => {});
  }

  /** Past the turn's budget for points: none more (the turn says so). */
  private overBudget(sc: SessionCheckpoints, rec: Checkpoint, t: Turn): boolean {
    if (t.spent < (this.o.stepBudgetMs ?? STEP_BUDGET_MS)) return false;
    if (!rec.stepsBudget) (rec.stepsBudget = true), this.store.put(sc);
    return true;
  }

  /** The turn's open checkpoint, if this turn has one and it's still the session's. */
  private openRec(sessionId: string, t: Turn): { sc: SessionCheckpoints; rec: Checkpoint } | undefined {
    const rec = t.rec;
    const sc = this.store.get(sessionId);
    if (!rec?.open || !sc || !sc.items.includes(rec)) return undefined;
    return { sc, rec };
  }

  /**
   * The working tree as the turn's next point: just the call's files on the newest point when it
   * names them all inside the repo (targeted), else all of it. `outside`: it named a path outside
   * the repo (nothing of it to take).
   */
  /**
   * A targeted step's after, taken as the next point is (or the turn ends): its paths again, on
   * the newest point. Cheap, and it makes the step's diff its own files only, and anything else
   * changed meanwhile a gap before the next.
   */
  private async settleLast(root: string, rec: Checkpoint) {
    const last = rec.points?.at(-1);
    if (!last?.targeted || last.after || last.point !== "before" || !last.paths) return;
    const tipTree = await treeOf(root, rec.tip ?? rec.before);
    const got = tipTree ? (last.paths.length ? await snapshotPaths(root, this.tmp, tipTree, last.paths) : { tree: tipTree, taken: [], omitted: [] }) : undefined;
    if (!got) return;
    last.after = await this.point(root, rec, got.tree);
    // The tip is this tree now: what it left out goes with it to the points taken on it.
    rec.tipLeft = leftAfter(rec.tipLeft ?? leftOf(rec), got);
  }

  private async take(sessionId: string, root: string, rec: Checkpoint, c: GateCall): Promise<{ tree: string; left: LeftOut; targeted?: true; outside?: true; full?: true; paths?: string[] }> {
    const named = namedPaths(c);
    const inRepo = named?.map((p) => repoPath(root, c.cwd, p));
    const outside = inRepo?.some((p) => p === undefined) ? (true as const) : undefined;
    const paths = inRepo?.filter((p): p is string => !!p);
    if (paths) {
      const tipTree = await treeOf(root, rec.tip ?? rec.before);
      const got = tipTree ? (paths.length ? await snapshotPaths(root, this.tmp, tipTree, paths) : { tree: tipTree, taken: [], omitted: [] }) : undefined;
      if (got) {
        // A file the call names that couldn't be taken (too big, unreadable, and not on the point
        // before): left out, so a restore to this point leaves it alone, never removes it.
        const left = leftAfter(rec.tipLeft ?? leftOf(rec), got);
        rec.tipLeft = left;
        return { tree: got.tree, left, targeted: true, paths, ...(outside ? { outside } : {}) };
      }
    }
    const snap = await snapshot(root, this.tmp, this.keptOf(sessionId));
    rec.tipLeft = leftOf(snap);
    return { tree: snap.tree, left: leftOf(snap), full: true, ...(outside ? { outside } : {}) };
  }

  private label(root: string, c: GateCall): string {
    if (c.kind === "shell") {
      const cmd = commandOf(c.input);
      if (cmd) return clip(cmd);
    }
    const named = namedPaths(c);
    if (named?.length) return clip(named.map((p) => repoPath(root, c.cwd, p) ?? p).join(", "));
    return clip(c.name);
  }

  private async stepBefore(c: GateCall, t: Turn, f?: InFlight) {
    const open = this.openRec(c.sessionId, t);
    if (!open) return;
    const { sc, rec } = open;
    const points = (rec.points ??= []);
    if (points.length >= (this.o.stepsPerTurn ?? STEPS_PER_TURN)) {
      if (!rec.stepsCut) (rec.stepsCut = true), this.store.put(sc);
      return;
    }
    if (this.overBudget(sc, rec, t)) return;
    // When the call asked to run (OpenCode's plugin says; else when the gate came).
    const asked = Math.min(c.at, c.startedAt ?? c.at);
    await this.shared(sc.root, async () => {
      const start = this.now();
      try {
        const prev = points.at(-1);
        await this.settleLast(sc.root, rec);
        // Started after the call's wait was over: the call runs already, so no point is taken (it
        // couldn't be clean); the step reuses the point before, marked late.
        const tooLate = start - asked > STEP_WAIT_MS;
        const got = tooLate ? undefined : await this.take(c.sessionId, sc.root, rec, c);
        const before = got ? await this.point(sc.root, rec, got.tree) : (rec.tip ?? rec.before);
        const done = this.now();
        t.tipAt = done;
        // A command's after, then a full point that differs from it: something else changed files between.
        let gap: number | undefined;
        if (got?.full && prev?.after) {
          const afterTree = await treeOf(sc.root, prev.after);
          if (afterTree && afterTree !== got.tree) gap = await changedFiles(sc.root, afterTree, got.tree);
        }
        const k = points.length + 1;
        const step: Step = {
          id: `${rec.id}.${k}`,
          k,
          ...(c.toolId ? { toolId: c.toolId } : {}),
          ...(c.childSessionId ? { sessionId: c.childSessionId } : {}),
          name: c.name,
          kind: c.kind,
          label: this.label(sc.root, c),
          at: asked,
          point: "before",
          before,
          ...(got ? got.left : (rec.tipLeft ?? leftOf(rec))),
          ...(tooLate || done - asked > STEP_WAIT_MS ? { late: true as const } : {}),
          ...(got?.targeted ? { targeted: true as const, paths: got.paths } : {}),
          ...(got?.outside ? { outside: true as const } : {}),
          ...(gap ? { gapBefore: gap } : {}),
          ...(f?.overlapped ? { overlap: true as const } : {}),
        };
        points.push(step);
        if (f) f.step = step;
        await updateRefs(sc.root, { [refName(c.sessionId, rec.n)]: rec.tip ?? rec.before });
        await this.thin(sc);
        this.store.put(sc);
      } finally {
        t.spent += this.now() - start;
      }
    });
  }

  /**
   * After a command or unknown tool: what it left, on its step (the newest one for this call). A
   * command left running in the background (`background`) overlaps every later call: its step too.
   */
  private async stepAfter(c: GateEnd, t: Turn, background?: boolean) {
    const open = this.openRec(c.sessionId, t);
    if (!open) return;
    const { sc, rec } = open;
    const step = [...(rec.points ?? [])].reverse().find((s) => (c.toolId ? s.toolId === c.toolId : s.name === c.name) && !s.after);
    if (!step) return;
    if (background) step.overlap = true;
    // Past the budget: no after (its diff then runs to the turn's end).
    if (this.overBudget(sc, rec, t)) return void this.store.put(sc);
    await this.shared(sc.root, async () => {
      const start = this.now();
      try {
        const snap = await snapshot(sc.root, this.tmp, this.keptOf(c.sessionId));
        rec.tipLeft = leftOf(snap);
        step.after = await this.point(sc.root, rec, snap.tree);
        t.tipAt = this.now();
        await updateRefs(sc.root, { [refName(c.sessionId, rec.n)]: rec.tip ?? rec.before });
        this.store.put(sc);
      } finally {
        t.spent += this.now() - start;
      }
    });
  }

  /**
   * Codex (decision 9): no point before its calls, only after. The call's step is the newest point
   * (the turn's before, or the last call's after: `afterPrevious`) to a point taken now; late when
   * that newest point was done after this call had started (parallel calls: it may hold this one's
   * first writes). It overlaps, and offers no step restore, when it's late, or when the harness saw
   * this call or the one before it overlap another call.
   */
  private async stepAfterOnly(c: GateEnd, t: Turn) {
    const open = this.openRec(c.sessionId, t);
    if (!open) return;
    const { sc, rec } = open;
    const points = (rec.points ??= []);
    if (points.length >= (this.o.stepsPerTurn ?? STEPS_PER_TURN)) {
      if (!rec.stepsCut) (rec.stepsCut = true), this.store.put(sc);
      return;
    }
    if (this.overBudget(sc, rec, t)) return;
    await this.shared(sc.root, async () => {
      const start = this.now();
      try {
        const before = rec.tip ?? rec.before;
        const left = rec.tipLeft ?? leftOf(rec);
        const late = c.startedAt !== undefined && t.tipAt !== undefined && t.tipAt > c.startedAt;
        const prev = points.at(-1);
        const overlap = late || !!c.overlap || !!prev?.overlapSelf;
        const got = await this.take(c.sessionId, sc.root, rec, c);
        const after = await this.point(sc.root, rec, got.tree);
        t.tipAt = this.now();
        const k = points.length + 1;
        points.push({
          id: `${rec.id}.${k}`,
          k,
          ...(c.toolId ? { toolId: c.toolId } : {}),
          ...(c.childSessionId ? { sessionId: c.childSessionId } : {}),
          name: c.name,
          kind: c.kind,
          label: this.label(sc.root, c),
          at: c.startedAt ?? c.at,
          point: "afterPrevious",
          before,
          after,
          ...left,
          ...(late ? { late: true as const } : {}),
          ...(overlap ? { overlap: true as const } : {}),
          ...(c.overlap ? { overlapSelf: true as const } : {}),
          ...(got.targeted ? { targeted: true as const } : {}),
          ...(got.outside ? { outside: true as const } : {}),
        });
        await updateRefs(sc.root, { [refName(c.sessionId, rec.n)]: rec.tip ?? rec.before });
        await this.thin(sc);
        this.store.put(sc);
      } finally {
        t.spent += this.now() - start;
      }
    });
  }

  /**
   * Past STEPS_PER_SESSION points, the oldest closed turns lose theirs: the turn's after becomes a
   * child of its before again, the ref moves to it, and the dropped points are left to git's gc.
   */
  private async thin(sc: SessionCheckpoints) {
    let total = sc.items.reduce((n, c) => n + (c.points?.length ?? 0), 0);
    for (const c of sc.items) {
      if (total <= (this.o.stepsPerSession ?? STEPS_PER_SESSION)) return;
      if (c.open || !c.points?.length || !c.after) continue;
      const afterTree = await treeOf(sc.root, c.after);
      const beforeTree = await treeOf(sc.root, c.before);
      if (!afterTree || !beforeTree) continue;
      c.after = afterTree === beforeTree ? c.before : await commitTree(sc.root, afterTree, "Tether checkpoint", c.before);
      total -= c.points.length;
      delete c.points;
      delete c.stepsCut;
      await updateRefs(sc.root, { [refName(sc.sessionId, c.n)]: c.after });
    }
  }

  /** Where a step's diff ends: its after, the next point, the turn's after, or (undefined) the working tree. */
  private stepEnd(rec: Checkpoint, step: Step): string | undefined {
    if (step.after) return step.after;
    const next = rec.points?.[step.k];
    return next?.before ?? rec.after;
  }

  /** Drops what's past the newest CHECKPOINTS_MAX or older than CHECKPOINT_TTL_MS: the refs to delete. */
  private prune(sc: SessionCheckpoints): string[] {
    const cutoff = this.now() - CHECKPOINT_TTL_MS;
    const keep = sc.items.filter((c) => c.at >= cutoff).slice(-CHECKPOINTS_MAX);
    const kept = new Set(keep);
    const drop = sc.items.filter((c) => !kept.has(c)).map((c) => refName(sc.sessionId, c.n));
    sc.items = keep;
    return drop;
  }

  /** The TTL prune for every session on disk (at start). */
  async pruneAll() {
    for (const id of this.store.sessions()) {
      await this.serial(`s:${id}`, async () => {
        const sc = this.store.get(id);
        if (!sc) return;
        const drop = this.prune(sc);
        if (!drop.length) return;
        await this.shared(sc.root, () => updateRefs(sc.root, {}, drop)).catch(() => {});
        this.store.put(sc);
      });
    }
  }

  // ---------- ops ----------

  async list(sessionId: string): Promise<CheckpointList> {
    const look = await this.o.open(sessionId);
    const root = await repoRoot(look.summary.projectPath);
    if (!root) return { state: "notRepo", checkpoints: [], others: [] };
    await this.settled(sessionId);
    const sc = this.store.get(sessionId);
    const items = sc?.root === root ? sc.items : [];
    const others = this.others(sessionId, root);
    const blocked = blockedWhy(look, others.map((s) => ({ s, look: this.o.look(s.id) })));
    return { state: "ok", root, checkpoints: items.map(info).reverse(), others, ...(blocked ? { blocked } : {}) };
  }

  /** A turn's steps, in order, each with the files it changed (a running turn's last: up to now). */
  async steps(sessionId: string, checkpointId: string): Promise<{ steps: CheckpointStep[] }> {
    const look = await this.o.open(sessionId);
    const root = await repoRoot(look.summary.projectPath);
    if (!root) return { steps: [] };
    await this.settled(sessionId);
    const sc = this.store.get(sessionId);
    const rec = sc?.root === root ? sc.items.find((c) => c.id === checkpointId) : undefined;
    if (!sc || !rec?.points?.length) return { steps: [] };
    let now: Promise<string> | undefined;
    let changed = false;
    const out: CheckpointStep[] = [];
    for (const st of rec.points) {
      let files = st.files;
      if (files === undefined) {
        const end = this.stepEnd(rec, st);
        // Outside the repo's lock: only a look (as the turn's diff).
        const to = end ? await treeOf(root, end) : await (now ??= snapshot(root, this.tmp).then((x) => x.tree));
        const from = await treeOf(root, st.before);
        if (from && to) files = from === to ? 0 : await changedFiles(root, from, to);
        // Fixed once its end is: kept.
        if (end && files !== undefined) (st.files = files), (changed = true);
      }
      out.push(stepInfo({ ...st, ...(files !== undefined ? { files } : {}) }));
    }
    if (changed) this.store.put(sc);
    return { steps: out };
  }

  /** The main session a session's calls are recorded on (a subagent's is its root's). */
  private rootId(sessionId: string): string {
    let id = sessionId;
    for (let i = 0; i < 50; i++) {
      const parent = this.o.look(id)?.summary.parentSessionId;
      if (!parent) break;
      id = parent;
    }
    return id;
  }

  /** The step a tool card's call has (newest first), and whether a restore could run now. */
  async toolStep(sessionId: string, toolId: string): Promise<ToolCheckpoint | null> {
    const main = this.rootId(sessionId);
    const child = main === sessionId ? undefined : sessionId;
    await this.settled(main);
    const sc = this.store.get(main);
    if (!sc) return null;
    for (let i = sc.items.length - 1; i >= 0; i--) {
      const rec = sc.items[i]!;
      const st = rec.points?.find((p) => p.toolId === toolId && p.sessionId === child);
      if (!st) continue;
      const look = this.o.look(main) ?? (await this.o.open(main));
      const blocked = blockedWhy(look, this.others(main, sc.root).map((s) => ({ s, look: this.o.look(s.id) })));
      return { checkpointId: rec.id, step: stepInfo(st), ...(blocked ? { blocked } : {}) };
    }
    return null;
  }

  /** The newest restore's note, until a message tells the agent (decision 8). */
  restoreNote(sessionId: string): RestoreNote | undefined {
    return this.store.get(sessionId)?.note;
  }

  /** The note, taken: the message that tells the agent went (core/sendNotes.ts). `checkpointId`: only that restore's (a newer one stays). */
  takeRestoreNote(sessionId: string, checkpointId?: string): RestoreNote | undefined {
    const sc = this.store.get(sessionId);
    const note = sc?.note;
    if (sc && note && (checkpointId === undefined || note.checkpointId === checkpointId)) {
      delete sc.note;
      this.store.put(sc);
      return note;
    }
    // The message that carried it went through a handover (a carry, a fallback hop), which moved the
    // note on with the session (continued): taken there, if it's still that restore's.
    const to = checkpointId !== undefined ? this.notesMoved.get(sessionId) : undefined;
    if (to) {
      this.notesMoved.delete(sessionId);
      return this.takeRestoreNote(to, checkpointId);
    }
    return note;
  }

  /** Where a session's note went (continued), until a message that carried it is marked sent. */
  private notesMoved = new Map<string, string>();

  /**
   * The session went on under another id (a source change's carry, a renewed thread, a move): a note
   * not yet sent goes with it, so the person's next message, which goes there now, tells the agent.
   * The checkpoints themselves stay with the old id.
   */
  continued(from: string, to: string) {
    if (from === to) return;
    const sc = this.store.get(from);
    const note = sc?.note;
    if (!sc || !note) return;
    const there = this.store.get(to) ?? { sessionId: to, root: sc.root, next: 1, items: [] };
    // A newer restore of its own there wins.
    if (!there.note || there.note.at < note.at) there.note = note;
    this.store.put(there);
    delete sc.note;
    this.store.put(sc);
    this.notesMoved.set(from, to);
  }

  /** The restore note as the line in front of the person's next message, taken once that went. */
  sendNote(sessionId: string): { line: string; sent(): void } | undefined {
    const note = this.restoreNote(sessionId);
    if (!note) return undefined;
    return { line: restoreNoteLine(note), sent: () => void this.takeRestoreNote(sessionId, note.checkpointId) };
  }

  /** Why a commit in `root` can't run now (commitBlockedWhy), from this session and the repo's others. */
  commitBlocked(sessionId: string, look: SessionLook, root: string): string | undefined {
    return commitBlockedWhy(this.o.look(sessionId) ?? look, this.others(sessionId, root).map((s) => ({ s, look: this.o.look(s.id) })));
  }

  /** Live sessions besides this one whose folder is in the repo or holds it (their agents can edit it; real paths). */
  private others(sessionId: string, root: string): OtherSession[] {
    const r = real(root);
    return this.o
      .list()
      .filter((s) => s.id !== sessionId && !s.parentSessionId && (s.mode !== "stored" || s.status !== "idle") && (inside(r, real(s.projectPath)) || inside(real(s.projectPath), r)))
      .map((s) => ({ id: s.id, title: s.title, status: s.status }));
  }

  /** What a checkpoint changed: before → after, or → the working tree while it's open. `step`: one step's (its point → the next). */
  async diff(sessionId: string, id: string | undefined, step?: string): Promise<GitDiff> {
    const look = await this.o.open(sessionId);
    const root = await repoRoot(look.summary.projectPath);
    const none = { scope: "turn" as const, files: [], added: 0, removed: 0 };
    if (!root) return { ...none, state: "notRepo" };
    await this.settled(sessionId);
    const branch = await currentBranch(root);
    const where = { root, ...(branch ? { branch } : {}) };
    const sc = this.store.get(sessionId);
    const rec = sc?.root === root ? (id ? sc.items.find((c) => c.id === id) : sc.items.at(-1)) : undefined;
    if (!rec || !(await treeOf(root, rec.before))) return { ...none, ...where, state: "noBase" };
    if (step !== undefined) {
      const st = rec.points?.find((p) => p.id === step);
      if (!st || !(await treeOf(root, st.before))) return { ...none, ...where, checkpoint: rec.id, state: "noBase" };
      const end = this.stepEnd(rec, st);
      const to = end ?? (await snapshot(root, this.tmp)).tree;
      const what = st.after ? "after" : end ? (rec.points?.[st.k] ? "next step" : "turn's end") : "now";
      return { scope: "turn", state: "ok", ...where, checkpoint: rec.id, base: `turn ${rec.n} · step ${st.k}: ${st.point === "afterPrevious" ? "after the previous step" : "before"} → ${what}`, ...(await diffRange(root, st.before, { to })) };
    }
    // Outside the repo's lock: only a look, it never waits behind (or delays) a turn's snapshot.
    const to = rec.after ?? (await snapshot(root, this.tmp)).tree;
    return { scope: "turn", state: "ok", ...where, checkpoint: rec.id, base: `${rec.kind === "turn" ? `turn ${rec.n}` : "restore"}: before → ${rec.after ? "after" : "now"}`, ...(await diffRange(root, rec.before, { to })) };
  }

  /**
   * What a restore to a step puts back: only the files the agent's own calls changed from that step
   * on (each step's point to its end, then each later turn and restore, before to after), each as it
   * was just before the first of them changed it; every other file (the person's edits, before the
   * step or since) stays as it is now. Where a step can't say what its call changed (it overlapped
   * others, or was late) or calls had no point (past the turn's cap or budget), from there to the
   * turn's end counts whole. The undo keeps every file the restore touches, as with a turn's.
   */
  private async stepTarget(root: string, sc: SessionCheckpoints, rec: Checkpoint, step: Step, stepTree: string): Promise<{ snap: Snap; only: Set<string> }> {
    const points = rec.points ?? [];
    const spans: { from: string; to?: string; left: LeftOut; raw?: string[] }[] = [];
    let rest = false;
    for (const st of points.slice(step.k - 1)) {
      if (st !== step && (st.overlap || st.late)) {
        spans.push({ from: st.before, to: rec.after, left: leftOf(st) });
        rest = true;
        break;
      }
      spans.push({ from: st.before, to: this.stepEnd(rec, st), left: leftOf(st) });
    }
    const last = points.at(-1);
    if (!rest && last && (rec.stepsCut || rec.stepsBudget)) {
      const end = this.stepEnd(rec, last);
      if (end) spans.push({ from: end, to: rec.after, left: rec.tipLeft ?? leftOf(rec) });
    }
    for (const c of sc.items.slice(sc.items.indexOf(rec) + 1)) spans.push({ from: c.before, to: c.after, left: leftOf(c), ...(c.raw ? { raw: c.raw } : {}) });
    // Which span first changed each path (an open one runs to the files now).
    let now: Promise<string> | undefined;
    const first = new Map<string, number>();
    const trees: (string | undefined)[] = [];
    for (const [i, sp] of spans.entries()) {
      const a = (trees[i] = await treeOf(root, sp.from));
      const b = sp.to ? await treeOf(root, sp.to) : await (now ??= snapshot(root, this.tmp).then((x) => x.tree));
      if (!a || !b) throw new Error("That checkpoint is gone.");
      if (a !== b) for (const p of await changedPaths(root, a, b)) if (!first.has(p)) first.set(p, i);
    }
    // Files that came after the step but were too big (or unreadable) to take: no diff shows them, the
    // later points' left-out lists do. Put back as at the step (gone, if it didn't have them; the undo keeps them).
    const atStep = new Set(step.left ?? []);
    for (const sp of spans.slice(1)) for (const p of sp.left.left ?? []) if (!atStep.has(p) && !first.has(p)) first.set(p, 0);
    // The step's own point, with each path a later span changed first as it was at that span's start.
    const by = new Map<number, string[]>();
    for (const [p, i] of first) if (i > 0) by.set(i, [...(by.get(i) ?? []), p]);
    const tree = await overlayTree(root, this.tmp, stepTree, [...by].map(([i, paths]) => ({ tree: trees[i]!, paths })));
    // A path the point it comes from left out is never removed; past a point's listed ones, no
    // untracked file is (`partial`). Raw paths (a restore's undo) are written as such.
    const used = [0, ...by.keys()].map((i) => spans[i]!);
    const lists = spans.map((sp) => new Set(sp.left.left ?? []));
    const leftAll = [...first].filter(([p, i]) => lists[i]!.has(p)).map(([p]) => p);
    const partial = used.some((u) => u.left.noUntracked || (u.left.leftCount ?? 0) > (u.left.left?.length ?? 0));
    const raw = [...by].flatMap(([i, paths]) => paths.filter((p) => spans[i]!.raw?.includes(p)));
    const snap: Snap = {
      tree,
      ...(leftAll.length || partial ? { left: leftAll.slice(0, LEFT_KEPT), leftCount: leftAll.length + (partial ? 1 : 0) } : {}),
      ...(used.some((u) => u.left.noUntracked) ? { noUntracked: true as const } : {}),
      ...(raw.length ? { raw } : {}),
    };
    return { snap, only: new Set(first.keys()) };
  }

  /** Puts the files back to before checkpoint `id`, after checkpointing them as they are. */
  async restore(sessionId: string, id: string, step?: string): Promise<RestoreResult> {
    const look = await this.o.open(sessionId);
    const root = await repoRoot(look.summary.projectPath);
    if (!root) throw new Error("This folder isn't in a git repository.");
    const blocked = () => blockedWhy(this.o.look(sessionId) ?? look, this.others(sessionId, root).map((s) => ({ s, look: this.o.look(s.id) })));
    const why = blocked();
    if (why) throw new Error(why);
    return this.serial(`s:${sessionId}`, () =>
      this.exclusive(root, async () => {
        const again = blocked();
        if (again) throw new Error(again);
        // Checked and held with no await between: from here what's sent to any session in the repo
        // (stored ones, and ones made meanwhile, too) waits in its queue, and `!` commands and the
        // terminal refuse.
        const release = this.o.holdFolder?.(root, "Restoring files…");
        try {
          return await this.restoring(sessionId, root, id, blocked, step);
        } finally {
          release?.();
        }
      }),
    );
  }

  private async restoring(sessionId: string, root: string, id: string, blocked: () => string | undefined, stepId?: string): Promise<RestoreResult> {
    const sc = this.store.get(sessionId);
    const target = sc?.root === root ? sc.items.find((c) => c.id === id) : undefined;
    const step = stepId === undefined ? undefined : target?.points?.find((p) => p.id === stepId);
    if (stepId !== undefined && !step) throw new Error("That step is gone.");
    // Codex's after-only point that overlapped other calls: it may hold some of this call's writes, or miss others'.
    if (step?.overlap) throw new Error("This step ran alongside other calls, so there's no clean point to restore to. Restore the whole turn instead.");
    // Its snapshot ran past the wait, so the call had begun meanwhile: the point may hold some of its writes.
    if (step?.late) throw new Error("No restore to this step: its snapshot finished after the step began. Restore the whole turn instead.");
    const targetTree = target && (await treeOf(root, step ? step.before : target.before));
    if (!sc || !target || !targetTree) throw new Error("That checkpoint is gone.");
    // A step: only the files the agent's calls changed from it on (stepTarget); a turn: every file.
    const { snap, only } = step ? await this.stepTarget(root, sc, target, step, targetTree) : { snap: snapOf(target, targetTree), only: undefined };
    let rec: Checkpoint | undefined;
    const r = await restoreTo(root, snap, this.tmp, async (u) => {
      // The undo point, saved before any file changes; then a last look that nothing started.
      rec = {
        id: String(sc.next),
        n: sc.next,
        kind: "restore",
        at: this.now(),
        before: await commitTree(root, u.tree, "Tether checkpoint"),
        open: true,
        to: target.id,
        toN: target.n,
        ...(step ? { toStep: step.id, toLabel: step.label, toName: step.name, toPoint: step.point } : {}),
        ...(u.left ? { left: u.left, leftCount: u.leftCount } : {}),
        ...(u.noUntracked ? { noUntracked: true as const } : {}),
        ...(u.raw ? { raw: u.raw } : {}),
      };
      sc.items.push(rec);
      sc.next++;
      await updateRefs(root, { [refName(sessionId, rec.n)]: rec.before }, this.prune(sc));
      this.store.put(sc);
      const why = blocked();
      if (why) {
        sc.items = sc.items.filter((c) => c !== rec);
        await updateRefs(root, {}, [refName(sessionId, rec.n)]).catch(() => {});
        this.store.put(sc);
        throw new Error(why);
      }
    }, { only });
    const done = rec!;
    try {
      if (r.skipped.length) done.skipped = r.skipped.slice(0, 200);
      done.restored = { paths: r.paths.slice(0, RESTORE_NOTE_PATHS), count: r.paths.length };
      await this.close(root, sessionId, done, (await snapshot(root, this.tmp)).tree);
      // For the next message to tell the agent (decision 8): files only, the conversation stays.
      sc.note = {
        checkpointId: done.id,
        at: this.now(),
        ...(target.kind === "restore" ? { undo: true as const } : {}),
        ...(target.kind === "turn" ? { toN: target.n } : target.toN !== undefined ? { toN: target.toN } : {}),
        ...(step ? { toStep: step.id, toLabel: step.label, toName: step.name, toPoint: step.point } : target.kind === "restore" && target.toStep ? { toStep: target.toStep, ...(target.toLabel ? { toLabel: target.toLabel } : {}), ...(target.toName ? { toName: target.toName } : {}), ...(target.toPoint ? { toPoint: target.toPoint } : {}) } : {}),
        paths: done.restored.paths,
        count: done.restored.count,
      };
      this.o.log(`${sessionId}: restored files to before checkpoint ${target.n}${step ? ` step ${step.k}` : ""} (${r.written} written, ${r.removed} removed${r.skipped.length ? `, ${r.skipped.length} left alone` : ""})`);
      return { checkpoint: info(done), written: r.written, removed: r.removed, skipped: r.skipped };
    } finally {
      this.store.put(sc);
    }
  }
}

/** Subscribes checkpoints to the core's turns and messages; registers its ops. */
export function startCheckpoints(ctx: ModuleContext): { checkpoints: Checkpoints; stop: () => void } {
  const c = new Checkpoints({
    dir: join(ctx.dataDir, "checkpoints"),
    look: (id) => ctx.session(id),
    open: (id) => (ctx.session(id) ? Promise.resolve(ctx.session(id)!) : ctx.sessions.open(id)),
    list: () => ctx.sessions.list(),
    holdFolder: ctx.sessions.holdFolder ? (folder, why) => ctx.sessions.holdFolder!(folder, why) : undefined,
    log: ctx.log,
  });
  const offs = [
    ctx.bus.on("turnStarted", ({ sessionId, from }) => c.turnStarted(sessionId, from)),
    ctx.bus.on("turnEnded", ({ sessionId, recovering }) => c.turnEnded(sessionId, recovering)),
    ctx.bus.on("message", ({ sessionId, msg }) => {
      c.message(sessionId, msg);
      // A call's card ended (done, failed, denied): it isn't running beside the next one.
      for (const p of msg.parts) if (p.type === "tool" && p.status !== "running") c.toolEnded(sessionId, p.id);
    }),
    ctx.bus.on("toolCall", ({ sessionId, tool }) => tool.status !== "running" && c.toolEnded(sessionId, tool.id)),
    // Steps: a point before each file-changing call (the core waits for it, capped).
    ...(ctx.gates ? [ctx.gates.onBefore((g) => c.beforeTool(g)), ctx.gates.onAfter((g) => c.afterTool(g))] : []),
    // After a restore, the person's next message tells the agent which files went back (decision 8).
    ...(ctx.sendNotes ? [ctx.sendNotes.on((sessionId) => c.sendNote(sessionId))] : []),
    // A carry (or a renewed thread) goes on under a new id: an unsent note follows it.
    ctx.bus.on("continued", ({ from, to }) => c.continued(from, to)),
  ];
  ctx.ops.register("checkpoints", ({ sessionId }) => c.list(sessionId));
  ctx.ops.register("checkpointSteps", ({ sessionId, checkpointId }) => {
    if (typeof checkpointId !== "string") throw new Error("Which checkpoint?");
    return c.steps(sessionId, checkpointId);
  });
  ctx.ops.register("toolCheckpoint", ({ sessionId, toolId }) => {
    if (typeof toolId !== "string" || !toolId) throw new Error("Which tool call?");
    return c.toolStep(sessionId, toolId);
  });
  ctx.ops.register("restoreCheckpoint", ({ sessionId, checkpointId, step }) => {
    if (typeof checkpointId !== "string") throw new Error("Which checkpoint?");
    if (step !== undefined && typeof step !== "string") throw new Error("Which step?");
    return c.restore(sessionId, checkpointId, step);
  });
  void c.pruneAll().catch((e) => ctx.log(`checkpoints prune: ${(e as Error).message}`));
  return { checkpoints: c, stop: () => offs.forEach((f) => f()) };
}
