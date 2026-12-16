// Steps (SPEC §10 Checkpoints): a point before each file-changing call, chained under the turn's
// ref, against real temporary repos. Targeted points for calls that name their files, full ones for
// commands (with an after), Codex's after-only points, restore to a step and its undo, the note
// for the agent, thinning, the kept index matching a fresh one, and a timing check on a big repo.

import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Msg, ToolKind } from "../../../../shared/transcript";
import type { SessionLook } from "..";
import type { GateCall } from "../../core/toolGates";
import { Checkpoints, leftAfter, namedPaths, realAncestor, stepWanted } from ".";
import { snapshot, snapshotPaths, type KeptIndex } from "./snap";
import { EventBus } from "../../core/bus";
import type { CoreEvents } from "../../core/events";
import { OpRegistry } from "../../core/ops";
import { ToolGates } from "../../core/toolGates";
import { SendNotes } from "../../core/sendNotes";
import { RESTORE_NOTE_TAG, splitRestoreNote } from "../../../../shared/restoreNote";
import { gitModule } from "../git";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const sh = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString();
};
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "tether-steps-"));
  dirs.push(d);
  return d;
};
function repo() {
  const d = temp();
  sh(d, "init", "-q", "-b", "main");
  writeFileSync(join(d, "a.txt"), "one\n");
  writeFileSync(join(d, "b.txt"), "bee\n");
  writeFileSync(join(d, ".gitignore"), "*.log\n");
  sh(d, "add", ".");
  sh(d, "commit", "-qm", "first");
  return d;
}
const read = (d: string, p: string) => readFileSync(join(d, p), "utf8");
const tree = (d: string, commit: string) => sh(d, "rev-parse", `${commit}^{tree}`).trim();
const show = (d: string, commit: string, p: string) => {
  const r = Bun.spawnSync(["git", "show", `${commit}:${p}`], { cwd: d, env, stdout: "pipe", stderr: "pipe" });
  return r.exitCode === 0 ? r.stdout.toString() : undefined;
};

function setup(folder: string, o: { now?: () => number; stepsPerSession?: number; stepsPerTurn?: number; stepBudgetMs?: number } = {}) {
  const look: SessionLook = { summary: { id: "claude:s1", projectPath: folder, title: "S1", mode: "live", status: "idle" } as never, status: "idle", requests: [], state: { queue: [] } as never, busy: false, background: false };
  const child: SessionLook = { ...look, summary: { ...look.summary, id: "claude:s1/sub", parentSessionId: "claude:s1" } as never };
  const logs: string[] = [];
  const c = new Checkpoints({
    dir: temp(),
    look: (id) => (id === "claude:s1" ? look : id === "claude:s1/sub" ? child : undefined),
    open: async (id) => (id === "claude:s1/sub" ? child : look),
    list: () => [look.summary],
    log: (l) => logs.push(l),
    ...o,
  });
  const S = "claude:s1";
  const start = async (prompt = "do it") => {
    look.status = "running";
    c.turnStarted(S);
    c.message(S, { id: `m${Math.random()}`, role: "user", parts: [{ type: "text", text: prompt }], ts: 0 } as Msg);
    await c.settled(S);
  };
  const end = async () => {
    look.status = "idle";
    c.turnEnded(S);
    await c.settled(S);
  };
  let n = 0;
  const call = (name: string, kind: ToolKind, input: unknown, extra: Partial<GateCall> = {}): GateCall => ({ toolId: `t${++n}`, name, kind, input, sessionId: S, cwd: folder, at: Date.now(), ...extra });
  /** a call through its gates: before (awaited), the work, after */
  const run = async (g: GateCall, work?: () => void) => {
    await c.beforeTool(g);
    work?.();
    c.afterTool({ ...g, ok: true });
    await c.settled(S);
  };
  return { c, look, logs, S, start, end, call, run };
}

test("which calls get a point, and the files a call names", () => {
  for (const [name, kind, want] of [
    ["Edit", "edit", true],
    ["Write", "write", true],
    ["Bash", "shell", true],
    ["mcp__github__create_file", "other", true],
    ["Read", "read", false],
    ["Grep", "search", false],
    ["WebFetch", "fetch", false],
    ["TodoWrite", "todo", false],
    ["Agent", "task", false],
    ["AskUserQuestion", "other", false],
    ["ExitPlanMode", "other", false],
    ["mcp__tether__tether_send", "other", false],
  ] as const) expect([name, stepWanted({ name, kind })]).toEqual([name, want]);
  expect(namedPaths({ name: "Edit", kind: "edit", input: { file_path: "/r/a.ts" } })).toEqual(["/r/a.ts"]);
  expect(namedPaths({ name: "edit", kind: "edit", input: { filePath: "a.ts" } })).toEqual(["a.ts"]);
  expect(namedPaths({ name: "NotebookEdit", kind: "edit", input: { notebook_path: "n.ipynb" } })).toEqual(["n.ipynb"]);
  expect(namedPaths({ name: "apply_patch", kind: "edit", input: { patchText: "*** Begin Patch\n*** Update File: x/a.ts\n@@\n*** Add File: b.ts\n+hi\n*** Update File: c.ts\n*** Move to: d.ts\n*** End Patch" } })).toEqual(["x/a.ts", "b.ts", "c.ts", "d.ts"]);
  // Given by the harness (Codex's fileChange): those win.
  expect(namedPaths({ name: "apply_patch", kind: "edit", input: {}, paths: ["p.ts"] })).toEqual(["p.ts"]);
  expect(namedPaths({ name: "Bash", kind: "shell", input: { command: "echo > f" } })).toBeUndefined();
});

test("points chain under the turn's ref: an edit's point is targeted, a command's full with an after", async () => {
  const d = repo();
  const { c, S, start, end, call, run } = setup(d);
  await start();
  // Changed before the edit, by someone else: a targeted point keeps it as at the point before.
  writeFileSync(join(d, "b.txt"), "BEE\n");
  writeFileSync(join(d, "a.txt"), "one\nby hand\n");
  const edit = call("Edit", "edit", { file_path: join(d, "a.txt") });
  await run(edit, () => writeFileSync(join(d, "a.txt"), "one\nby hand\nedited\n"));
  const bash = call("Bash", "shell", { command: "echo made > made.txt" });
  await run(bash, () => writeFileSync(join(d, "made.txt"), "made\n"));
  // Reads get no point.
  await run(call("Read", "read", { file_path: join(d, "a.txt") }));
  await end();

  const [rec] = (await c.list(S)).checkpoints;
  expect(rec).toMatchObject({ kind: "turn", steps: 2 });
  const { steps } = await c.steps(S, rec!.id);
  expect(steps.map((s) => [s.id, s.k, s.toolId, s.name, s.kind, s.label, !!s.targeted])).toEqual([
    ["1.1", 1, edit.toolId, "Edit", "edit", "a.txt", true],
    ["1.2", 2, bash.toolId, "Bash", "shell", "echo made > made.txt", false],
  ]);
  // The edit's step: a.txt only (b.txt changed before it, outside the call); the command's: made.txt.
  expect(steps.map((s) => s.files)).toEqual([1, 1]);
  const raw = c.store.get(S)!.items[0]!;
  const [p1, p2] = raw.points!;
  expect(show(d, p1!.before, "a.txt")).toBe("one\nby hand\n");
  expect(show(d, p1!.before, "b.txt")).toBe("bee\n");
  // The full point before the command: b.txt as it is now, and the edit.
  expect(show(d, p2!.before, "b.txt")).toBe("BEE\n");
  expect(show(d, p2!.before, "a.txt")).toBe("one\nby hand\nedited\n");
  expect(show(d, p2!.before, "made.txt")).toBeUndefined();
  expect(show(d, p2!.after!, "made.txt")).toBe("made\n");
  // The edit's after (its file again, as the next point was taken): only a.txt changed in it; b.txt
  // changed outside the agent, a gap before the command.
  expect(show(d, p1!.after!, "b.txt")).toBe("bee\n");
  expect(p2!.gapBefore).toBe(1);
  // One ref, one chain: after → p2.after → p2.before → p1.after → p1.before → the turn's before.
  const ref = sh(d, "rev-parse", "refs/tether/checkpoints/claude_3As1/1").trim();
  expect(ref).toBe(raw.after!);
  expect(sh(d, "rev-list", "--first-parent", ref).trim().split("\n")).toEqual([p2!.after!, p2!.before, p1!.after!, p1!.before, raw.before]);
  expect(sh(d, "for-each-ref", "--format=%(refname)", "refs/tether").trim().split("\n")).toEqual(["refs/tether/checkpoints/claude_3As1/1"]);

  // Diffs per step.
  const d1 = await c.diff(S, "1", "1.1");
  expect(d1).toMatchObject({ state: "ok", checkpoint: "1", base: "turn 1 · step 1: before → after" });
  expect(d1.files.map((f) => [f.path, f.status])).toEqual([["a.txt", "modified"]]);
  const d2 = await c.diff(S, "1", "1.2");
  expect(d2.base).toBe("turn 1 · step 2: before → after");
  expect(d2.files.map((f) => [f.path, f.status])).toEqual([["made.txt", "added"]]);
  expect((await c.diff(S, "1", "1.9")).state).toBe("noBase");
  // The real index and HEAD are untouched.
  expect(sh(d, "status", "--porcelain").split("\n").filter(Boolean).sort()).toEqual([" M a.txt", " M b.txt", "?? made.txt"]);
});

test("an unchanged tree adds no commit; a change between calls by someone else is a gap", async () => {
  const d = repo();
  const { c, S, start, end, call, run } = setup(d);
  await start();
  await run(call("Bash", "shell", { command: "true" }));
  await run(call("Bash", "shell", { command: "ls" }));
  writeFileSync(join(d, "b.txt"), "changed between\n");
  await run(call("Bash", "shell", { command: "echo" }));
  await end();
  const rec = c.store.get(S)!.items[0]!;
  const [p1, p2, p3] = rec.points!;
  // Nothing changed: every point is the turn's before.
  expect([p1!.before, p1!.after, p2!.before, p2!.after]).toEqual([rec.before, rec.before, rec.before, rec.before]);
  expect(p3!.before).not.toBe(rec.before);
  expect(p3!.gapBefore).toBe(1);
  expect(p2!.gapBefore).toBeUndefined();
  expect(sh(d, "rev-list", rec.after!).trim().split("\n")).toHaveLength(2);
});

test("no turn, no point; a subagent's calls go on its main session's turn; past the turn's cap, none", async () => {
  const d = repo();
  const { c, S, start, end, call, run } = setup(d, { stepsPerTurn: 2 });
  await run(call("Edit", "edit", { file_path: join(d, "a.txt") }));
  expect(c.store.get(S)).toBeUndefined();
  await start();
  const sub = call("Write", "write", { file_path: join(d, "new.txt") }, { childSessionId: "claude:s1/sub" });
  await run(sub, () => writeFileSync(join(d, "new.txt"), "x\n"));
  await run(call("Edit", "edit", { file_path: "a.txt" }), () => writeFileSync(join(d, "a.txt"), "two\n"));
  await run(call("Edit", "edit", { file_path: "a.txt" }), () => writeFileSync(join(d, "a.txt"), "three\n"));
  await end();
  const [rec] = (await c.list(S)).checkpoints;
  expect(rec).toMatchObject({ steps: 2, stepsCut: true, files: 2 });
  const { steps } = await c.steps(S, rec!.id);
  expect(steps[0]).toMatchObject({ sessionId: "claude:s1/sub", name: "Write", label: "new.txt", targeted: true, point: "before" });
  // The tool card's menu finds it, from the subagent's own session (and not from the main one).
  expect(await c.toolStep("claude:s1/sub", sub.toolId!)).toMatchObject({ checkpointId: rec!.id, step: { id: "1.1", toolId: sub.toolId } });
  expect(await c.toolStep(S, sub.toolId!)).toBeNull();
  expect(await c.toolStep(S, steps[1]!.toolId!)).toMatchObject({ step: { id: "1.2" } });
  expect(await c.toolStep(S, "nope")).toBeNull();
});

test("a path outside the repo is marked, and nothing of it taken; a folder takes a full point", async () => {
  const d = repo();
  const elsewhere = temp();
  const { c, S, start, end, call, run } = setup(d);
  await start();
  await run(call("Write", "write", { file_path: join(elsewhere, "x.txt") }), () => writeFileSync(join(elsewhere, "x.txt"), "x"));
  mkdirSync(join(d, "dir"));
  writeFileSync(join(d, "dir", "f.txt"), "f\n");
  await run(call("Write", "write", { file_path: join(d, "dir") }));
  await end();
  const { steps } = await c.steps(S, "1");
  expect(steps[0]).toMatchObject({ outside: true, targeted: true, label: join(elsewhere, "x.txt") });
  expect(steps[1]!.targeted).toBeUndefined();
  expect(show(d, c.store.get(S)!.items[0]!.points![1]!.before, "dir/f.txt")).toBe("f\n");
});

test("a targeted point takes what add -A would: not an ignored new file, a deleted one removed", async () => {
  const d = repo();
  const base = tree(d, "HEAD");
  writeFileSync(join(d, "noise.log"), "ignored\n");
  writeFileSync(join(d, "new.txt"), "new\n");
  unlinkSync(join(d, "b.txt"));
  writeFileSync(join(d, "a.txt"), "changed\n");
  const got = (await snapshotPaths(d, temp(), base, ["noise.log", "new.txt", "b.txt", "a.txt", "missing.txt"]))!;
  const t = got.tree;
  expect(sh(d, "ls-tree", "-r", "--name-only", t).trim().split("\n").sort()).toEqual([".gitignore", "a.txt", "new.txt"]);
  expect(sh(d, "show", `${t}:a.txt`)).toBe("changed\n");
  expect(got.omitted).toEqual([]);
  // Only those paths: the rest is the base's.
  writeFileSync(join(d, ".gitignore"), "changed\n");
  expect(sh(d, "show", `${(await snapshotPaths(d, temp(), base, ["a.txt"]))!.tree}:.gitignore`)).toBe("*.log\n");
  expect(await snapshotPaths(d, temp(), base, [])).toEqual({ tree: base, taken: [], omitted: [] });
  // The index and HEAD stay.
  expect(sh(d, "diff", "--cached", "--name-only")).toBe("");
});

test("the kept index takes exactly what a fresh one would, across ignores, deletions and commits", async () => {
  const d = repo();
  const k: KeptIndex = { path: join(temp(), "kept"), extra: [], gone: new Map() };
  const tmp = temp();
  const same = async () => expect((await snapshot(d, tmp, k)).tree).toBe((await snapshot(d, tmp)).tree);
  await same();
  writeFileSync(join(d, "a.txt"), "edited\n");
  mkdirSync(join(d, "build"));
  writeFileSync(join(d, "build", "out.txt"), "out\n");
  await same();
  expect(k.extra).toEqual(["build/out.txt"]);
  // Ignored now: it goes, as with a fresh copy of the real index.
  writeFileSync(join(d, ".gitignore"), "*.log\nbuild/\n");
  await same();
  expect(k.extra).toEqual([]);
  // A tracked file deleted, then back while its folder's ignored: still tracked, so taken.
  unlinkSync(join(d, "b.txt"));
  await same();
  expect(k.gone.has("b.txt")).toBe(true);
  writeFileSync(join(d, ".gitignore"), "*.log\nbuild/\nb.txt\n");
  writeFileSync(join(d, "b.txt"), "back\n");
  await same();
  expect(k.gone.has("b.txt")).toBe(false);
  expect(show(d, (await snapshot(d, tmp, k)).tree, "b.txt")).toBe("back\n");
  // A commit changes the real index: seeded afresh.
  const seed = k.seed;
  sh(d, "add", "-A");
  sh(d, "commit", "-qm", "two");
  await same();
  expect(k.seed).not.toBe(seed);
  // A same-size edit right after: hashed again, not taken from the stat cache.
  writeFileSync(join(d, "a.txt"), "EDITED\n");
  await same();
  expect(show(d, (await snapshot(d, tmp, k)).tree, "a.txt")).toBe("EDITED\n");
});

test("restore to before a step, then undo it; the note for the agent; refused while running", async () => {
  const d = repo();
  const { c, S, look, start, end, call, run } = setup(d);
  await start();
  await run(call("Edit", "edit", { file_path: join(d, "a.txt") }), () => writeFileSync(join(d, "a.txt"), "first edit\n"));
  const bash = call("Bash", "shell", { command: "echo x > x.txt; rm b.txt" });
  await run(bash, () => {
    writeFileSync(join(d, "x.txt"), "x\n");
    unlinkSync(join(d, "b.txt"));
  });
  await run(call("Edit", "edit", { file_path: join(d, "a.txt") }), () => writeFileSync(join(d, "a.txt"), "second edit\n"));
  // While the turn runs: refused.
  await expect(c.restore(S, "1", "1.2")).rejects.toThrow(/working/);
  await end();
  expect(c.restoreNote(S)).toBeUndefined();

  const r = await c.restore(S, "1", "1.2");
  expect(read(d, "a.txt")).toBe("first edit\n");
  expect(read(d, "b.txt")).toBe("bee\n");
  expect(existsSync(join(d, "x.txt"))).toBe(false);
  expect(r).toMatchObject({ checkpoint: { kind: "restore", to: "1", toN: 1, toStep: "1.2", toLabel: "echo x > x.txt; rm b.txt" } });
  expect(r.written + r.removed).toBe(3);
  expect(c.restoreNote(S)).toMatchObject({ checkpointId: r.checkpoint.id, toN: 1, toStep: "1.2", toLabel: "echo x > x.txt; rm b.txt", count: 3 });
  expect(c.restoreNote(S)!.paths.sort()).toEqual(["a.txt", "b.txt", "x.txt"]);
  expect(await c.restore(S, "1", "1.7").catch((e: Error) => e.message)).toBe("That step is gone.");

  // Undo: a restore to the restore's own before.
  const u = await c.restore(S, r.checkpoint.id);
  expect(read(d, "a.txt")).toBe("second edit\n");
  expect(read(d, "x.txt")).toBe("x\n");
  expect(existsSync(join(d, "b.txt"))).toBe(false);
  expect(c.takeRestoreNote(S)).toMatchObject({ checkpointId: u.checkpoint.id, undo: true, toN: 1, toStep: "1.2" });
  expect(c.restoreNote(S)).toBeUndefined();
  // Kept on disk with the list.
  const again = new Checkpoints({ dir: (c as any).o.dir, look: () => look, open: async () => look, list: () => [], log: () => {} });
  expect(again.restoreNote(S)).toBeUndefined();
});

test("a restore to a targeted point keeps the untracked files its seed left out", async () => {
  const d = repo();
  // Too big for a snapshot at the turn's start: left out, and so out of the edit's point too.
  writeFileSync(join(d, "big.bin"), Buffer.alloc(33 * 1024 * 1024, 1));
  const { c, S, start, end, call, run } = setup(d);
  await start();
  await run(call("Edit", "edit", { file_path: join(d, "a.txt") }), () => writeFileSync(join(d, "a.txt"), "edit\n"));
  writeFileSync(join(d, "big.bin"), "small now\n");
  await end();
  const p1 = c.store.get(S)!.items[0]!.points![0]!;
  expect(p1).toMatchObject({ targeted: true, left: ["big.bin"], leftCount: 1 });
  const r = await c.restore(S, "1", "1.1");
  // Not the agent's change, and not in the point: left alone, not removed.
  expect(read(d, "big.bin")).toBe("small now\n");
  expect(r.written + r.removed).toBe(1);
  expect(c.restoreNote(S)!.paths).toEqual(["a.txt"]);
  expect(read(d, "a.txt")).toBe("one\n");
  // A turn's restore would put every file back: one it left out stays all the same.
  const t = await c.restore(S, "1");
  expect(read(d, "big.bin")).toBe("small now\n");
  expect(t.skipped).toContainEqual({ path: "big.bin", why: "notTaken" });
});

test("a targeted point lists the named files it couldn't take: a restore to it, or to a point on it, never removes them", async () => {
  const d = repo();
  const { c, S, start, end, call, run } = setup(d);
  await start();
  // 1: a Write makes a file too big to snapshot (its after, taken at the next point, can't take it).
  await run(call("Write", "write", { file_path: join(d, "big.bin") }), () => writeFileSync(join(d, "big.bin"), Buffer.alloc(33 * 1024 * 1024, 1)));
  // Then added to the real index by hand: a full snapshot takes it now (tracked), the points on the
  // Write's after don't have it, so without the list a restore to them would remove it.
  sh(d, "add", "big.bin");
  // 2: an Edit of that file: its point is targeted on one without it, and it can't be taken now either.
  await run(call("Edit", "edit", { file_path: join(d, "big.bin") }), () => writeFileSync(join(d, "big.bin"), Buffer.alloc(33 * 1024 * 1024, 2)));
  // 3: a later edit of another file: a targeted point on 2's, which carries what 2 left out.
  await run(call("Edit", "edit", { file_path: join(d, "a.txt") }), () => writeFileSync(join(d, "a.txt"), "edit\n"));
  await end();
  const p = c.store.get(S)!.items[0]!.points!;
  expect(p[0]!.left).toBeUndefined();
  expect(p[1]).toMatchObject({ targeted: true, left: ["big.bin"], leftCount: 1 });
  expect(p[2]).toMatchObject({ targeted: true, left: ["big.bin"], leftCount: 1 });
  expect(show(d, p[1]!.before, "big.bin")).toBeUndefined();

  for (const step of ["1.3", "1.2"]) {
    await c.restore(S, "1", step);
    // Not in the point, but it wasn't taken there: left alone, not removed.
    expect(existsSync(join(d, "big.bin"))).toBe(true);
    expect(read(d, "a.txt")).toBe("one\n");
  }
  // Before the Write that made it: it goes (the undo keeps it, whatever its size).
  const r1 = await c.restore(S, "1", "1.1");
  expect(existsSync(join(d, "big.bin"))).toBe(false);
  await c.restore(S, r1.checkpoint.id);
  expect(readFileSync(join(d, "big.bin"))[0]).toBe(2);
});

test("a later point that takes a left-out file again drops it from the list; the list's cap", () => {
  expect(leftAfter({ left: ["a", "b"], leftCount: 2 }, { taken: ["a"], omitted: [] })).toEqual({ left: ["b"], leftCount: 1 });
  expect(leftAfter({ left: ["a"], leftCount: 1 }, { taken: ["a"], omitted: [] })).toEqual({});
  expect(leftAfter({}, { taken: ["x"], omitted: ["y"] })).toEqual({ left: ["y"], leftCount: 1 });
  expect(leftAfter({ left: ["y"], leftCount: 5, noUntracked: true }, { taken: [], omitted: ["y", "z"] })).toEqual({ left: ["y", "z"], leftCount: 6, noUntracked: true });
  const many = Array.from({ length: 250 }, (_, i) => `f${i}`);
  const l = leftAfter({}, { taken: [], omitted: many });
  expect(l.left!.length).toBe(200);
  expect(l.leftCount).toBe(250);
});

test("a late point (its snapshot ran past the wait): no step restore, the turn's still works", async () => {
  const d = repo();
  let t = 0;
  const { c, S, start, end, call, run } = setup(d, { now: () => t });
  await start();
  await run(call("Edit", "edit", { file_path: join(d, "a.txt") }, { at: 0 }), () => writeFileSync(join(d, "a.txt"), "on time\n"));
  const g = call("Edit", "edit", { file_path: join(d, "a.txt") }, { at: 0 });
  t = 5000;
  await run(g, () => writeFileSync(join(d, "a.txt"), "late\n"));
  await end();
  const { steps } = await c.steps(S, "1");
  expect(steps.map((s) => !!s.late)).toEqual([false, true]);
  expect(await c.restore(S, "1", "1.2").catch((e: Error) => e.message)).toBe("No restore to this step: its snapshot finished after the step began. Restore the whole turn instead.");
  expect(read(d, "a.txt")).toBe("late\n");
  await c.restore(S, "1", "1.1");
  expect(read(d, "a.txt")).toBe("one\n");
});

test("Codex: after-only points; a step restores to after the previous one, only when no call overlapped", async () => {
  const d = repo();
  let t = 1000;
  const { c, S, start, end, call } = setup(d, { now: () => t });
  await start();
  const turnBefore = c.store.get(S)!.items[0]!.before;
  const codex = async (g: GateCall, at: number, work: () => void) => {
    t = at;
    work();
    c.afterTool({ ...g, ok: true, afterOnly: true });
    await c.settled(S);
  };
  // 1: a patch, alone. 2: a command, alone. 3: started before 2's point was done (parallel): late.
  // 4: the harness saw it run beside another call. 5: alone, but the call before it overlapped.
  // 6: alone, after a clean call.
  await codex(call("apply_patch", "edit", {}, { paths: ["a.txt"], startedAt: 1500, at: 2000 }), 2000, () => writeFileSync(join(d, "a.txt"), "patched\n"));
  await codex(call("bash", "shell", { command: "echo c > c.txt" }, { startedAt: 2500, at: 3000 }), 3000, () => writeFileSync(join(d, "c.txt"), "c\n"));
  await codex(call("bash", "shell", { command: "echo e > e.txt" }, { startedAt: 2900, at: 4000 }), 4000, () => writeFileSync(join(d, "e.txt"), "e\n"));
  await codex(call("bash", "shell", { command: "echo f > f.txt" }, { startedAt: 4500, at: 5000, overlap: true }), 5000, () => writeFileSync(join(d, "f.txt"), "f\n"));
  await codex(call("bash", "shell", { command: "echo g > g.txt" }, { startedAt: 5500, at: 6000 }), 6000, () => writeFileSync(join(d, "g.txt"), "g\n"));
  await codex(call("bash", "shell", { command: "echo h > h.txt" }, { startedAt: 6500, at: 7000 }), 7000, () => writeFileSync(join(d, "h.txt"), "h\n"));
  await end();
  const rec = c.store.get(S)!.items[0]!;
  const p = rec.points!;
  expect(p[0]).toMatchObject({ before: turnBefore, point: "afterPrevious", targeted: true, at: 1500 });
  expect(p[1]!.before).toBe(p[0]!.after!);
  const { steps } = await c.steps(S, "1");
  expect(steps.map((s) => [s.k, s.point, !!s.late, !!s.overlap, s.files])).toEqual([
    [1, "afterPrevious", false, false, 1],
    [2, "afterPrevious", false, false, 1],
    [3, "afterPrevious", true, true, 1],
    [4, "afterPrevious", false, true, 1],
    [5, "afterPrevious", false, true, 1],
    [6, "afterPrevious", false, false, 1],
  ]);
  expect((await c.diff(S, "1", "1.2")).base).toBe("turn 1 · step 2: after the previous step → after");
  // Overlapping steps: no step restore (the turn's still works).
  for (const k of [3, 4, 5]) expect(await c.restore(S, "1", `1.${k}`).catch((e: Error) => e.message)).toMatch(/alongside other calls/);
  expect(read(d, "e.txt")).toBe("e\n");
  // A clean one: after the patch, before the command: c.txt and the rest go, the patch stays.
  const r = await c.restore(S, "1", "1.2");
  expect(r.checkpoint).toMatchObject({ toStep: "1.2", toPoint: "afterPrevious" });
  expect(c.restoreNote(S)).toMatchObject({ toStep: "1.2", toPoint: "afterPrevious" });
  for (const f of ["c.txt", "e.txt", "f.txt", "g.txt", "h.txt"]) expect(existsSync(join(d, f))).toBe(false);
  expect(read(d, "a.txt")).toBe("patched\n");
});

test("a point that took longer than the wait is late", async () => {
  const d = repo();
  let t = 0;
  const { c, S, start, end, call, run } = setup(d, { now: () => t });
  await start();
  const g = call("Bash", "shell", { command: "x" }, { at: 0 });
  t = 5000;
  await run(g);
  await end();
  expect((await c.steps(S, "1")).steps[0]).toMatchObject({ late: true });
});

test("thinning: past the session's cap, the oldest turns lose their points and keep their pair", async () => {
  const d = repo();
  const { c, S, start, end, call, run } = setup(d, { stepsPerSession: 3 });
  for (let i = 0; i < 3; i++) {
    await start(`turn ${i}`);
    await run(call("Edit", "edit", { file_path: "a.txt" }), () => writeFileSync(join(d, "a.txt"), `${i}a\n`));
    await run(call("Edit", "edit", { file_path: "a.txt" }), () => writeFileSync(join(d, "a.txt"), `${i}b\n`));
    await end();
  }
  const items = c.store.get(S)!.items;
  expect(items.map((x) => x.points?.length ?? 0)).toEqual([0, 0, 2]);
  // The thinned turn's after is a child of its before again, and its ref points at it.
  const first = items[0]!;
  expect(sh(d, "rev-parse", `${first.after}^`).trim()).toBe(first.before);
  expect(sh(d, "rev-parse", "refs/tether/checkpoints/claude_3As1/1").trim()).toBe(first.after!);
  expect(show(d, first.after!, "a.txt")).toBe("0b\n");
  expect((await c.diff(S, "1")).files.map((f) => f.path)).toEqual(["a.txt"]);
  expect((await c.list(S)).checkpoints.map((x) => x.steps)).toEqual([2, undefined, undefined]);
});

test("the turn's diff and its files are as before with steps in it", async () => {
  const d = repo();
  const { c, S, start, end, call, run } = setup(d);
  await start();
  await run(call("Edit", "edit", { file_path: "a.txt" }), () => writeFileSync(join(d, "a.txt"), "x\n"));
  await run(call("Bash", "shell", { command: "touch n" }), () => writeFileSync(join(d, "n"), ""));
  await end();
  const diff = await c.diff(S, "1");
  expect(diff.base).toBe("turn 1: before → after");
  expect(diff.files.map((f) => f.path)).toEqual(["a.txt", "n"]);
  expect((await c.list(S)).checkpoints[0]).toMatchObject({ files: 2, steps: 2 });
  // A whole-turn restore still works, and its undo.
  const r = await c.restore(S, "1");
  expect(read(d, "a.txt")).toBe("one\n");
  expect(c.restoreNote(S)).toMatchObject({ toN: 1, count: 2 });
  expect(c.restoreNote(S)!.toStep).toBeUndefined();
  await c.restore(S, r.checkpoint.id);
  expect(read(d, "a.txt")).toBe("x\n");
});

test("the git module: gates give steps, and the ops answer with them", async () => {
  const d = repo();
  const bus = new EventBus<CoreEvents>();
  const ops = new OpRegistry();
  const gates = new ToolGates(() => {});
  const look: SessionLook = { summary: { id: "claude:o", projectPath: d, title: "O", mode: "live", status: "idle" } as never, status: "running", requests: [], state: { queue: [] } as never, busy: false, background: false };
  await gitModule.start({ ops, bus, gates, dataDir: temp(), log: () => {}, session: () => look, sessions: { open: async () => look, list: () => [] } } as never);
  bus.emit("turnStarted", { sessionId: "claude:o" });
  const g = { toolId: "toolu_1", name: "Write", kind: "write" as const, input: { file_path: join(d, "f.txt") }, sessionId: "claude:o", cwd: d, at: Date.now() };
  await gates.runBefore(g);
  writeFileSync(join(d, "f.txt"), "f\n");
  gates.runAfter({ ...g, ok: true });
  look.status = "idle";
  bus.emit("turnEnded", { sessionId: "claude:o" });
  const data = async (op: string, args: object) => {
    const r = await ops.handle(op as never, args as never);
    if (!r.ok) throw new Error(JSON.stringify(r));
    return r.data as any;
  };
  expect((await data("checkpoints", { sessionId: "claude:o" })).checkpoints[0]).toMatchObject({ id: "1", steps: 1, files: 1 });
  expect((await data("checkpointSteps", { sessionId: "claude:o", checkpointId: "1" })).steps).toMatchObject([{ id: "1.1", toolId: "toolu_1", name: "Write", label: "f.txt", files: 1, targeted: true }]);
  expect(await data("toolCheckpoint", { sessionId: "claude:o", toolId: "toolu_1" })).toMatchObject({ checkpointId: "1", step: { id: "1.1" } });
  expect(await data("toolCheckpoint", { sessionId: "claude:o", toolId: "toolu_9" })).toBeNull();
  expect((await data("gitDiff", { sessionId: "claude:o", scope: "turn", checkpoint: "1", step: "1.1" })).files.map((f: any) => f.path)).toEqual(["f.txt"]);
  const r = await data("restoreCheckpoint", { sessionId: "claude:o", checkpointId: "1", step: "1.1" });
  expect(r.checkpoint).toMatchObject({ kind: "restore", toStep: "1.1", toLabel: "f.txt" });
  expect(existsSync(join(d, "f.txt"))).toBe(false);
  // A call whose after never comes (OpenCode's failed or denied ones): its card ending, on the bus, ends it.
  look.status = "running";
  bus.emit("turnStarted", { sessionId: "claude:o" });
  const w = { ...g, toolId: "toolu_2", input: { file_path: join(d, "w.txt") } };
  await gates.runBefore(w);
  bus.emit("toolCall", { sessionId: "claude:o", msgId: "m", tool: { type: "tool", id: "toolu_2", name: "Write", kind: "write", status: "error", input: {} } as never });
  await gates.runBefore({ ...g, toolId: "toolu_3" });
  look.status = "idle";
  bus.emit("turnEnded", { sessionId: "claude:o" });
  const cps = (await data("checkpoints", { sessionId: "claude:o" })).checkpoints;
  expect((await data("checkpointSteps", { sessionId: "claude:o", checkpointId: cps[0].id })).steps.map((s: any) => !!s.overlap)).toEqual([false, false]);
  // An older browser's call (no step): the whole turn, as before.
  expect((await data("gitDiff", { sessionId: "claude:o", scope: "turn", checkpoint: "1" })).base).toBe("turn 1: before → after");
  expect((await ops.handle("restoreCheckpoint" as never, { sessionId: "claude:o", checkpointId: "1", step: 3 } as never)).ok).toBe(false);
});

test("after a restore, the person's next message carries one line for the agent, taken once it went (decision 8)", async () => {
  const d = repo();
  const bus = new EventBus<CoreEvents>();
  const ops = new OpRegistry();
  const gates = new ToolGates(() => {});
  const sendNotes = new SendNotes(() => {});
  const look: SessionLook = { summary: { id: "claude:n", projectPath: d, title: "N", mode: "live", status: "idle" } as never, status: "running", requests: [], state: { queue: [] } as never, busy: false, background: false };
  await gitModule.start({ ops, bus, gates, sendNotes, dataDir: temp(), log: () => {}, session: () => look, sessions: { open: async () => look, list: () => [] } } as never);
  bus.emit("turnStarted", { sessionId: "claude:n" });
  const edit = { toolId: "toolu_e", name: "Edit", kind: "edit" as const, input: { file_path: join(d, "a.txt") }, sessionId: "claude:n", cwd: d, at: Date.now() };
  await gates.runBefore(edit);
  writeFileSync(join(d, "a.txt"), "edited\n");
  gates.runAfter({ ...edit, ok: true });
  const bash = { toolId: "toolu_b", name: "Bash", kind: "shell" as const, input: { command: "echo made > made.txt" }, sessionId: "claude:n", cwd: d, at: Date.now() };
  await gates.runBefore(bash);
  writeFileSync(join(d, "made.txt"), "made\n");
  gates.runAfter({ ...bash, ok: true });
  look.status = "idle";
  bus.emit("turnEnded", { sessionId: "claude:n" });
  const data = async (op: string, args: object) => {
    const r = await ops.handle(op as never, args as never);
    if (!r.ok) throw new Error(JSON.stringify(r));
    return r.data as any;
  };
  await data("checkpoints", { sessionId: "claude:n" });
  // No restore yet: nothing to say.
  expect(sendNotes.pending("claude:n")).toBeUndefined();
  const r = await data("restoreCheckpoint", { sessionId: "claude:n", checkpointId: "1", step: "1.2" });
  expect(r.checkpoint).toMatchObject({ toStep: "1.2", toName: "Bash", toLabel: "echo made > made.txt" });
  expect(existsSync(join(d, "made.txt"))).toBe(false);
  expect(read(d, "a.txt")).toBe("edited\n");
  const notes = sendNotes.pending("claude:n")!;
  expect(notes).toHaveLength(1);
  const line = notes[0]!.line;
  expect(line).toBe(`${RESTORE_NOTE_TAG} Files were restored to how they were before your Bash call "echo made > made.txt" (turn 1, step 2): made.txt. Only files changed; this conversation wasn't rewound, so read a file again before you edit it.`);
  expect(line).not.toContain("\n");
  expect(splitRestoreNote(`${line}\n\nnext`)).toEqual({ note: line.slice(RESTORE_NOTE_TAG.length + 1), text: "next" });
  // Asked again (a send that failed): still there. Gone once one went.
  expect(sendNotes.pending("claude:n")![0]!.line).toBe(line);
  sendNotes.sent(notes, "claude:n");
  expect(sendNotes.pending("claude:n")).toBeUndefined();

  // An undo says so; a note taken for an older restore leaves a newer one.
  const u = await data("restoreCheckpoint", { sessionId: "claude:n", checkpointId: r.checkpoint.id });
  const undoNotes = sendNotes.pending("claude:n")!;
  expect(undoNotes[0]!.line).toStartWith(`${RESTORE_NOTE_TAG} A file restore (to before your Bash call "echo made > made.txt" (turn 1, step 2)) was undone; files are back as they were before it: made.txt.`);
  await data("restoreCheckpoint", { sessionId: "claude:n", checkpointId: "1" });
  sendNotes.sent(undoNotes, "claude:n");
  const turnNote = sendNotes.pending("claude:n")![0]!.line;
  expect(turnNote).toStartWith(`${RESTORE_NOTE_TAG} Files were restored to how they were before turn 1 of this conversation: `);
  expect(u.checkpoint.kind).toBe("restore");
  // The turn's label leaves the line out (it's not what the message asks).
  look.status = "running";
  bus.emit("turnStarted", { sessionId: "claude:n" });
  bus.emit("message", { sessionId: "claude:n", msg: { id: "m2", role: "user", ts: 0, parts: [{ type: "text", text: `${turnNote}\n\nnow fix the test` }] } });
  look.status = "idle";
  bus.emit("turnEnded", { sessionId: "claude:n" });
  expect((await data("checkpoints", { sessionId: "claude:n" })).checkpoints[0]).toMatchObject({ kind: "turn", prompt: "now fix the test" });
});

test("a carry (the session goes on under a new id): an unsent note goes with it, kept across a restart", async () => {
  const d = repo();
  const bus = new EventBus<CoreEvents>();
  const ops = new OpRegistry();
  const sendNotes = new SendNotes(() => {});
  const dataDir = temp();
  const look: SessionLook = { summary: { id: "claude:old", projectPath: d, title: "O", mode: "live", status: "idle" } as never, status: "running", requests: [], state: { queue: [] } as never, busy: false, background: false };
  await gitModule.start({ ops, bus, gates: new ToolGates(() => {}), sendNotes, dataDir, log: () => {}, session: () => look, sessions: { open: async () => look, list: () => [] } } as never);
  bus.emit("turnStarted", { sessionId: "claude:old" });
  writeFileSync(join(d, "a.txt"), "edited\n");
  look.status = "idle";
  bus.emit("turnEnded", { sessionId: "claude:old" });
  const r = await ops.handle("restoreCheckpoint" as never, { sessionId: "claude:old", checkpointId: "1" } as never);
  expect(r.ok).toBe(true);
  const line = sendNotes.pending("claude:old")![0]!.line;
  bus.emit("continued", { from: "claude:old", to: "claude:new" });
  expect(sendNotes.pending("claude:old")).toBeUndefined();
  const moved = sendNotes.pending("claude:new")!;
  expect(moved[0]!.line).toBe(line);
  // Kept on disk under the new id (it has no checkpoints of its own yet).
  const again = new Checkpoints({ dir: join(dataDir, "checkpoints"), look: () => look, open: async () => look, list: () => [], log: () => {} });
  expect(again.restoreNote("claude:new")).toMatchObject({ toN: 1 });
  expect(again.restoreNote("claude:old")).toBeUndefined();
  sendNotes.sent(moved, "claude:new");
  expect(sendNotes.pending("claude:new")).toBeUndefined();
  // Nothing to move: nothing happens.
  bus.emit("continued", { from: "claude:new", to: "claude:third" });
  expect(sendNotes.pending("claude:third")).toBeUndefined();
  // A message that carried the note went through a handover, which moved the note on before the
  // message was marked sent: taken where it went, not sent again with the next message there.
  await ops.handle("restoreCheckpoint" as never, { sessionId: "claude:old", checkpointId: "1" } as never);
  const carried = sendNotes.pending("claude:old")!;
  bus.emit("continued", { from: "claude:old", to: "claude:fourth" });
  sendNotes.sent(carried, "claude:old");
  expect(sendNotes.pending("claude:fourth")).toBeUndefined();
});

// A big repo: targeted points cost the files named (plus reading the tree); full ones, through the kept index, don't hash a
// dirty file again. Slow to set up (50,000 files): TETHER_SKIP_SLOW=1 or CI skips it.
const SLOW = !!process.env.CI || !!process.env.TETHER_SKIP_SLOW;
test.skipIf(SLOW)(
  "timing on 50,000 files: targeted and full points well under the wait",
  async () => {
    const d = temp();
    sh(d, "init", "-q", "-b", "main");
    for (let i = 0; i < 500; i++) {
      mkdirSync(join(d, `d${i}`));
      for (let j = 0; j < 100; j++) writeFileSync(join(d, `d${i}`, `f${j}.txt`), `file ${i}/${j}\n`);
    }
    // A big tracked file the agent dirties: a fresh index would hash it again at every point.
    writeFileSync(join(d, "big.bin"), Buffer.alloc(64 * 1024 * 1024, 1));
    sh(d, "add", "-A");
    sh(d, "commit", "-qm", "big");
    writeFileSync(join(d, "big.bin"), Buffer.alloc(64 * 1024 * 1024, 2));
    const { c, S, start, end, call } = setup(d);
    const timed = async (f: () => Promise<unknown>) => {
      const t0 = performance.now();
      await f();
      return performance.now() - t0;
    };
    await start();
    const times: Record<string, number> = {};
    writeFileSync(join(d, "d1", "f1.txt"), "edited\n");
    times.edit = await timed(() => c.beforeTool(call("Edit", "edit", { file_path: join(d, "d1", "f1.txt") })));
    times.shell1 = await timed(() => c.beforeTool(call("Bash", "shell", { command: "a" })));
    writeFileSync(join(d, "d2", "f2.txt"), "edited\n");
    times.shell2 = await timed(() => c.beforeTool(call("Bash", "shell", { command: "b" })));
    const fresh = await timed(() => snapshot(d, temp()));
    await end();
    console.log(`50k files: ${JSON.stringify(Object.fromEntries(Object.entries({ ...times, freshSnapshot: fresh }).map(([k, v]) => [k, Math.round(v)])))} ms`);
    expect(times.edit!).toBeLessThan(1500);
    // The kept index knows big.bin's new content already (no re-hash of 64 MB): within the wait.
    expect(times.shell2!).toBeLessThan(3000);
    expect((await c.steps(S, "1")).steps.map((s) => !!s.late)).toEqual([false, false, false]);
  },
  300_000,
);

test("a step's restore puts back only what the agent's calls changed from it on; the person's other edits stay; undo brings all back", async () => {
  const d = repo();
  writeFileSync(join(d, "c.txt"), "see\n");
  sh(d, "add", "c.txt");
  sh(d, "commit", "-qm", "c");
  const { c, S, start, end, call, run } = setup(d);
  await start();
  // 1: a command (a full point, and one after). 2: the agent's edit (a targeted point).
  await run(call("Bash", "shell", { command: "echo x > x.txt" }), () => writeFileSync(join(d, "x.txt"), "x\n"));
  // Between them, the person edits a file the agent never touches.
  writeFileSync(join(d, "b.txt"), "the person's\n");
  await run(call("Edit", "edit", { file_path: join(d, "a.txt") }), () => writeFileSync(join(d, "a.txt"), "agent\n"));
  await end();
  // After the turn, more of the person's edits; then a second turn whose agent edits c.txt.
  writeFileSync(join(d, "b.txt"), "the person's, later\n");
  await start("again");
  await run(call("Edit", "edit", { file_path: join(d, "c.txt") }), () => writeFileSync(join(d, "c.txt"), "agent's c\n"));
  await end();

  // Before the edit: a.txt, and c.txt (a later turn's agent changed it); b.txt and x.txt stay as now.
  const r = await c.restore(S, "1", "1.2");
  expect([read(d, "a.txt"), read(d, "b.txt"), read(d, "c.txt"), read(d, "x.txt")]).toEqual(["one\n", "the person's, later\n", "see\n", "x\n"]);
  expect(c.restoreNote(S)!.paths.sort()).toEqual(["a.txt", "c.txt"]);
  // Undo: everything it touched, back.
  await c.restore(S, r.checkpoint.id);
  expect([read(d, "a.txt"), read(d, "c.txt")]).toEqual(["agent\n", "agent's c\n"]);
  // Before the command: x.txt goes too; the person's b.txt still stays.
  await c.restore(S, "1", "1.1");
  expect(existsSync(join(d, "x.txt"))).toBe(false);
  expect([read(d, "a.txt"), read(d, "b.txt"), read(d, "c.txt")]).toEqual(["one\n", "the person's, later\n", "see\n"]);
});

test("a step's restore counts whole from a later step that overlapped, and past the turn's last point", async () => {
  const d = repo();
  const { c, S, start, end, call, run } = setup(d, { stepsPerTurn: 2 });
  await start();
  await run(call("Edit", "edit", { file_path: join(d, "a.txt") }), () => writeFileSync(join(d, "a.txt"), "agent\n"));
  await run(call("Edit", "edit", { file_path: join(d, "a.txt") }), () => writeFileSync(join(d, "a.txt"), "agent 2\n"));
  // 3: past the turn's cap, no point: its file still counts as the agent's.
  await run(call("Write", "write", { file_path: join(d, "late.txt") }), () => writeFileSync(join(d, "late.txt"), "late\n"));
  await end();
  expect(c.store.get(S)!.items[0]).toMatchObject({ stepsCut: true });
  await c.restore(S, "1", "1.2");
  expect(read(d, "a.txt")).toBe("agent\n");
  expect(existsSync(join(d, "late.txt"))).toBe(false);
});

test("a project folder through a symlink: a new file in a new folder is in the repo, and its step restores", async () => {
  const d = repo();
  const link = join(temp(), "link");
  symlinkSync(d, link);
  expect(realAncestor(join(link, "new", "deeper"))).toBe(join(realpathSync(d), "new", "deeper"));
  const { c, S, look, start, end, call, run } = setup(link);
  look.summary.projectPath = link;
  await start();
  const w = call("Write", "write", { file_path: join(link, "new", "f.txt") }, { cwd: link });
  await run(w, () => {
    mkdirSync(join(d, "new"));
    writeFileSync(join(d, "new", "f.txt"), "f\n");
  });
  await run(call("Edit", "edit", { file_path: "a.txt" }, { cwd: link }), () => writeFileSync(join(d, "a.txt"), "agent\n"));
  await end();
  const { steps } = await c.steps(S, "1");
  expect(steps.map((s) => [s.label, !!s.outside, !!s.targeted, s.files])).toEqual([["new/f.txt", false, true, 1], ["a.txt", false, true, 1]]);
  // Before the edit: the new file (the agent's, before it) stays.
  await c.restore(S, "1", "1.2");
  expect(read(d, "new/f.txt")).toBe("f\n");
  expect(read(d, "a.txt")).toBe("one\n");
  // Before the write: it goes.
  await c.restore(S, "1", "1.1");
  expect(existsSync(join(d, "new", "f.txt"))).toBe(false);
});

test("calls at the same time overlap (Claude's and OpenCode's gates too): no step restore for them; a background command overlaps every later call", async () => {
  const d = repo();
  const { c, S, start, end, call, run } = setup(d);
  await start();
  // 1: alone.
  await run(call("Edit", "edit", { file_path: join(d, "a.txt") }), () => writeFileSync(join(d, "a.txt"), "1\n"));
  // 2 and 3: a subagent's command and the main agent's edit, both running at once.
  const sub = call("Bash", "shell", { command: "make" }, { childSessionId: "claude:s1/sub" });
  const main = call("Edit", "edit", { file_path: join(d, "b.txt") });
  await c.beforeTool(sub);
  writeFileSync(join(d, "made.txt"), "half\n");
  await c.beforeTool(main);
  writeFileSync(join(d, "b.txt"), "main\n");
  c.afterTool({ ...main, ok: true });
  writeFileSync(join(d, "made.txt"), "made\n");
  c.afterTool({ ...sub, ok: true });
  // 4: alone again. 5: a call whose after never comes (denied): its card ending is enough.
  await run(call("Edit", "edit", { file_path: join(d, "a.txt") }), () => writeFileSync(join(d, "a.txt"), "4\n"));
  const denied = call("Write", "write", { file_path: join(d, "no.txt") });
  await c.beforeTool(denied);
  c.toolEnded(S, denied.toolId!);
  await run(call("Edit", "edit", { file_path: join(d, "a.txt") }), () => writeFileSync(join(d, "a.txt"), "6\n"));
  // 7: a command left in the background; 8: after it, still overlapping it.
  await run(call("Bash", "shell", { command: "watch", run_in_background: true }));
  await run(call("Edit", "edit", { file_path: join(d, "a.txt") }), () => writeFileSync(join(d, "a.txt"), "8\n"));
  await end();
  const { steps } = await c.steps(S, "1");
  expect(steps.map((s) => [s.k, !!s.overlap])).toEqual([[1, false], [2, true], [3, true], [4, false], [5, false], [6, false], [7, true], [8, true]]);
  for (const k of [2, 3, 7, 8]) expect(await c.restore(S, "1", `1.${k}`).catch((e: Error) => e.message)).toMatch(/alongside other calls/);
  // Before the first: everything from there to the turn's end (the overlapping calls' too) goes back.
  await c.restore(S, "1", "1.1");
  expect([read(d, "a.txt"), read(d, "b.txt"), existsSync(join(d, "made.txt"))]).toEqual(["one\n", "bee\n", false]);
});

test("OpenCode: two calls of one tool at once, before their parts show, both overlap (keyed by callID)", async () => {
  const d = repo();
  const { c, S, start, end, call, run } = setup(d);
  await start();
  await run(call("edit", "edit", { filePath: join(d, "a.txt") }), () => writeFileSync(join(d, "a.txt"), "1\n"));
  const one = { ...call("edit", "edit", { filePath: join(d, "a.txt") }), toolId: undefined, callId: "call_a" };
  const two = { ...call("edit", "edit", { filePath: join(d, "b.txt") }), toolId: undefined, callId: "call_b" };
  await c.beforeTool(one);
  await c.beforeTool(two);
  writeFileSync(join(d, "a.txt"), "2\n");
  writeFileSync(join(d, "b.txt"), "3\n");
  c.afterTool({ ...two, ok: true });
  c.afterTool({ ...one, ok: true });
  await end();
  const { steps } = await c.steps(S, "1");
  expect(steps.map((s) => [s.k, !!s.overlap])).toEqual([[1, false], [2, true], [3, true]]);
});

test("a point that would start after the call's wait isn't taken: the step reuses the point before, late; the time the call asked counts", async () => {
  const d = repo();
  let t = 0;
  const { c, S, start, end, call, run } = setup(d, { now: () => t });
  await start();
  await run(call("Edit", "edit", { file_path: join(d, "a.txt") }, { at: 0 }), () => writeFileSync(join(d, "a.txt"), "1\n"));
  writeFileSync(join(d, "b.txt"), "changed\n");
  const rec = c.store.get(S)!.items[0]!;
  // Queued so long its wait was over before its point could start: the edit's after (its file, as
  // the next point comes) is the newest point, and no snapshot of b.txt's change is made.
  t = 5000;
  await run(call("Bash", "shell", { command: "x" }, { at: 0 }));
  expect(rec.points![1]).toMatchObject({ late: true, before: rec.points![0]!.after });
  expect(show(d, rec.points![1]!.before, "b.txt")).toBe("bee\n");
  // OpenCode's plugin says when the call asked: a gate that came later still counts from then.
  t = 20_000;
  await run(call("Edit", "edit", { file_path: join(d, "b.txt") }, { at: 20_000, startedAt: 16_000 }));
  expect(rec.points![2]).toMatchObject({ late: true, at: 16_000 });
  await end();
});

test("past the turn's budget for points, its later calls have none, and the turn says so", async () => {
  const d = repo();
  const { c, S, start, end, call, run } = setup(d, { stepBudgetMs: 1 });
  await start();
  await run(call("Bash", "shell", { command: "a" }), () => writeFileSync(join(d, "a.txt"), "1\n"));
  await run(call("Bash", "shell", { command: "b" }), () => writeFileSync(join(d, "b.txt"), "2\n"));
  await run(call("Edit", "edit", { file_path: join(d, "a.txt") }), () => writeFileSync(join(d, "a.txt"), "3\n"));
  await end();
  const [rec] = (await c.list(S)).checkpoints;
  expect(rec).toMatchObject({ steps: 1, stepsBudget: true, files: 2 });
  // The one step's restore still puts back what the later calls changed.
  await c.restore(S, "1", "1.1");
  expect([read(d, "a.txt"), read(d, "b.txt")]).toEqual(["one\n", "bee\n"]);
});
