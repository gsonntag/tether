// The agent scope (SPEC §10 Changes, This agent): what a session's agent changed in its repo, whoever
// else edits the same folder. Its edits are read from the transcript (subagents' too) and undone,
// newest first, in the file as it is now: what's left is the file without this agent, and the
// difference is the agent's own work, with the line numbers the file has now. Committed or not makes
// no difference.
//
// When an edit can't be found again (it was changed since, it only removed text, or its text is there
// twice) the file is compared with its snapshot from before the first turn that changed it, and
// marked `maybe`: someone else's edits may be in it. So are files that changed during a turn that ran
// commands, since a transcript doesn't say what a command wrote; only those that still differ
// from the default branch, so a pull or checkout doesn't list every file it brought.
//
// Both sides become trees (blobs and a temporary index; the real index is never touched) so the diff
// has the other scopes' caps and parsing.

import { realpathSync } from "node:fs";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DIFF_FILES_MAX, type DiffFile, type GitDiff } from "../../../../shared/gitDiff";
import type { Msg, SessionSummary } from "../../../../shared/transcript";
import type { ModuleContext } from "..";
import type { SessionCheckpoints } from "../checkpoints/store";
import { snapshot } from "../checkpoints/snap";
import { branchBase, changedPaths, currentBranch, diffRange, headOrEmpty, pool, repoRoot } from "./diff";
import { git } from "./run";

/** Past this a file isn't read to find edits in it. */
const TEXT_MAX = 2 * 1024 * 1024;
const OUTSIDE_MAX = 50;
/** A message's time against its turn's: how far off it may be. */
const SLACK_MS = 5000;

export type AgentEdit = { path: string } & ({ kind: "edit"; old: string; new: string; all: boolean } | { kind: "write"; content: string } | { kind: "other" });

/** A session's messages and its subagents' (read from the store), in time order. */
export async function sessionMessages(ctx: ModuleContext, s: SessionSummary): Promise<Msg[]> {
  const own = (await ctx.sessions.messages?.(s.id)) ?? [];
  const a = ctx.sessions.adapters().find((x) => x.id === s.harness);
  if (!a || s.parentSessionId) return [...own];
  const kids = await a.listSubagents(s.nativeId, s.projectPath).catch(() => []);
  const theirs: (readonly Msg[])[] = [];
  await pool(kids, 4, async (k) => void theirs.push(await a.readHistory(k.nativeId, k.projectPath).catch(() => [])));
  return [own, ...theirs].flat().sort((x, y) => x.ts - y.ts);
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** The edits that went through, oldest first, with full paths. */
export function collectEdits(msgs: readonly Msg[], cwd: string): AgentEdit[] {
  const out: AgentEdit[] = [];
  const seen = new Set<string>();
  for (const m of msgs)
    for (const p of m.parts) {
      if (p.type !== "tool" || p.status !== "done" || (p.kind !== "edit" && p.kind !== "write") || seen.has(p.id)) continue;
      seen.add(p.id);
      const i = (p.input ?? {}) as Record<string, any>;
      const main = p.path ?? str(i.path);
      const named = [main, ...(Array.isArray(i.files) ? i.files : [])].filter((x): x is string => typeof x === "string" && !!x);
      const at = (x: string) => (isAbsolute(x) ? x : resolve(cwd, x));
      const got = new Set<string>();
      const edits: any[] = p.kind === "write" ? [] : Array.isArray(i.edits) ? i.edits : [i];
      if (p.kind === "write" && main && typeof i.content === "string") {
        got.add(at(main));
        out.push({ path: at(main), kind: "write", content: i.content });
      }
      for (const e of edits) {
        const path = str(e?.path) ?? (named.length <= 1 || !Array.isArray(i.files) ? main : undefined);
        const o = str(e?.old_string);
        const n = str(e?.new_string);
        if (!path || o === undefined || n === undefined) continue;
        got.add(at(path));
        // Nothing before: the edit made the file (or put text at a place it doesn't name).
        out.push(o === "" ? { path: at(path), kind: "write", content: n } : { path: at(path), kind: "edit", old: o, new: n, all: e.replace_all === true });
      }
      // It says which file but not what it did there.
      for (const x of named) if (!got.has(at(x))) out.push({ path: at(x), kind: "other" });
    }
  return out;
}

/**
 * Undoes one file's edits in its text, newest first. `before` is the text without them; `whole`: an
 * edit replaced the whole file, so what came before that isn't in the transcript; `unplaced`: edits
 * not found again.
 */
export function undoEdits(text: string, edits: AgentEdit[]): { before: string; whole: boolean; placed: number; unplaced: number } {
  let placed = 0;
  let unplaced = 0;
  for (const e of [...edits].reverse()) {
    if (e.kind === "write") {
      if (text.replace(/\n$/, "") === e.content.replace(/\n$/, "")) placed++;
      else unplaced++;
      return { before: text, whole: true, placed, unplaced };
    }
    const at = e.kind === "edit" && e.new && !e.all ? text.indexOf(e.new) : -1;
    if (e.kind !== "edit" || at < 0 || text.indexOf(e.new, at + 1) >= 0) {
      unplaced++;
      continue;
    }
    text = text.slice(0, at) + e.old + text.slice(at + e.new.length);
    placed++;
  }
  return { before: text, whole: false, placed, unplaced };
}

const isText = (b: Buffer) => !b.subarray(0, 8000).includes(0) && Buffer.from(b.toString("utf8")).equals(b);

/** A path with its folder's links followed (the file itself may be gone). */
function settle(p: string): string {
  let dir = dirname(p);
  const rest = [basename(p)];
  while (dir !== dirname(dir)) {
    try {
      return join(realpathSync(dir), ...rest);
    } catch {
      rest.unshift(basename(dir));
      dir = dirname(dir);
    }
  }
  return p;
}

export async function agentDiff(cwd: string, msgs: readonly Msg[], sc: SessionCheckpoints | undefined, tmpDir: string): Promise<GitDiff> {
  const none = { scope: "agent" as const, files: [], added: 0, removed: 0 };
  const top = await repoRoot(cwd);
  if (!top) return { ...none, state: "notRepo" };
  const root = settle(top);
  const branch = await currentBranch(root);
  const where = { root, ...(branch ? { branch } : {}) };

  const byPath = new Map<string, AgentEdit[]>();
  const outside = new Set<string>();
  for (const e of collectEdits(msgs, cwd)) {
    const full = settle(e.path);
    const rel = relative(root, full);
    if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) outside.add(full);
    else if (rel !== ".git" && !rel.startsWith(".git/")) byPath.set(rel, [...(byPath.get(rel) ?? []), e]);
  }

  // ---- what each turn changed, for what the transcript can't say ----
  const { mb } = await branchBase(root);
  const ref = mb || (await headOrEmpty(root));
  /** per path, the snapshot before the first turn that changed it */
  const first = new Map<string, string>();
  /** paths a turn that ran commands changed */
  const ran = new Set<string>();
  const turns = sc?.root === top || sc?.root === root ? sc.items.filter((c) => c.kind === "turn" && (c.open || c.files !== 0)) : [];
  const runs = msgs.filter((m) => m.parts.some((p) => p.type === "tool" && (p.kind === "shell" || p.kind === "other" || p.kind === "task"))).map((m) => m.ts);
  const changed: string[][] = turns.map(() => []);
  let now: Promise<string> | undefined;
  await pool([...turns.keys()], 8, async (k) => {
    const c = turns[k]!;
    try {
      const after = c.after ?? (await (now ??= snapshot(root, tmpDir).then((s) => s.tree)));
      changed[k] = (await git(root, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", c.before, after])).out.split("\0").filter(Boolean);
    } catch {} // its snapshot is gone
  });
  turns.forEach((c, k) => {
    const end = c.endedAt ?? Infinity;
    const cmd = runs.some((t) => t >= c.at - SLACK_MS && t <= end + SLACK_MS);
    for (const p of changed[k]!) {
      if (!first.has(p)) first.set(p, c.before);
      if (cmd) ran.add(p);
    }
  });
  const differs = mb ? await changedPaths(root, mb) : undefined;
  const maybe = [...ran].filter((p) => !byPath.has(p) && (!differs || differs.has(p)));

  // ---- both sides of each file ----
  const paths = [...byPath.keys(), ...maybe].sort();
  const marks = new Map<string, Pick<DiffFile, "by" | "unplaced">>();
  type Side = { mode: string; id: string };
  const sides = new Map<string, { a?: Side; b?: Side }>();
  const text = async (path: string, s: string): Promise<string> => (await git(root, ["hash-object", "-w", "--stdin", `--path=${path}`], { input: s })).out.trim();
  const inTree = async (tree: string, path: string): Promise<Side | undefined> => {
    const m = (await git(root, ["ls-tree", "-z", tree, "--", `:(literal)${path}`])).out.match(/^(\d+) blob ([0-9a-f]+)\t/);
    return m ? { mode: m[1]!, id: m[2]! } : undefined;
  };
  await pool(paths.slice(0, DIFF_FILES_MAX), 8, async (path) => {
    try {
      const full = join(root, path);
      const st = await lstat(full).catch(() => undefined);
      if (st && !st.isFile()) return;
      const mode = st && st.mode & 0o111 ? "100755" : "100644";
      const b = st ? { mode, id: (await git(root, ["hash-object", "-w", "--", path])).out.trim() } : undefined;
      const snap = first.get(path);
      const before = () => inTree(snap ?? ref, path);
      const edits = byPath.get(path);
      const buf = st && edits && st.size <= TEXT_MAX ? await readFile(full) : undefined;
      let a: Side | undefined;
      let mark: Pick<DiffFile, "by" | "unplaced"> = { by: "maybe" };
      if (!edits || !buf || !isText(buf)) a = await before();
      else {
        // A file with Windows line ends: the recorded text has plain ones.
        const raw = buf.toString("utf8");
        const crlf = raw.includes("\r\n");
        const u = undoEdits(crlf ? raw.replaceAll("\r\n", "\n") : raw, edits);
        if (u.whole) {
          a = await before();
          if (!u.unplaced && (snap || !a)) mark = { by: "agent" };
        } else if (u.unplaced && (snap || !u.placed)) a = await before();
        else {
          a = { mode, id: await text(path, crlf ? u.before.replaceAll("\n", "\r\n") : u.before) };
          mark = { by: "agent", ...(u.unplaced ? { unplaced: u.unplaced } : {}) };
        }
      }
      if (a?.id === b?.id) return; // nothing left of it
      sides.set(path, { ...(a ? { a } : {}), ...(b ? { b } : {}) });
      marks.set(path, mark);
    } catch {} // gone, or unreadable, meanwhile
  });

  const tmp = await mkdtemp(join(tmpDir, "agent-diff-"));
  try {
    const tree = async (side: "a" | "b") => {
      const env = { GIT_INDEX_FILE: join(tmp, side) };
      const input = [...sides].flatMap(([p, s]) => (s[side] ? [`${s[side].mode} ${s[side].id}\t${p}\0`] : [])).join("");
      await git(root, ["read-tree", "--empty"], { env });
      if (input) await git(root, ["update-index", "-z", "--index-info"], { env, input });
      return (await git(root, ["write-tree"], { env })).out.trim();
    };
    const d = await diffRange(root, await tree("a"), { to: await tree("b") });
    for (const f of d.files) Object.assign(f, marks.get(f.path));
    const more = (d.more ?? 0) + Math.max(0, paths.length - DIFF_FILES_MAX);
    return { ...where, ...d, scope: "agent", state: "ok", base: "before this agent", ...(more ? { more } : {}), ...(outside.size ? { outside: [...outside].slice(0, OUTSIDE_MAX) } : {}) };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
