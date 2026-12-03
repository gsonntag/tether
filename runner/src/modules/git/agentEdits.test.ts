// The agent scope against real temporary repos: only this agent's lines, others' left out, the
// snapshot fallback marked, and nothing in the index changed.

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Msg, ToolPart } from "../../../../shared/transcript";
import type { SessionCheckpoints } from "../checkpoints/store";
import { commitTree, snapshot } from "../checkpoints/snap";
import { agentDiff, collectEdits, undoEdits } from "./agentEdits";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "tether-agent-"));
  dirs.push(d);
  return d;
};
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_GLOBAL: "/dev/null" };
const sh = (cwd: string, ...a: string[]) => {
  const r = Bun.spawnSync(["git", ...a], { cwd, env });
  if (r.exitCode) throw new Error(r.stderr.toString());
  return r.stdout.toString();
};
function repo() {
  const d = temp();
  sh(d, "init", "-q", "-b", "main");
  writeFileSync(join(d, "a.txt"), "one\ntwo\nthree\nfour\nfive\n");
  writeFileSync(join(d, "b.txt"), "b\n");
  sh(d, "add", ".");
  sh(d, "commit", "-qm", "first");
  return d;
}
let n = 0;
const call = (p: Partial<ToolPart>, ts = 1000): Msg => ({ id: `m${++n}`, role: "assistant", ts, parts: [{ type: "tool", id: `t${n}`, name: "Edit", kind: "edit", input: {}, status: "done", ...p }] });
const edit = (path: string, o: string, w: string, ts?: number) => call({ path, input: { old_string: o, new_string: w } }, ts);
const write = (path: string, content: string) => call({ kind: "write", path, input: { content } });
const shell = (ts = 1000) => call({ kind: "shell", command: "make" }, ts);
const lines = (f: { hunks?: { lines: string[] }[] }) => (f.hunks ?? []).flatMap((h) => h.lines).filter((l) => /^[+-]/.test(l));
async function before(d: string, t: string, extra: object = {}): Promise<SessionCheckpoints> {
  const c = await commitTree(d, (await snapshot(d, t)).tree, "x");
  return { sessionId: "s", root: d, next: 2, items: [{ id: "1", n: 1, kind: "turn", at: 500, before: c, open: true, ...extra }] };
}

test("only this agent's lines show, committed or not; another's in the same file don't", async () => {
  const d = repo();
  writeFileSync(join(d, "a.txt"), "ONE by agent\ntwo\nthree\nfour\nFIVE by person\n");
  writeFileSync(join(d, "b.txt"), "someone else\n");
  writeFileSync(join(d, "new.txt"), "fresh\n");
  const index = readFileSync(join(d, ".git/index"));
  const msgs = [edit(join(d, "a.txt"), "one\n", "ONE by agent\n"), write(join(d, "new.txt"), "fresh\n")];
  const check = async () => {
    const r = await agentDiff(d, msgs, undefined, temp());
    expect(r.files.map((f) => [f.path, f.by, f.status])).toEqual([["a.txt", "agent", "modified"], ["new.txt", "agent", "added"]]);
    expect(lines(r.files[0]!)).toEqual(["-one", "+ONE by agent"]);
  };
  await check();
  expect(readFileSync(join(d, ".git/index"))).toEqual(index);
  sh(d, "checkout", "-qb", "feature");
  sh(d, "add", ".");
  sh(d, "commit", "-qm", "all");
  await check();
});

test("an edit changed again by the same agent is followed; failed and running ones don't count", async () => {
  const d = repo();
  writeFileSync(join(d, "a.txt"), "1st\ntwo\nthree\nfour\nfive\n");
  const f = join(d, "a.txt");
  const r = await agentDiff(d, [edit(f, "one", "uno"), edit(f, "uno", "1st"), call({ path: f, status: "error", input: { old_string: "x", new_string: "two" } })], undefined, temp());
  expect(lines(r.files[0]!)).toEqual(["-one", "+1st"]);
  expect((await agentDiff(d, [edit(f, "1st", "zzz"), edit(f, "zzz", "1st")], undefined, temp())).files).toEqual([]);
});

test("a removal falls back to the turn's snapshot, marked maybe; without one, what's found shows", async () => {
  const d = repo();
  const t = temp();
  const sc = await before(d, t);
  writeFileSync(join(d, "a.txt"), "one\nthree\nfour\nV\n");
  const msgs = [edit(join(d, "a.txt"), "two\n", ""), edit(join(d, "a.txt"), "five", "V")];
  const r = await agentDiff(d, msgs, sc, t);
  expect(r.files[0]).toMatchObject({ path: "a.txt", by: "maybe" });
  expect(lines(r.files[0]!)).toEqual(["-two", "-five", "+V"]);
  const bare = await agentDiff(d, msgs, undefined, t);
  expect(bare.files[0]).toMatchObject({ by: "agent", unplaced: 1 });
  expect(lines(bare.files[0]!)).toEqual(["-five", "+V"]);
});

test("files a command may have changed are marked maybe; none when the turn ran no command", async () => {
  const d = repo();
  const t = temp();
  const sc = await before(d, t);
  writeFileSync(join(d, "b.txt"), "generated\n");
  expect((await agentDiff(d, [shell()], sc, t)).files.map((f) => [f.path, f.by])).toEqual([["b.txt", "maybe"]]);
  expect((await agentDiff(d, [shell(10)], { ...sc, items: [{ ...sc.items[0]!, at: 100_000 }] }, t)).files).toEqual([]);
  expect((await agentDiff(d, [], sc, t)).files).toEqual([]);
});

test("an overwrite compares with its snapshot; a deleted file shows as deleted; outside files are named", async () => {
  const d = repo();
  const t = temp();
  const sc = await before(d, t);
  writeFileSync(join(d, "b.txt"), "rewritten\n");
  rmSync(join(d, "a.txt"));
  const r = await agentDiff(d, [write(join(d, "b.txt"), "rewritten\n"), call({ path: join(d, "a.txt"), input: {} }), edit("/elsewhere/x.ts", "a", "b")], sc, t);
  expect(r.files.map((f) => [f.path, f.by, f.status])).toEqual([["a.txt", "maybe", "deleted"], ["b.txt", "agent", "modified"]]);
  expect(r.outside).toEqual(["/elsewhere/x.ts"]);
});

test("Windows line ends and a doubled match", async () => {
  const d = repo();
  writeFileSync(join(d, "a.txt"), "ONE\r\ntwo\r\n");
  const r = await agentDiff(d, [edit(join(d, "a.txt"), "one\ntwo", "ONE\ntwo")], undefined, temp());
  expect(lines(r.files[0]!)).toEqual(["-one\r", "+ONE\r"]);
  expect(undoEdits("x x", [{ path: "p", kind: "edit", old: "y", new: "x", all: false }])).toMatchObject({ placed: 0, unplaced: 1 });
});

test("a patch over several files gives each edit to its own file", () => {
  const e = collectEdits([call({ path: "/r/a", input: { path: "/r/a", files: ["/r/a", "/r/b", "/r/c"], edits: [{ old_string: "1", new_string: "2", path: "/r/a" }, { old_string: "", new_string: "n", path: "/r/b" }] } })], "/r");
  expect(e.map((x) => [x.path, x.kind])).toEqual([["/r/a", "edit"], ["/r/b", "write"], ["/r/c", "other"]]);
});
