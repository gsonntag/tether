import { expect, test } from "bun:test";
import type { SessionSummary } from "../../shared/transcript";
import { archivedSessions, childrenOf, folderChain, folderRows, folderTree, nodeOpen, revealIn, foldWorktrees, folderName, groupByProject, inProject, mergeRows, recentGroups, pinMenuLabel, recentSessions, setHomeFolders, splitPinned, waitingOn , inbox, foldedRows, inboxKind, recentRows } from "./sessionList";

const s = (id: string, updatedAt: number, extra: Partial<SessionSummary> = {}): SessionSummary => ({ id, harness: "claude", nativeId: id, projectPath: "/p/web", title: `T ${id}`, mode: "stored", status: "idle", updatedAt, ...extra });
const summaries = {
  a: { epoch: "e", seq: 1, sessions: { x: s("x", 3), y: s("y", 5), c: s("c", 9, { parentSessionId: "x" }) } },
  b: { epoch: "f", seq: 1, sessions: { z: s("z", 4, { title: "Fix login" }) } },
};

test("recent sessions merge runners, newest first, without subagents; search by title", () => {
  expect(recentSessions(summaries).map((r) => `${r.runnerId}:${r.id}`)).toEqual(["a:y", "b:z", "a:x"]);
  expect(recentSessions(summaries, "login").map((r) => r.id)).toEqual(["z"]);
  expect(childrenOf(summaries, "a", "x").map((r) => r.id)).toEqual(["c"]);
  expect(childrenOf(summaries, "b", "x")).toEqual([]);
});

test("recent sessions filtered by runner", () => {
  expect(recentSessions(summaries, "", "a").map((r) => r.id)).toEqual(["y", "x"]);
  expect(recentSessions(summaries, "", "b").map((r) => r.id)).toEqual(["z"]);
  expect(recentSessions(summaries, "fix", "a")).toEqual([]);
  expect(recentSessions(summaries, "fix", "b").map((r) => r.id)).toEqual(["z"]);
});

test("merging keeps one row per session; folder names", () => {
  const a = [{ ...s("x", 1), runnerId: "a" }];
  const b = [{ ...s("x", 7), runnerId: "a" }, { ...s("y", 2), runnerId: "a" }];
  expect(mergeRows(a, b).map((r) => `${r.id}${r.updatedAt}`)).toEqual(["x7", "y2"]);
  expect(folderName("/home/me/web/")).toBe("web");
});

test("sessions waiting on you, per runner, without subagents (their parent counts them)", () => {
  const row = (id: string, over: object) => ({ id, harness: "claude", nativeId: id, projectPath: "/p", title: id, mode: "live", status: "waiting", updatedAt: 1, ...over });
  const summaries = {
    r1: { seq: 1, sessions: { a: row("a", { requests: 2, updatedAt: 5 }), b: row("b", {}), c: row("c", { requests: 1, updatedAt: 2 }), d: row("d", { requests: 1, parentSessionId: "a" }) } },
    r2: { seq: 1, sessions: { e: row("e", { requests: 1 }) } },
  };
  expect(waitingOn(summaries as any, "r1").map((r: any) => r.id)).toEqual(["c", "a"]);
});

test("background subagents running: the session reads as working, and not as finished until they end", () => {
  const row = (over: object) => ({ id: "a", harness: "codex", nativeId: "a", projectPath: "/p", title: "a", mode: "live", status: "idle", updatedAt: 1, ...over });
  const at = (over: object) => inbox({ r1: { seq: 1, sessions: { a: row(over) } } } as any)[0]?.inbox;
  expect(at({ backgroundSubagents: 2, unread: "finished" })).toBe("working");
  expect(at({ unread: "finished" })).toBe("finished");
  expect(at({ backgroundSubagents: 1, requests: 1 })).toBe("needs");
  expect(at({})).toBeUndefined();
  expect(recentSessions({ r1: { seq: 1, sessions: { a: row({ backgroundSubagents: 1 }) } } } as any)[0]!.status).toBe("running");
});

test("archived sessions: out of Recent unless searching, still on Home while they need you or work", () => {
  const sums = {
    a: { epoch: "e", seq: 1, sessions: { x: s("x", 3, { archived: true, title: "Old fix" }), y: s("y", 5), w: s("w", 6, { archived: true, requests: 1 }), r: s("r", 7, { archived: true, status: "running" }) } },
  };
  expect(recentSessions(sums).map((r) => r.id)).toEqual(["y"]);
  expect(recentSessions(sums, "old").map((r) => r.id)).toEqual(["x"]);
  expect(inbox(sums).map((r) => `${r.id}:${r.inbox}`)).toEqual(["w:needs", "r:working"]);
});

test("a scheduled message: on Home as Scheduled (last, soonest first; not archived ones), never as needing you for that", () => {
  const row = (id: string, over: object) => ({ id, harness: "claude", nativeId: id, projectPath: "/p", title: id, mode: "stored", status: "idle", updatedAt: 1, ...over });
  const sums = { r1: { seq: 1, sessions: { a: row("a", { scheduledAt: 300 }), b: row("b", { scheduledAt: 200 }), c: row("c", { scheduledAt: 100, status: "running" }), d: row("d", { queuePaused: true }), e: row("e", { scheduledAt: 50, archived: true }) } } } as any;
  expect(inbox(sums).map((r) => `${r.id}:${r.inbox}`)).toEqual(["d:needs", "c:working", "b:scheduled", "a:scheduled"]);
});

test("pinned sessions: their own group in pin order across runners, out of the rest; never an archived one", () => {
  const sums = {
    a: { epoch: "e", seq: 1, sessions: { x: s("x", 3, { pinned: 20 }), y: s("y", 5), w: s("w", 1, { pinned: 30, archived: true }) } },
    b: { epoch: "f", seq: 1, sessions: { z: s("z", 4, { pinned: 10 }), v: s("v", 9) } },
  };
  const { pinned, rest } = splitPinned(recentSessions(sums));
  expect(pinned.map((r) => `${r.runnerId}:${r.id}`)).toEqual(["b:z", "a:x"]);
  expect(rest.map((r) => r.id)).toEqual(["v", "y"]);
  // searching shows the archived one, still not as pinned
  expect(splitPinned(recentSessions(sums, "T w")).rest.map((r) => r.id)).toEqual(["w"]);
});

test("the session menu's pin item: only for a main, listed session on a runner that pins", () => {
  expect(pinMenuLabel(s("x", 1), true)).toBe("Pin");
  expect(pinMenuLabel(s("x", 1, { pinned: 3 }), true)).toBe("Unpin");
  expect(pinMenuLabel(s("x", 1), false)).toBeUndefined();
  // pinning an archived session unarchives it
  expect(pinMenuLabel(s("x", 1, { archived: true }), true)).toBe("Pin");
  expect(pinMenuLabel(s("x", 1, { parentSessionId: "y" }), true)).toBeUndefined();
  expect(pinMenuLabel(s("x", 1, { sideOf: "y" }), true)).toBeUndefined();
});

test("a pinned session its runner can't find never shows on Home", () => {
  const sums = { a: { epoch: "e", seq: 1, sessions: { x: s("x", 1, { pinned: 1, missing: true, unread: "finished" }), y: s("y", 2, { unread: "finished" }) } } };
  expect(inbox(sums).map((r) => r.id)).toEqual(["y"]);
});

test("Recent by project: groups in order of their newest session, newest first within, one per folder across runners", () => {
  const r = (id: string, at: number, projectPath: string, runnerId = "a") => ({ ...s(id, at, { projectPath }), runnerId });
  const list = [r("a1", 9, "/p/web"), r("b1", 8, "/p/api"), r("a2", 7, "/p/web", "b"), r("c1", 5, "/q/docs"), r("b2", 3, "/p/api")];
  expect(groupByProject(list).map((g) => [g.label, g.rows.map((x) => x.id)])).toEqual([
    ["web", ["a1", "a2"]],
    ["api", ["b1", "b2"]],
    ["docs", ["c1"]],
  ]);
  // a page of the list groups the same way
  expect(groupByProject(list.slice(0, 3)).map((g) => g.path)).toEqual(["/p/web", "/p/api"]);
  // whatever order it comes in
  expect(groupByProject([...list].reverse()).map((g) => g.rows[0]!.id)).toEqual(["a1", "b1", "c1"]);
});

test("a worktree session is grouped, filtered and counted under its main checkout", () => {
  const r = (id: string, at: number, projectPath: string, worktreeOf?: string) => ({ ...s(id, at, { projectPath, ...(worktreeOf ? { worktreeOf } : {}) }), runnerId: "a" });
  const wt = r("w", 9, "/p/web-worktrees/tether-fix", "/p/web");
  expect(groupByProject([wt, r("m", 8, "/p/web"), r("o", 7, "/p/api")]).map((g) => [g.path, g.rows.map((x) => x.id)])).toEqual([["/p/web", ["w", "m"]], ["/p/api", ["o"]]]);
  expect(inProject(wt, "/p/web/")).toBe(true);
  expect(inProject(wt, "/p/web-worktrees/tether-fix")).toBe(true);
  expect(inProject(wt, "/p/api")).toBe(false);
  const p = (path: string, sessions: number, updatedAt: number, runnerIds = ["a"]) => ({ path, name: path.split("/").pop()!, harnesses: ["claude" as const], sessions, updatedAt, runnerIds });
  const folded = foldWorktrees([p("/p/web-worktrees/tether-fix", 1, 9), p("/p/api", 2, 7), p("/p/web", 3, 5, ["b"])], [wt]);
  expect(folded.map((x) => [x.path, x.name, x.sessions, x.updatedAt, x.runnerIds])).toEqual([["/p/web", "web", 4, 9, ["a", "b"]], ["/p/api", "api", 2, 7, ["a"]]]);
  // A worktree whose main checkout isn't listed (yet) takes its place.
  expect(foldWorktrees([p("/p/web-worktrees/tether-fix", 1, 9)], [wt]).map((x) => [x.path, x.name])).toEqual([["/p/web", "web"]]);
});

test("Recent by project: folders with the same name are told apart by their parent", () => {
  const r = (id: string, at: number, projectPath: string) => ({ ...s(id, at, { projectPath }), runnerId: "a" });
  expect(groupByProject([r("x", 3, "/home/me/a/web/"), r("y", 2, "/home/me/b/web"), r("z", 1, "/srv/api")]).map((g) => g.label)).toEqual(["a/web", "b/web", "api"]);
});

test("Recent by project: a trailing slash is the same folder; deep same-name folders take parents until unique", () => {
  const r = (id: string, at: number, projectPath: string) => ({ ...s(id, at, { projectPath }), runnerId: "a" });
  expect(groupByProject([r("x", 2, "/p/web/"), r("y", 1, "/p/web")]).map((g) => [g.path, g.label, g.rows.length])).toEqual([["/p/web", "web", 2]]);
  const deep = groupByProject([r("a", 4, "/home/me/x/src/web"), r("b", 3, "/home/me/y/src/web"), r("c", 2, "/srv/src/api"), r("d", 1, "/opt/web")]);
  expect(deep.map((g) => g.label)).toEqual(["x/src/web", "y/src/web", "api", "opt/web"]);
  expect(groupByProject([r("root", 1, "/")]).map((g) => g.label)).toEqual(["/"]);
});

test("Recent by project: no groups while searching or in a project's list", () => {
  const list = [{ ...s("x", 1), runnerId: "a" }];
  expect(recentGroups(list, {})?.map((g) => g.label)).toEqual(["web"]);
  expect(recentGroups(list, { query: "fix" })).toBeUndefined();
  expect(recentGroups(list, { query: "  " })).toBeDefined();
  expect(recentGroups(list, { filter: "/p/web" })).toBeUndefined();
});

test("a session watching background work reads as watching on Home, not finished", () => {
  const row = (over: object) => ({ id: "a", harness: "claude", nativeId: "a", projectPath: "/p", title: "a", mode: "live", status: "idle", updatedAt: 1, ...over });
  const at = (over: object) => inbox({ r1: { seq: 1, sessions: { a: row(over) } } } as any)[0]?.inbox;
  const watching = { n: 1, label: "progress.log events" };
  expect(at({ watching, unread: "finished" })).toBe("watching");
  expect(at({ watching })).toBe("watching");
  expect(at({ watching, status: "running" })).toBe("working");
  expect(at({ watching, requests: 1 })).toBe("needs");
  expect(at({ watching, archived: true })).toBeUndefined();
});

test("an older runner's Home agent chats stay out of the lists (RunnerInfo.homeFolder)", () => {
  const row = (id: string, projectPath: string) => ({ id, harness: "claude", projectPath, title: id, updatedAt: 1, status: "idle" }) as SessionSummary;
  const summaries = { a: { sessions: { "claude:x": row("claude:x", "/p"), "claude:h": row("claude:h", "/home/agent") } } } as any;
  setHomeFolders([{ id: "a", homeFolder: "/home/agent" }]);
  try {
    expect(recentSessions(summaries).map((r) => r.id)).toEqual(["claude:x"]);
  } finally {
    setHomeFolders([]);
  }
  expect(recentSessions(summaries).map((r) => r.id).sort()).toEqual(["claude:h", "claude:x"]);
});

test("the sidebar's tree: a folder per project, sessions newest first, projects with none too", () => {
  const row = (id: string, at: number, path: string, extra: Partial<SessionSummary> = {}) => ({ ...s(id, at, { projectPath: path, ...extra }), runnerId: "a" });
  const rows = [row("w1", 5, "/p/web"), row("a1", 9, "/p/api"), row("w2", 7, "/p/web/"), row("t", 8, "/p/web-worktrees/fix", { worktreeOf: "/p/web" })];
  const projects = [{ path: "/p/web", sessions: 12, updatedAt: 7 }, { path: "/p/old", sessions: 3, updatedAt: 1 }, { path: "/q/api", sessions: 1, updatedAt: 0 }];
  const recent = folderTree(rows, projects, "recent");
  expect(recent.map((f) => [f.path, f.rows.map((r) => r.id), f.sessions])).toEqual([
    ["/p/api", ["a1"], undefined],
    ["/p/web", ["t", "w2", "w1"], 12],
    ["/p/old", [], 3],
    ["/q/api", [], 1],
  ]);
  // same-named folders take a parent to tell them apart
  expect(recent.map((f) => f.label)).toEqual(["p/api", "web", "old", "q/api"]);
  expect(folderTree(rows, projects, "name").map((f) => f.label)).toEqual(["old", "p/api", "q/api", "web"]);
});

test("archived sessions the lists still carry, newest first, without subagents", () => {
  const sum = { a: { epoch: "e", seq: 1, sessions: { x: s("x", 3, { archived: true }), y: s("y", 5), z: s("z", 6, { archived: true }), c: s("c", 9, { archived: true, parentSessionId: "x" }) } } };
  expect(archivedSessions(sum).map((r) => r.id)).toEqual(["z", "x"]);
  expect(archivedSessions(sum, "b")).toEqual([]);
});

test("a folder holding the open session can be closed; opening a session in a closed folder opens it once", () => {
  const key = "a\u0000/p/web";
  // default: open; an empty folder never opens
  expect(nodeOpen(undefined)).toBe(true);
  expect(nodeOpen(undefined, true)).toBe(false);
  // the person closes the folder that holds the open session: it stays closed
  let stored: Record<string, boolean> = { [key]: false };
  expect(nodeOpen(stored[key])).toBe(false);
  // nothing to reveal for a session elsewhere, or a folder already open
  expect(revealIn(stored, ["a\u0000/p/api", "runner:a"])).toBeUndefined();
  expect(revealIn({ [key]: true }, [key])).toBeUndefined();
  // opening a session in it opens it (and its runner)
  stored = revealIn({ ...stored, "runner:a": false }, [key, "runner:a"])!;
  expect(nodeOpen(stored[key])).toBe(true);
  expect(stored["runner:a"]).toBe(true);
  // then closing it again sticks
  stored = { ...stored, [key]: false };
  expect(nodeOpen(stored[key])).toBe(false);
});

test("the sidebar's tree: a folder inside another listed folder sits under it, by path containment", () => {
  const row = (id: string, at: number, path: string) => ({ ...s(id, at, { projectPath: path }), runnerId: "a" });
  const rows = [
    row("t1", 5, "/Users/g/tether"),
    row("pe", 9, "/Users/g/tether/.tether-checks/peers"),
    row("deep", 3, "/Users/g/tether/.tether-checks/peers/x/y"),
    row("mac", 7, "/Users/g/tether-mac-check"),
    row("lone", 2, "/srv/other/sub"),
    row("home", 1, "/Users/g"),
  ];
  const projects = [{ path: "/Users/g/tether/web", sessions: 4, updatedAt: 1 }];
  const tree = folderTree(rows, projects, "recent");
  // a name prefix (tether-mac-check) stays its own folder; a parent that isn't listed (/srv/other) too;
  // a home folder holds nothing; the parent is as recent as its newest subfolder
  expect(tree.map((f) => [f.path, f.label, f.updatedAt])).toEqual([
    ["/Users/g/tether", "tether", 9],
    ["/Users/g/tether-mac-check", "tether-mac-check", 7],
    ["/srv/other/sub", "sub", 2],
    ["/Users/g", "g", 1],
  ]);
  const tether = tree[0]!;
  expect(tether.rows.map((r) => r.id)).toEqual(["t1"]);
  expect(tether.children!.map((f) => [f.label, f.rows.map((r) => r.id), f.sessions])).toEqual([
    [".tether-checks/peers", ["pe"], undefined],
    ["web", [], 4],
  ]);
  // two levels deep: under the nearest listed folder, labelled from it
  const peers = tether.children![0]!;
  expect(peers.children!.map((f) => [f.path, f.label, f.rows.map((r) => r.id)])).toEqual([["/Users/g/tether/.tether-checks/peers/x/y", "x/y", ["deep"]]]);
  expect(folderRows(tether).map((r) => r.id)).toEqual(["t1", "pe", "deep"]);
  expect(folderChain(tree, "/Users/g/tether/.tether-checks/peers/x/y")).toEqual(["/Users/g/tether", "/Users/g/tether/.tether-checks/peers", "/Users/g/tether/.tether-checks/peers/x/y"]);
  expect(folderChain(tree, "/nowhere")).toEqual([]);
  // by name, subfolders are sorted by name too
  expect(folderTree(rows, projects, "name")[2]!.children!.map((f) => f.label)).toEqual([".tether-checks/peers", "web"]);
});

test("the sidebar's tree: the runner's home folder is No folder, and holds no other folder", () => {
  const row = (id: string, at: number, path: string) => ({ ...s(id, at, { projectPath: path }), runnerId: "a" });
  const rows = [row("h", 9, "/srv/me"), row("p", 5, "/srv/me/app"), row("q", 3, "/srv/me/app/sub")];
  const tree = folderTree(rows, [], "recent", "/srv/me/");
  expect(tree.map((f) => [f.path, f.label, !!f.noFolder, f.rows.map((r) => r.id)])).toEqual([
    ["/srv/me", "No folder", true, ["h"]],
    ["/srv/me/app", "app", false, ["p"]],
  ]);
  expect(tree[1]!.children!.map((f) => f.label)).toEqual(["sub"]);
  // without it (an older runner), the home folder is a folder like any other, named after it
  expect(folderTree(rows, [], "recent").map((f) => f.label)).toEqual(["me"]);
});

test("a closed runner keeps what's working, needs the person, or finished unread; read and idle drops out", () => {
  const row = (id: string, at: number, extra: Partial<SessionSummary> = {}) => ({ ...s(id, at, extra), runnerId: "a" });
  const list = [
    row("work", 9, { status: "running" }),
    row("ask", 8, { requests: 1, status: "running" }),
    row("tui", 7, { status: "waiting" }),
    row("done", 6, { unread: "finished" }),
    row("fail", 5, { unread: "failed" }),
    row("read", 4),
    row("watch", 3, { watching: { kind: "pr" } as any }),
    row("later", 2, { scheduledAt: 99 }),
    row("gone", 1, { status: "running", missing: true }),
  ];
  expect(foldedRows(list).map((r) => r.id)).toEqual(["work", "ask", "tui", "done", "fail"]);
  // the same rule as Home's inbox
  expect(list.map((r) => inboxKind(r))).toEqual(["working", "needs", "needs", "finished", "failed", undefined, "watching", "scheduled", "working"]);
  // finished but its background subagents still run: working (shownStatus), so it stays
  expect(foldedRows([row("bg", 1, { unread: "finished", backgroundSubagents: 1, status: "running" })]).map((r) => r.id)).toEqual(["bg"]);
  // once it's read (and idle) it leaves; once it starts again it's back
  const done = row("done", 6, { unread: "finished" });
  expect(foldedRows([done])).toHaveLength(1);
  expect(foldedRows([{ ...done, unread: undefined }])).toHaveLength(0);
  expect(foldedRows([{ ...done, unread: undefined, status: "running" }])).toHaveLength(1);
});

test("Recent: the newest five, pinned and archived left out", () => {
  const row = (id: string, at: number, extra: Partial<SessionSummary> = {}) => ({ ...s(id, at, extra), runnerId: at % 2 ? "a" : "b" });
  const list = [row("p", 10, { pinned: 1 }), row("a9", 9), row("ar", 8, { archived: true }), row("a7", 7), row("a6", 6), row("a5", 5), row("a4", 4), row("a3", 3)];
  expect(recentRows(list).map((r) => r.id)).toEqual(["a9", "a7", "a6", "a5", "a4"]);
  expect(recentRows([])).toEqual([]);
});
