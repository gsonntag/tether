// OpenCode's store, read from a real database recorded on opencode 1.19.6 (fixtures/opencode.db,
// made by docs/notes/opencode-probe.md's probes against a fake provider).

import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { ToolPart } from "../../../../shared/transcript";
import { closeStore, contextWindow, knownWindows, listRoots, rawHistory, readMsgs, sessionRevision, storedContext } from "./db";
import { opencodeAdapter, storedSettings, watchSession } from ".";
import { getSession } from "./db";
import { modeOf, modeRules } from "./modes";
import { exportHistory } from "./move";
import { msgOf, partOf, splitModel } from "./parts";

const FIXTURE = join(import.meta.dir, "fixtures", "opencode.db");
const MAIN = "ses_dad8dd443ffeBQZleG9cAAs0nU";
const CHILD = "ses_dad8dcd15ffeZtpjO1Ymi9w0Va";
let dir: string;
/** Puts an env var back (assigning undefined would set the string "undefined"). */
const restore = (name: string, value: string | undefined) => (value === undefined ? delete process.env[name] : (process.env[name] = value));
const saved = { db: process.env.OPENCODE_DB, cache: process.env.XDG_CACHE_HOME };

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tether-oc-"));
  copyFileSync(FIXTURE, join(dir, "opencode.db"));
  process.env.OPENCODE_DB = join(dir, "opencode.db");
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  mkdirSync(join(dir, "cache", "opencode"), { recursive: true });
  writeFileSync(join(dir, "cache", "opencode", "models.json"), JSON.stringify({ fake: { models: { "fake-model": { limit: { context: 200000 } } } } }));
  closeStore();
});
afterAll(() => {
  closeStore();
  restore("OPENCODE_DB", saved.db);
  restore("XDG_CACHE_HOME", saved.cache);
  rmSync(dir, { recursive: true, force: true });
});

test("lists main sessions by folder, without subagents, newest first", async () => {
  const roots = listRoots();
  expect(roots.some((s) => s.id === CHILD)).toBe(false);
  expect(roots.map((s) => s.updatedAt)).toEqual([...roots.map((s) => s.updatedAt)].sort((a, b) => b - a));
  const projects = await opencodeAdapter.listProjects();
  expect(projects.map((p) => p.path).sort()).toEqual(["/tmp/ocp/proj", "/tmp/ocp/proj2"]);
  expect(projects.find((p) => p.path === "/tmp/ocp/proj2")).toMatchObject({ name: "proj2", harnesses: ["opencode"], sessions: 1 });
  const listed = await opencodeAdapter.listSessions({ projectPath: "/tmp/ocp/proj" });
  expect(listed.find((s) => s.nativeId === MAIN)).toMatchObject({ id: `opencode:${MAIN}`, harness: "opencode", title: "Fixture session", mode: "stored", status: "idle" });
  expect(await opencodeAdapter.listSessions({ since: Date.now() + 1000 })).toEqual([]);
});

test("a transcript: prompts, thinking, replies and tool cards by kind", async () => {
  const msgs = await opencodeAdapter.readHistory(MAIN, "/tmp/ocp/proj");
  expect(msgs[0]).toMatchObject({ role: "user", parts: [{ type: "text", text: "THINK please" }] });
  expect(msgs[1]).toMatchObject({ role: "assistant", model: "fake/fake-model", parts: [{ type: "thinking", text: "Thinking it over." }, { type: "text", text: "Fake reply 1." }] });
  const tools = msgs.flatMap((m) => m.parts.filter((p): p is ToolPart => p.type === "tool"));
  const byName = (n: string) => tools.find((t) => t.name === n)!;
  expect(byName("write")).toMatchObject({ kind: "write", path: "/tmp/ocp/proj/b.txt", status: "done", output: "Wrote file successfully." });
  expect(byName("read")).toMatchObject({ kind: "read", path: "/tmp/ocp/proj/a.txt" });
  expect(byName("edit")).toMatchObject({ kind: "edit", path: "/tmp/ocp/proj/b.txt" });
  expect(byName("glob").kind).toBe("search");
  expect(byName("grep").kind).toBe("search");
  expect(byName("todowrite").kind).toBe("todo");
  expect(byName("bash")).toMatchObject({ kind: "shell", command: "exit 3", status: "done" });
  expect(byName("task")).toMatchObject({ kind: "task", childSessionId: `opencode:${CHILD}` });
  // Bookkeeping parts (steps, snapshots, patches) aren't shown.
  expect(msgs.every((m) => m.parts.every((p) => ["text", "thinking", "tool", "image"].includes(p.type)))).toBe(true);
  // Ids are OpenCode's own (forks name them).
  expect(msgs.every((m) => m.id.startsWith("msg_"))).toBe(true);
});

test("subagents: child sessions linked to the call that started them", async () => {
  const kids = await opencodeAdapter.listSubagents(MAIN, "/tmp/ocp/proj");
  expect(kids).toHaveLength(1);
  const task = (await opencodeAdapter.readHistory(MAIN, "/tmp/ocp/proj")).flatMap((m) => m.parts).find((p) => p.type === "tool" && p.name === "task") as ToolPart;
  expect(kids[0]).toMatchObject({ id: `opencode:${CHILD}`, parentSessionId: `opencode:${MAIN}`, parentToolId: task.id, agentType: "general", title: "Sub" });
  expect(await opencodeAdapter.sessionInfo(CHILD)).toMatchObject({ parentSessionId: `opencode:${MAIN}`, title: "Sub" });
  const child = await opencodeAdapter.readHistory(CHILD, "/tmp/ocp/proj");
  expect(child[0]).toMatchObject({ role: "user", parts: [{ type: "text", text: "Child prompt" }] });
});

test("a stopped turn isn't an error; another failure is", () => {
  const aborted = readMsgs("ses_dad909df6ffeKncaifm72AJElt").at(-1)!;
  expect(aborted.role).toBe("assistant");
  expect(aborted.error).toBeUndefined();
  expect(msgOf({ id: "m", role: "assistant", error: { name: "APIError", data: { message: "Rate limited" } } }, [])?.error).toBe("Rate limited");
  // A rejected tool call is an error card.
  const rejected = readMsgs("ses_dad90e863ffeJ7N1KtjQmSqsUW").flatMap((m) => m.parts).find((p) => p.type === "tool") as ToolPart;
  expect(rejected).toMatchObject({ status: "error", output: "The user rejected permission to use this specific tool call." });
});

test("parts: files, images, synthetic text and compaction", () => {
  expect(partOf({ id: "p", type: "text", text: "read in", synthetic: true })).toBeUndefined();
  expect(partOf({ id: "p", type: "file", mime: "image/png", url: "data:image/png;base64,AAAA", filename: "a.png" })).toEqual({ type: "image", mimeType: "image/png", data: "AAAA" });
  expect(partOf({ id: "p", type: "file", mime: "text/plain", url: "file:///x/notes.txt", filename: "notes.txt" })).toEqual({ type: "text", text: "[Attached: notes.txt]" });
  expect(msgOf({ id: "m", role: "user" }, [{ id: "p", type: "compaction" }])).toMatchObject({ role: "notice", parts: [{ type: "text", text: "Conversation compacted" }] });
  expect(msgOf({ id: "m", role: "assistant", summary: true }, [{ id: "p", type: "text", text: "summary" }])).toBeUndefined();
  expect(splitModel("openrouter/anthropic/claude")).toEqual({ providerID: "openrouter", modelID: "anthropic/claude" });
  expect(splitModel("bare")).toBeUndefined();
});

test("context: the last assistant message's tokens in its model's window", async () => {
  expect(storedContext(MAIN)).toEqual({ used: 105, total: 200000 });
  // A model the catalog doesn't know: unknown, unless OpenCode's server reported it.
  expect(contextWindow("fake", "fake-two")).toBeUndefined();
  knownWindows.set("fake/fake-two", 100000);
  expect(contextWindow("fake", "fake-two")).toBe(100000);
  knownWindows.clear();
  expect(await opencodeAdapter.move!.contextWindow!("fake/fake-model")).toBe(200000);
});

test("settings: model, variant and the mode Tether left it in", async () => {
  expect(storedSettings(getSession(MAIN))).toEqual({ model: "fake/fake-model", permissionMode: "config" });
  expect(await opencodeAdapter.defaults("/tmp/ocp/proj2", "ses_dad8d9844ffeBYz1u0h8jh073r")).toEqual({ model: "fake/fake-two", effort: "high", permissionMode: "plan" });
  expect(modeOf([...modeRules("default"), ...modeRules("acceptEdits")], "build")).toBe("acceptEdits");
  expect(modeOf(modeRules("bypassPermissions"), "plan")).toBe("bypassPermissions");
  expect(modeOf(undefined, "build")).toBe("config");
});

test("the revision moves when the session's rows do, and a watcher reads it again", async () => {
  const before = sessionRevision(MAIN)!;
  const seen: number[] = [];
  const stop = opencodeAdapter.watchHistory(MAIN, "/tmp/ocp/proj", (msgs) => seen.push(msgs.length));
  const w = new Database(process.env.OPENCODE_DB!);
  const n = readMsgs(MAIN).length;
  w.run("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)", ["msg_zzzz", MAIN, Date.now(), Date.now(), JSON.stringify({ role: "user", time: { created: Date.now() } })]);
  w.run("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)", ["prt_zzzz", "msg_zzzz", MAIN, Date.now(), Date.now(), JSON.stringify({ type: "text", text: "added" })]);
  w.close();
  expect(sessionRevision(MAIN)).not.toBe(before);
  for (let i = 0; i < 40 && !seen.length; i++) await Bun.sleep(100);
  stop();
  expect(seen.at(-1)).toBe(n + 1);
  expect(readMsgs(MAIN).at(-1)).toMatchObject({ role: "user", parts: [{ type: "text", text: "added" }] });
});

test("an edit of an old part moves the revision; the watcher gives the new transcript", async () => {
  const w = new Database(process.env.OPENCODE_DB!);
  const old = w.query<{ id: string; data: string; time_updated: number }, [string]>("SELECT id, data, time_updated FROM part WHERE session_id = ? AND json_extract(data, '$.type') = 'text' ORDER BY id LIMIT 1").get(MAIN)!;
  // The newest row's time stays the newest, and the count doesn't move: only that part's own time does.
  const newest = w.query<{ u: number }, [string]>("SELECT max(time_updated) AS u FROM part WHERE session_id = ?").get(MAIN)!.u;
  const before = sessionRevision(MAIN)!;
  const seen: string[] = [];
  const stop = opencodeAdapter.watchHistory(MAIN, "/tmp/ocp/proj", (msgs) => seen.push(JSON.stringify(msgs)));
  w.run("UPDATE part SET data = ?, time_updated = ? WHERE id = ?", [JSON.stringify({ ...JSON.parse(old.data), text: "edited" }), Math.min(old.time_updated + 1, newest - 1), old.id]);
  expect(sessionRevision(MAIN)).not.toBe(before);
  for (let i = 0; i < 40 && !seen.length; i++) await Bun.sleep(100);
  stop();
  expect(seen.at(-1)).toContain('"edited"');
  w.run("UPDATE part SET data = ?, time_updated = ? WHERE id = ?", [old.data, old.time_updated, old.id]);
  w.close();
});

test("a locked store throws instead of reading as empty, and the watcher keeps its baseline until a read works", async () => {
  const seen: number[] = [];
  let fail = true;
  const stop = watchSession(
    MAIN,
    () => {
      if (fail) throw new Error("database is locked");
      return readMsgs(MAIN);
    },
    (msgs) => seen.push(msgs.length),
  );
  const w = new Database(process.env.OPENCODE_DB!);
  const n = readMsgs(MAIN).length;
  const at = Date.now() - 10_000;
  w.run("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)", ["msg_zzzy", MAIN, at, at, JSON.stringify({ role: "user", time: { created: at } })]);
  w.run("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)", ["prt_zzzy", "msg_zzzy", MAIN, at, at, JSON.stringify({ type: "text", text: "after the lock" })]);
  await Bun.sleep(2500);
  expect(seen).toEqual([]);
  // No further write: the failed read alone keeps the change pending.
  fail = false;
  for (let i = 0; i < 40 && !seen.length; i++) await Bun.sleep(100);
  stop();
  expect(seen.at(-1)).toBe(n + 1);

  // A writer holding an exclusive lock: the read throws (after its brief retries), never [].
  w.run("PRAGMA locking_mode = EXCLUSIVE");
  w.run("BEGIN EXCLUSIVE");
  w.run("UPDATE part SET time_updated = time_updated WHERE id = 'prt_zzzy'");
  closeStore();
  try {
    expect(() => rawHistory(MAIN)).toThrow();
  } finally {
    w.run("ROLLBACK");
    w.close();
    closeStore();
  }
  expect(readMsgs(MAIN).length).toBe(n + 1);
});

test("a part with a field of another type is skipped, not the transcript", () => {
  expect(partOf({ id: "p", type: "file", mime: "image/png", url: 42 as any })).toEqual({ type: "text", text: "[Attached: a file]" });
  expect(partOf({ id: "p", type: "text", text: { rich: true } as any })).toBeUndefined();
  expect(partOf({ id: "p", type: "tool", tool: "bash", state: { status: "completed", input: "ls" as any, output: 3 as any } })).toMatchObject({ type: "tool", name: "bash", input: {}, status: "done" });
  expect(partOf({ id: "p", type: "tool", tool: 7 as any, state: "x" as any })).toMatchObject({ type: "tool", name: "tool" });
  expect(msgOf({ id: "m", role: "assistant", time: "now" as any, error: "boom" as any, providerID: 1 as any }, [null as any, { id: "p", type: "text", text: "ok" }, { id: "q", type: "reasoning", text: [1] as any }])).toMatchObject({ ts: 0, parts: [{ type: "text", text: "ok" }] });
});

test("no database: nothing listed, nothing thrown", async () => {
  const was = process.env.OPENCODE_DB;
  process.env.OPENCODE_DB = join(dir, "missing.db");
  try {
    expect(await opencodeAdapter.listSessions()).toEqual([]);
    expect(await opencodeAdapter.readHistory("ses_x", "/")).toEqual([]);
    expect(opencodeAdapter.storeRevision!("ses_x", "/")).toBeUndefined();
  } finally {
    restore("OPENCODE_DB", was);
  }
});

test("Move exports compaction summaries on their portable notices", async () => {
  const db = new Database(process.env.OPENCODE_DB!);
  const ts = Date.now() + 10;
  try {
    db.transaction(() => {
      const message = db.query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)");
      const part = db.query("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)");
      message.run("msg_compact", MAIN, ts, ts, JSON.stringify({ role: "user" }));
      part.run("prt_compact", "msg_compact", MAIN, ts, ts, JSON.stringify({ type: "compaction" }));
      message.run("msg_summary", MAIN, ts + 1, ts + 1, JSON.stringify({ role: "assistant", parentID: "msg_compact", summary: true }));
      part.run("prt_summary", "msg_summary", MAIN, ts + 1, ts + 1, JSON.stringify({ type: "text", text: "Keep the chosen database." }));
    })();
  } finally {
    db.close();
  }
  expect(readMsgs(MAIN).find((m) => m.id === "msg_summary")).toBeUndefined();
  const history = await exportHistory(MAIN);
  expect(history.find((m) => m.id === "msg_compact")).toMatchObject({ role: "notice", compactSummary: "Keep the chosen database." });
});

test("a relative OPENCODE_DB is in OpenCode's data folder", async () => {
  const { ocDbPath, ocDataDir } = await import("./paths");
  const was = process.env.OPENCODE_DB;
  try {
    process.env.OPENCODE_DB = "other.db";
    expect(ocDbPath()).toBe(join(ocDataDir(), "other.db"));
    process.env.OPENCODE_DB = "/abs/x.db";
    expect(ocDbPath()).toBe("/abs/x.db");
  } finally {
    restore("OPENCODE_DB", was);
  }
});
