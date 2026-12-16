// Snapshots and restores for turn checkpoints (SPEC §10 Checkpoints), in git, without touching the
// repo's own index, HEAD, stash or branches:
//
// - snapshot: the working tree as a tree object. A temporary index file (GIT_INDEX_FILE) seeded with
//   a copy of the real index, its mtime kept (its stat cache keeps `add` quick and racy entries stay
//   racy; sparse checkout's skip-worktree entries stay as they are; HEAD's tree when there's no
//   index), `add -A` into it (tracked and untracked files, never ignored ones), `write-tree`. Untracked
//   files over CHECKPOINT_FILE_BYTES_MAX or unreadable are left out and listed (`left`); past the
//   listing cap no untracked file is taken (`noUntracked`). Blobs and trees land in the object store,
//   as `git add` would put them.
// - commit + ref: `commit-tree` with a fixed identity and date (works without user.name; the same
//   tree and parent give the same commit), `update-ref` under refs/tether/checkpoints/.
// - restore: a snapshot of the files as they are (the undo), then every path that differs from the
//   target forced into that snapshot exactly as it is on disk (whatever the size, ignore rules or
//   index bits say; gone when it's gone), so the undo puts back byte for byte whatever the restore
//   touches. A path that can't be read into it is left alone, and so are: paths the target left out
//   (or every untracked path, when it took none), files the target's ignore rules ignore, nested
//   repositories and anything in them, a folder in the way of a file, a path under a symlink. Each
//   is reported. Then removals, and writes with `checkout-index` from a temporary index holding the
//   target. The real index and HEAD are never touched.
//
// Filters: `add` runs the clean filters the person's git config defines for paths .gitattributes
// names (git-lfs stores its object and puts the pointer in the snapshot), and checkout-index the
// smudge ones, exactly as `git add` and `git checkout` would. The commands come from config, never
// from the repo's files; the time limit bounds them. Hooks and fsmonitor never run (run.ts).

import { access, chmod, constants, copyFile, lstat, mkdir, open, readlink, rename, rm, rmdir, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join, sep } from "node:path";
import { CHECKPOINT_FILE_BYTES_MAX, RESTORE_TMP_EXCLUDE, RESTORE_TMP_PREFIX, RESTORE_TMP_RE, type Skipped } from "../../../../shared/checkpoints";
import { git, GitError, type GitOpts } from "../git/run";

/** Snapshot steps get longer than reads: `add` hashes every changed file. */
export const SNAP_TIMEOUT_MS = 60_000;
/** Each step of a restore (forcing paths into its undo, writing files): it holds sessions meanwhile. */
const FORCE_TIMEOUT_MS = 60_000;
/** Untracked paths a snapshot may leave out; past it, it takes no untracked file. */
export const LEFT_MAX = 2000;
/** Of those, the ones a checkpoint keeps (with their count): past them, a restore to it removes no untracked file. */
export const LEFT_KEPT = 200;
/** `ls-files --others` output read at most; past it untracked files aren't taken. */
const OTHERS_BYTES_MAX = 16 * 1024 * 1024;

const IDENTITY = {
  GIT_AUTHOR_NAME: "Tether",
  GIT_AUTHOR_EMAIL: "tether@localhost",
  GIT_COMMITTER_NAME: "Tether",
  GIT_COMMITTER_EMAIL: "tether@localhost",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

/** For commands on a temporary index: no split index or maintenance written beside the real one. */
const SAFE = ["-c", "core.splitIndex=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false"];

const ZERO = "0000000000000000000000000000000000000000";

/** Listings that grow with the repo: read whole (up to 1 GB), never taken cut short. */
const WHOLE = 1024 * 1024 * 1024;
async function whole(root: string, args: string[], opts: GitOpts = {}) {
  const r = await git(root, args, { maxBytes: WHOLE, ...opts });
  if (r.cut) throw new GitError("git printed too much.", 0, "");
  return r;
}

// Paths never go on git's command line (an argv limit is soon reached with thousands): stdin only.

/** A snapshot: its tree, and what it didn't take. */
export interface Snap {
  tree: string;
  /** untracked paths left out (too big, unreadable), the first LEFT_KEPT */
  left?: string[];
  /** how many were left out */
  leftCount?: number;
  /** paths held as raw bytes, no filters or line-ending conversion (a restore's undo): written back as such */
  raw?: string[];
  /** no untracked file was taken (too many to list, or `left` past LEFT_MAX) */
  noUntracked?: true;
}

/** A temporary index file in `tmpDir`, removed after `f`. */
async function withIndex<T>(tmpDir: string, f: (env: Record<string, string>, path: string) => Promise<T>): Promise<T> {
  const path = join(tmpDir, `index-${randomBytes(6).toString("hex")}`);
  try {
    return await f({ GIT_INDEX_FILE: path, ...IDENTITY }, path);
  } finally {
    await rm(path, { force: true });
    await rm(`${path}.lock`, { force: true });
  }
}

async function headCommit(root: string): Promise<string | undefined> {
  const r = await git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { ok: [0, 1, 128] });
  return r.code === 0 ? r.out.trim() || undefined : undefined;
}

/** Where the repo's real index is. */
const realIndex = async (root: string) => (await git(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).out.trim();

/** Seeds the temporary index at `path` from the real one (a copy, its mtime kept), or HEAD's tree when there's none. */
async function seedIndex(root: string, env: Record<string, string>, path: string) {
  const real = await realIndex(root);
  try {
    await copyFile(real, path);
    // The real index's own mtime: entries written in the same second as it stay "racy", so a
    // same-size edit right after `git add` is hashed again rather than taken as unchanged.
    const st = await stat(real);
    await utimes(path, st.atime, st.mtime);
    return;
  } catch {}
  await rm(path, { force: true });
  const head = await headCommit(root);
  if (head) await git(root, [...SAFE, "read-tree", head], { env, timeoutMs: SNAP_TIMEOUT_MS });
}

/** Fills the temporary index at `path` with the working tree; what it left out. */
async function snapInto(root: string, env: Record<string, string>, path: string): Promise<Omit<Snap, "tree">> {
  await seedIndex(root, env, path);
  const { added: _, ...rest } = await addAll(root, env);
  return rest;
}

/** `add -A` into a seeded temporary index: what it left out, and the untracked paths it added. */
async function addAll(root: string, env: Record<string, string>): Promise<Omit<Snap, "tree"> & { added: string[] }> {
  const o = { env, timeoutMs: SNAP_TIMEOUT_MS };
  const others = await git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ".", RESTORE_TMP_EXCLUDE], { ...o, maxBytes: OTHERS_BYTES_MAX });
  if (others.cut) {
    await git(root, [...SAFE, "add", "-u", "--ignore-errors", "--", "."], { ...o, ok: [0, 1] });
    return { noUntracked: true, added: [] };
  }
  // Untracked files too big to keep or unreadable: left out, and listed so a restore never removes them.
  const left: string[] = [];
  for (const p of others.out.split("\0").filter(Boolean)) {
    try {
      const st = await lstat(join(root, p));
      if (st.size > CHECKPOINT_FILE_BYTES_MAX || (st.isFile() && !(await access(join(root, p), constants.R_OK).then(() => true, () => false)))) left.push(p);
    } catch {}
  }
  if (left.length > LEFT_MAX) {
    await git(root, [...SAFE, "add", "-u", "--ignore-errors", "--", "."], { ...o, ok: [0, 1] });
    return { noUntracked: true, added: [] };
  }
  const specs = [".", RESTORE_TMP_EXCLUDE, ...left.map((p) => `:(exclude,literal)${p}`)];
  await git(root, [...SAFE, "add", "-A", "--ignore-errors", "--pathspec-from-file=-", "--pathspec-file-nul"], { ...o, ok: [0, 1], input: specs.join("\0") + "\0" });
  const out = new Set(left);
  const added = others.out.split("\0").filter((p) => p && !out.has(p));
  return { ...(left.length ? { left: left.slice(0, LEFT_KEPT), leftCount: left.length } : {}), added };
}

/**
 * A session's own temporary index, kept between the snapshots of its turn so its stat cache stays
 * warm: a file the agent changed is hashed once, not again at every point (a fresh copy of the real
 * index knows nothing of the agent's edits). Before each snapshot it goes back to the real index's
 * set of paths, so what's taken is exactly what a fresh copy would take: the untracked paths the
 * last one added are taken out again (judged afresh: ignored now, too big now), and tracked paths a
 * snapshot dropped because they were gone go back in (still tracked, should they come back). When
 * the real index changes (a commit, `git add`) it's seeded again. One per session, used only on the
 * session's own chain.
 */
export interface KeptIndex {
  path: string;
  root?: string;
  /** the real index (or HEAD) it was seeded from: another one seeds it again */
  seed?: string;
  /** untracked paths the last snapshot added */
  extra: string[];
  /** tracked paths snapshots dropped (gone from disk): their mode and blob, "<mode> <sha>" */
  gone: Map<string, string>;
  /** the last tree it wrote */
  last?: string;
}

/** Past this many paths to put right, a kept index is seeded afresh instead. */
const KEPT_FIX_MAX = 20_000;

/** What the real index (or HEAD, without one) is now: a change means the kept index is stale. */
async function seedMark(root: string): Promise<string> {
  const st = await stat(await realIndex(root)).catch(() => undefined);
  return st ? `i:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : `h:${(await headCommit(root)) ?? ""}`;
}

async function keptSnapshot(root: string, k: KeptIndex): Promise<Snap> {
  const env = { GIT_INDEX_FILE: k.path, ...IDENTITY };
  const o = { env, timeoutMs: SNAP_TIMEOUT_MS };
  const mark = await seedMark(root);
  const there = await stat(k.path).then(() => true, () => false);
  if (!there || k.root !== root || k.seed !== mark || k.extra.length + k.gone.size > KEPT_FIX_MAX) {
    await seedIndex(root, env, k.path);
    Object.assign(k, { root, seed: mark, extra: [], last: undefined });
    k.gone.clear();
  } else {
    if (k.extra.length) await git(root, [...SAFE, "update-index", "--force-remove", "-z", "--stdin"], { ...o, input: k.extra.join("\0") + "\0" });
    if (k.gone.size) await git(root, [...SAFE, "update-index", "-z", "--index-info"], { ...o, input: [...k.gone].map(([p, m]) => `${m}\t${p}`).join("\0") + "\0" });
  }
  const before = new Set(k.extra);
  const { added, ...rest } = await addAll(root, env);
  const tree = (await git(root, [...SAFE, "write-tree"], { env })).out.trim();
  k.extra = added;
  if (k.last && k.last !== tree) {
    for (const c of await treeDiff(root, k.last, tree)) {
      if (!c.gone) k.gone.delete(c.path);
      else if (!before.has(c.path) && c.oldMode && c.oldSha) k.gone.set(c.path, `${c.oldMode} ${c.oldSha}`);
    }
  }
  k.last = tree;
  return { tree, ...rest };
}

/**
 * The working tree of the repo at `root` as a tree. Changes nothing but the object store. `kept`: the
 * session's own index (KeptIndex), else a fresh one, removed after.
 */
export async function snapshot(root: string, tmpDir: string, kept?: KeptIndex): Promise<Snap> {
  if (kept) {
    try {
      return await keptSnapshot(root, kept);
    } catch (e) {
      // Whatever state it was left in: seeded afresh next time.
      kept.seed = undefined;
      throw e;
    }
  }
  return withIndex(tmpDir, async (env, path) => {
    const rest = await snapInto(root, env, path);
    return { tree: (await git(root, [...SAFE, "write-tree"], { env })).out.trim(), ...rest };
  });
}

/** Paths a targeted snapshot takes at most; more, and it's a full one. */
export const TARGET_MAX = 500;

/** A targeted snapshot: its tree, the paths it took afresh, and the ones it left out (`omitted`). */
export interface PathsSnap {
  tree: string;
  /** paths taken afresh (each now as on disk, or gone) */
  taken: string[];
  /**
   * Files there on disk that weren't in `base` and weren't taken (an untracked file over
   * CHECKPOINT_FILE_BYTES_MAX, or unreadable): the tree says nothing of them, so a restore to it
   * must leave them alone (a checkpoint's `left`), never remove them.
   */
  omitted: string[];
}

/**
 * `base` (a tree) with just `paths` (from the repo's root) taken afresh from the working tree: a
 * file or symlink as `git add` would take it, a missing one removed. Only `paths` are hashed, whatever the repo's
 * size. Left as in `base`: a path that's ignored and wasn't in it, an untracked file over
 * CHECKPOINT_FILE_BYTES_MAX or unreadable (listed in `omitted`), a folder, one under a symlink or in
 * a nested repository. Undefined when a path can't be taken this way (a folder): the caller takes a
 * full snapshot instead.
 */
export async function snapshotPaths(root: string, tmpDir: string, base: string, paths: string[]): Promise<PathsSnap | undefined> {
  if (paths.length > TARGET_MAX) return undefined;
  return withIndex(tmpDir, async (env) => {
    const o = { env, timeoutMs: SNAP_TIMEOUT_MS };
    await git(root, [...SAFE, "read-tree", base], o);
    const ok: string[] = [];
    for (const p of [...new Set(paths)]) {
      if (p.includes("\n") || (await whyNot(root, p))) continue;
      const st = await lstat(join(root, p)).catch(() => undefined);
      if (st?.isDirectory()) return undefined;
      ok.push(p);
    }
    if (!ok.length) return { tree: base, taken: [], omitted: [] };
    // Not in `base` and ignored (check-ignore leaves out what the index has): never taken, as `add -A` wouldn't.
    const ign = await git(root, ["check-ignore", "-z", "--stdin"], { ...o, input: ok.join("\0") + "\0", ok: [0, 1] });
    const ignored = new Set(ign.out.split("\0").filter(Boolean));
    const known = new Set((await git(root, ["ls-files", "-z", "--", ...ok.map((p) => `:(literal)${p}`)], o)).out.split("\0").filter(Boolean));
    const take: string[] = [];
    const omitted: string[] = [];
    for (const p of ok) {
      if (ignored.has(p)) continue;
      if (!known.has(p)) {
        const st = await lstat(join(root, p)).catch(() => undefined);
        if (st && (st.size > CHECKPOINT_FILE_BYTES_MAX || (st.isFile() && !(await access(join(root, p), constants.R_OK).then(() => true, () => false))))) {
          omitted.push(p);
          continue;
        }
      }
      take.push(p);
    }
    if (take.length) await git(root, [...SAFE, "update-index", "--add", "--remove", "-z", "--stdin"], { ...o, input: take.join("\0") + "\0" });
    return { tree: (await git(root, [...SAFE, "write-tree"], { env })).out.trim(), taken: take, omitted };
  });
}

/** A commit of `tree` (on `parent`), the same id for the same tree and parent. */
export async function commitTree(root: string, tree: string, message: string, parent?: string): Promise<string> {
  return (await git(root, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message], { env: IDENTITY })).out.trim();
}

/** A commit's tree, or undefined when it's gone. */
export async function treeOf(root: string, commit: string): Promise<string | undefined> {
  const r = await git(root, ["rev-parse", "--verify", "--quiet", `${commit}^{tree}`], { ok: [0, 1, 128] });
  return r.code === 0 ? r.out.trim() || undefined : undefined;
}

/** Sets and deletes refs in one transaction. */
export async function updateRefs(root: string, set: Record<string, string>, del: string[] = []): Promise<void> {
  const lines = [...Object.entries(set).map(([r, c]) => `update ${r} ${c}`), ...del.map((r) => `delete ${r}`)];
  if (lines.length) await git(root, ["update-ref", "--no-deref", "--stdin"], { input: lines.join("\n") + "\n" });
}

/** Files that differ between two trees (nested repositories aside). */
export async function changedFiles(root: string, a: string, b: string): Promise<number> {
  return (await changedPaths(root, a, b)).length;
}

/** The paths of the files that differ between two trees (nested repositories aside). */
export async function changedPaths(root: string, a: string, b: string): Promise<string[]> {
  return (await treeDiff(root, a, b)).filter((c) => !c.gitlink).map((c) => c.path);
}

/**
 * `base` (a tree) with some paths as they are in other trees: each `from` tree's entry for its
 * paths (a file, a symlink), or none where it has none. Changes nothing but the object store.
 */
export async function overlayTree(root: string, tmpDir: string, base: string, from: { tree: string; paths: string[] }[]): Promise<string> {
  const wanted = from.filter((f) => f.paths.length);
  if (!wanted.length) return base;
  return withIndex(tmpDir, async (env) => {
    const o = { env, timeoutMs: SNAP_TIMEOUT_MS };
    await git(root, [...SAFE, "read-tree", base], o);
    const lines: string[] = [];
    for (const f of wanted) {
      const want = new Set(f.paths);
      const had = new Set<string>();
      for (const l of (await whole(root, ["ls-tree", "-r", "-z", "--full-tree", f.tree], { timeoutMs: SNAP_TIMEOUT_MS })).out.split("\0")) {
        const tab = l.indexOf("\t");
        const path = l.slice(tab + 1);
        if (tab < 0 || !want.has(path)) continue;
        const [mode, type, sha] = l.slice(0, tab).split(" ");
        if (type !== "blob") continue;
        lines.push(`${mode} ${sha}\t${path}`);
        had.add(path);
      }
      for (const p of f.paths) if (!had.has(p)) lines.push(`0 ${ZERO}\t${p}`);
    }
    if (lines.length) await git(root, [...SAFE, "update-index", "-z", "--index-info"], { ...o, input: lines.join("\0") + "\0" });
    return (await git(root, [...SAFE, "write-tree"], { env })).out.trim();
  });
}

interface Change {
  path: string;
  /** in `a`, not in `b` */
  gone: boolean;
  /** a nested repository (a gitlink) on either side */
  gitlink: boolean;
  /** in `a`: its mode and object */
  oldMode?: string;
  oldSha?: string;
}

/** `diff-tree -r --raw` between two trees: each path that differs. */
async function treeDiff(root: string, a: string, b: string): Promise<Change[]> {
  const out = (await whole(root, ["diff-tree", "-r", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", a, b], { timeoutMs: SNAP_TIMEOUT_MS })).out.split("\0");
  const list: Change[] = [];
  for (let i = 0; i + 1 < out.length; i += 2) {
    const meta = out[i]!;
    if (!meta.startsWith(":")) {
      i--;
      continue;
    }
    const [oldMode, newMode, oldSha, , st] = meta.slice(1).split(" ");
    list.push({ path: out[i + 1]!, gone: st === "D", gitlink: oldMode === "160000" || newMode === "160000", ...(oldMode && oldMode !== "000000" ? { oldMode, oldSha } : {}) });
  }
  return list;
}

const BAD = (c: string) => c === "" || c === "." || c === ".." || c.toLowerCase() === ".git";

/**
 * Whether `root/p` may be touched: why not, if not. Every folder on the way must be a real folder
 * (or not there yet), never a symlink, a file, or a nested repository.
 */
async function whyNot(root: string, p: string): Promise<Skipped["why"] | undefined> {
  if (p.split("/").some(BAD)) return "outside";
  let at = root;
  for (const c of p.split("/").slice(0, -1)) {
    at = join(at, c);
    try {
      const st = await lstat(at);
      if (st.isSymbolicLink()) return "symlink";
      if (!st.isDirectory()) return "blocked";
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "unreadable";
    }
    if (await lstat(join(at, ".git")).then(() => true, () => false)) return "nested";
  }
  return undefined;
}

/** Removes `root/p` when it's a file or a symlink (never a folder). */
async function unlinkFile(root: string, p: string): Promise<boolean> {
  const abs = join(root, p);
  try {
    if ((await lstat(abs)).isDirectory()) return false;
    await unlink(abs);
    return true;
  } catch {
    return false;
  }
}

/** The folders of removed files that are empty now, deepest first, up to (not) `root`: one rmdir each. */
async function pruneDirs(root: string, removed: string[]) {
  const dirs = new Set<string>();
  for (const p of removed) for (let d = dirname(join(root, p)); d.startsWith(root + sep) && !dirs.has(d); d = dirname(d)) dirs.add(d);
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) await rmdir(d).catch(() => {}); // ENOTEMPTY: kept
}

/** Writes all of `chunk`, however many writes that takes. */
export async function writeAll(fh: { write(b: Uint8Array, off: number, len: number): Promise<{ bytesWritten: number }> }, chunk: Uint8Array) {
  for (let off = 0; off < chunk.length; ) {
    const { bytesWritten } = await fh.write(chunk, off, chunk.length - off);
    if (bytesWritten <= 0) throw new Error("Couldn't write a restored file.");
    off += bytesWritten;
  }
}

/** Removes temporary files an interrupted restore left (regular files named as a restore names them). */
export async function sweepTemp(root: string): Promise<number> {
  const list = (await git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", `:(glob)**/${RESTORE_TMP_PREFIX}*`], { timeoutMs: SNAP_TIMEOUT_MS })).out.split("\0");
  let n = 0;
  for (const p of list) {
    if (!p || !RESTORE_TMP_RE.test(p.slice(p.lastIndexOf("/") + 1)) || (await whyNot(root, p))) continue;
    if (await lstat(join(root, p)).then((st) => st.isFile(), () => false)) n += (await unlink(join(root, p)).then(() => 1, () => 0));
  }
  return n;
}

/** Blobs read per `cat-file --batch` call, at most (bytes). */
const BATCH_BYTES = 64 * 1024 * 1024;
/** A blob bigger than this is never held in memory: `cat-file blob` streams it to its file. */
export const STREAM_BYTES = 16 * 1024 * 1024;

/** Blobs' bytes, by id: one `cat-file --batch` per BATCH_BYTES. */
async function readBlobs(root: string, blobs: { sha: string; size: number }[], each: (sha: string, bytes: Buffer) => Promise<void>) {
  for (let i = 0; i < blobs.length; ) {
    const batch: string[] = [];
    let size = 0;
    while (i < blobs.length && (!batch.length || size + blobs[i]!.size <= BATCH_BYTES)) {
      size += blobs[i]!.size;
      batch.push(blobs[i++]!.sha);
    }
    const out = (await whole(root, ["cat-file", "--batch"], { timeoutMs: FORCE_TIMEOUT_MS, maxBytes: size + batch.length * 100 + WHOLE, input: batch.join("\n") + "\n" })).bytes;
    let at = 0;
    for (const sha of batch) {
      const nl = out.indexOf(10, at);
      const head = out.subarray(at, nl).toString("utf8").split(" ");
      if (head[1] !== "blob") throw new GitError(`A snapshot's file is missing (${sha}).`, 1, "");
      const n = Number(head[2]);
      await each(sha, out.subarray(nl + 1, nl + 1 + n));
      at = nl + 1 + n + 1;
    }
  }
}

/** Writes paths of `tree` as their raw bytes (no smudge filter, no line-ending conversion). */
async function writeRaw(root: string, tree: string, paths: string[]) {
  const want = new Set(paths);
  const entries: { path: string; mode: string; sha: string; size: number }[] = [];
  for (const l of (await whole(root, ["ls-tree", "-r", "-l", "-z", tree], { timeoutMs: FORCE_TIMEOUT_MS })).out.split("\0")) {
    const tab = l.indexOf("\t");
    if (tab < 0 || !want.has(l.slice(tab + 1))) continue;
    const [mode, type, sha, size] = l.slice(0, tab).split(/ +/);
    if (type === "blob") entries.push({ path: l.slice(tab + 1), mode: mode!, sha: sha!, size: Number(size) || 0 });
  }
  // Big files: streamed into a temporary file beside the path, then renamed over it (never through
  // a symlink that's there), with the mode git would give it.
  const fileMode = (m: string) => (m === "100755" ? 0o777 : 0o666) & ~process.umask();
  for (const e of entries.filter((e) => e.size > STREAM_BYTES && e.mode !== "120000")) {
    const abs = join(root, e.path);
    await mkdir(dirname(abs), { recursive: true });
    const tmp = join(dirname(abs), `${RESTORE_TMP_PREFIX}${randomBytes(6).toString("hex")}`);
    const fh = await open(tmp, "wx", fileMode(e.mode));
    try {
      await git(root, ["cat-file", "blob", e.sha], { timeoutMs: FORCE_TIMEOUT_MS, sink: (c) => writeAll(fh, c) });
      await fh.close();
      await chmod(tmp, fileMode(e.mode));
      await rename(tmp, abs);
    } catch (err) {
      await fh.close().catch(() => {});
      await rm(tmp, { force: true });
      throw err;
    }
  }
  const small = entries.filter((e) => e.size <= STREAM_BYTES || e.mode === "120000");
  const bySha = new Map<string, typeof entries>();
  for (const e of small) bySha.set(e.sha, [...(bySha.get(e.sha) ?? []), e]);
  const blobs = [...bySha.values()].map((l) => ({ sha: l[0]!.sha, size: l[0]!.size }));
  await readBlobs(root, blobs, async (sha, blob) => {
    for (const e of bySha.get(sha) ?? []) {
      const abs = join(root, e.path);
      // Never through what's there now (a symlink): it goes, then the file is made afresh.
      await unlink(abs).catch(() => {});
      await mkdir(dirname(abs), { recursive: true });
      if (e.mode === "120000") await symlink(blob.toString("utf8"), abs);
      // As git checks files out: 666 or 777, less the umask.
      else await writeFile(abs, blob, { mode: e.mode === "100755" ? 0o777 : 0o666 });
    }
  });
}

export interface Restored {
  /** the undo: the files as they were, every path the restore touched exactly as it was */
  undo: Snap;
  written: number;
  removed: number;
  /** the paths it wrote or removed */
  paths: string[];
  /** paths it left alone, and why */
  skipped: Skipped[];
}

/**
 * Puts the working tree back to `target` (the real index and HEAD stay as they are). Before any file
 * changes, `undo` gets the snapshot that undoes it; it may throw to call the restore off. `only`:
 * just these paths are put back (a step's restore); every other file stays as it is.
 */
export async function restoreTo(root: string, target: Snap, tmpDir: string, undo: (u: Snap) => Promise<void>, hooks: { afterSnap?: () => Promise<void> | void; only?: Set<string> } = {}): Promise<Restored> {
  const only = hooks.only;
  const mine = (c: { path: string }) => !only || only.has(c.path);
  const skipped = new Map<string, Skipped["why"]>();
  const skip = (path: string, why: Skipped["why"]) => void (skipped.has(path) || skipped.set(path, why));
  await sweepTemp(root);
  const u = await withIndex(tmpDir, async (env, path) => {
    const o = { env, timeoutMs: FORCE_TIMEOUT_MS };
    const rest = await snapInto(root, env, path);
    const first = (await git(root, [...SAFE, "write-tree"], { env })).out.trim();
    await hooks.afterSnap?.();
    // Every path the restore would touch, into the undo exactly as it is on disk now.
    const touched = (await treeDiff(root, first, target.tree)).filter(mine);
    const fileMode = (await git(root, ["config", "--bool", "core.fileMode"], { ok: [0, 1] })).out.trim() !== "false";
    const modes = new Map<string, string>();
    if (!fileMode) {
      const ls = (await whole(root, ["ls-files", "-s", "-z"], o)).out.split("\0");
      for (const l of ls) if (l) modes.set(l.slice(l.indexOf("\t") + 1), l.slice(0, 6));
    }
    const lines: string[] = [];
    const files: { path: string; mode: string }[] = [];
    const links: { path: string; target: string }[] = [];
    for (const c of touched) {
      if (c.gitlink) {
        skip(c.path, "nested");
        continue;
      }
      const why = await whyNot(root, c.path);
      if (why && why !== "symlink" && why !== "blocked") {
        skip(c.path, why);
        continue;
      }
      // Under a symlink or a file: not a path in the working tree, so not in the undo either.
      const st = why ? undefined : await lstat(join(root, c.path)).catch(() => undefined);
      if (!st) lines.push(`0 ${ZERO}\t${c.path}`);
      else if (st.isDirectory()) skip(c.path, "folder");
      else if (st.isSymbolicLink()) links.push({ path: c.path, target: await readlink(join(root, c.path)) });
      else if (!st.isFile() || c.path.includes("\n") || !(await access(join(root, c.path), constants.R_OK).then(() => true, () => false))) skip(c.path, "unreadable");
      else files.push({ path: c.path, mode: fileMode ? (st.mode & 0o111 ? "100755" : "100644") : modes.get(c.path) === "100755" ? "100755" : "100644" });
    }
    // Raw bytes: what's on disk, whatever filters or autocrlf would make of it (written back raw).
    // A symlink's target goes through a file of its own in tmpDir, so all hash in one call.
    const linkFiles = await Promise.all(links.map(async (l, i) => {
      const f = join(tmpDir, `link-${randomBytes(6).toString("hex")}-${i}`);
      await writeFile(f, l.target);
      return f;
    }));
    try {
      const hashed = [...files.map((f) => f.path), ...linkFiles];
      if (hashed.length) {
        const shas = (await whole(root, ["hash-object", "-w", "--no-filters", "--stdin-paths"], { ...o, input: hashed.join("\n") + "\n" })).out.trim().split("\n");
        if (shas.length !== hashed.length) throw new GitError("Couldn't read the files to keep for the undo.", 1, "");
        files.forEach((f, i) => lines.push(`${f.mode} ${shas[i]}\t${f.path}`));
        links.forEach((l, i) => lines.push(`120000 ${shas[files.length + i]}\t${l.path}`));
      }
    } finally {
      await Promise.all(linkFiles.map((f) => rm(f, { force: true })));
    }
    if (lines.length) await git(root, [...SAFE, "update-index", "-z", "--index-info"], { ...o, input: lines.join("\0") + "\0" });
    const tree = (await git(root, [...SAFE, "write-tree"], { env })).out.trim();
    const forced = new Set(touched.map((c) => c.path));
    const left = rest.left?.filter((p) => !forced.has(p) || skipped.has(p));
    const leftCount = (rest.leftCount ?? 0) - ((rest.left?.length ?? 0) - (left?.length ?? 0));
    const raw = [...files.map((f) => f.path), ...links.map((l) => l.path)];
    return { tree, ...(left?.length || leftCount > 0 ? { left: left ?? [], leftCount } : {}), ...(rest.noUntracked ? { noUntracked: true as const } : {}), ...(raw.length ? { raw } : {}) };
  });
  await undo(u);

  const changes = (await treeDiff(root, u.tree, target.tree)).filter((c) => !skipped.has(c.path) && mine(c));
  for (const c of changes) if (c.gitlink) skip(c.path, "nested");
  const targetLeft = new Set(target.left);
  const partial = target.noUntracked || (target.leftCount ?? 0) > (target.left?.length ?? 0);
  const tracked = partial ? new Set((await whole(root, ["ls-files", "-z"])).out.split("\0")) : undefined;
  let gone = changes.filter((c) => c.gone && !c.gitlink).map((c) => c.path);
  gone = gone.filter((p) => {
    if (targetLeft.has(p) || (tracked && !tracked.has(p))) return void skip(p, "notTaken");
    return true;
  });
  const writes = changes.filter((c) => !c.gone && !c.gitlink).map((c) => c.path);
  const rawSet = new Set(target.raw);
  return withIndex(tmpDir, async (env) => {
    const o = { env, timeoutMs: FORCE_TIMEOUT_MS };
    await git(root, [...SAFE, "read-tree", target.tree], o);
    const done: string[] = [];
    const checkout = async (paths: string[]) => {
      const ok: string[] = [];
      for (const p of paths) {
        const why = await whyNot(root, p);
        if (why) {
          skip(p, why);
          continue;
        }
        // A folder where the file goes: left alone (checkout-index would delete what's in it).
        const st = await lstat(join(root, p)).catch(() => undefined);
        if (st?.isDirectory()) skip(p, "folder");
        else ok.push(p);
      }
      const raw = ok.filter((p) => rawSet.has(p));
      const filtered = ok.filter((p) => !rawSet.has(p));
      if (filtered.length) await git(root, [...SAFE, "checkout-index", "-f", "-z", "--stdin"], { ...o, input: filtered.join("\0") + "\0" });
      if (raw.length) await writeRaw(root, target.tree, raw);
      done.push(...ok);
      return ok.length;
    };
    const isIgnoreFile = (p: string) => p === ".gitignore" || p.endsWith("/.gitignore");
    // The target's ignore rules first: a file they ignore was never in its snapshot, so it stays.
    let written = await checkout(writes.filter(isIgnoreFile));
    if (gone.length) {
      const ign = await whole(root, ["check-ignore", "--no-index", "-z", "--stdin"], { input: gone.join("\0") + "\0", ok: [0, 1], timeoutMs: FORCE_TIMEOUT_MS });
      const ignored = new Set(ign.out.split("\0").filter(Boolean));
      gone = gone.filter((p) => (ignored.has(p) ? void skip(p, "ignored") : true));
    }
    const removedPaths: string[] = [];
    for (const p of gone) {
      const why = await whyNot(root, p);
      if (why === "symlink" || why === "blocked") continue; // not there as a path
      if (why) skip(p, why);
      else if (await unlinkFile(root, p)) removedPaths.push(p);
      else if (await lstat(join(root, p)).then((st) => st.isDirectory(), () => false)) skip(p, "folder");
    }
    const removed = removedPaths.length;
    await pruneDirs(root, removedPaths);
    written += await checkout(writes.filter((p) => !isIgnoreFile(p)));
    return { undo: u, written, removed, paths: [...removedPaths, ...done], skipped: [...skipped].map(([path, why]) => ({ path, why })) };
  });
}
