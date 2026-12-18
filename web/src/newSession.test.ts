import { expect, test } from "bun:test";
import type { Attachment } from "../../shared/attachments";
import { agentChoices, draftSettings, draftTarget, FOLDERS_KEY, HARNESS_KEY, isNoFolder, NO_FOLDER, pickHarness, remembered, rememberSetting, tildePath, rememberStart, RUNNER_KEY, runnerFolder, runnerFolderKnown, startableHarnesses, startSession, type DraftWorld, type StartDeps } from "./newSession";
import { formatRoute, parseRoute } from "./route";


const memory = (init: Record<string, string> = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
};
const project = (path: string, updatedAt: number) => ({ path, name: path.split("/").pop()!, harnesses: ["claude" as const], updatedAt, sessions: 1 });

test("a draft's address: its runner and folder, both encoded, and back", () => {
  const r = { page: "new" as const, runnerId: "mac mini", path: "~/code/my app" };
  const h = formatRoute(r);
  expect(h).toBe("#/new/mac%20mini?path=~%2Fcode%2Fmy%20app");
  expect(parseRoute(h)).toEqual(r);
  expect(parseRoute("#/new/dev")).toEqual({ page: "new", runnerId: "dev" });
  expect(formatRoute({ page: "new", runnerId: "dev" })).toBe("#/new/dev");
  expect(parseRoute("#/new/dev?path=")).toEqual({ page: "new", runnerId: "dev" });
  // a "+" in a path stays a "+"
  expect(parseRoute(formatRoute({ page: "new", runnerId: "dev", path: "/a+b/c d" }))).toEqual({ page: "new", runnerId: "dev", path: "/a+b/c d" });
  expect(parseRoute("#/new/")).toEqual({ page: "home" });
  expect(parseRoute("#/new/%E0%A4%A")).toEqual({ page: "home" });
});

test("New session opens where the page is, else where the last one started, else the first online runner's newest project", () => {
  const store = memory();
  const w: DraftWorld = {
    runners: [{ id: "a", online: true }, { id: "b", online: true, userHome: "/home/me" }, { id: "off", online: false }],
    projects: { a: [project("/p/old", 1), project("/p/new", 9)], b: [project("/home/me", 20), project("/q/x", 3)] },
    sessionFolder: (runnerId, sessionId) => (sessionId === "s1" ? "/p/web" : sessionId === "home" ? "/home/me" : undefined),
    store,
  };
  // nothing remembered: the first online runner, its most recent project
  expect(draftTarget({ page: "home" }, w)).toEqual({ runnerId: "a", path: "/p/new" });
  // the session on screen: its runner and folder (its home folder: No folder)
  expect(draftTarget({ page: "session", runnerId: "a", sessionId: "s1" }, w)).toEqual({ runnerId: "a", path: "/p/web" });
  expect(draftTarget({ page: "session", runnerId: "b", sessionId: "home" }, w)).toEqual({ runnerId: "b", path: NO_FOLDER });
  // a session this page doesn't know, or on an offline runner: as if none
  expect(draftTarget({ page: "session", runnerId: "off", sessionId: "s1" }, w)).toEqual({ runnerId: "a", path: "/p/new" });
  // a draft on screen: the same
  expect(draftTarget({ page: "new", runnerId: "b", path: "/q/x" }, w)).toEqual({ runnerId: "b", path: "/q/x" });
  // the runner used last and its folder there
  rememberStart({ runnerId: "b", folder: "/q/x", harness: "codex", mode: "untrusted" }, store);
  expect(draftTarget({ page: "home" }, w)).toEqual({ runnerId: "b", path: "/q/x" });
  // the last runner offline: the first online one
  store.setItem(RUNNER_KEY, "off");
  expect(draftTarget({ page: "home" }, w)?.runnerId).toBe("a");
  // a runner with no projects and nothing remembered: No folder; the runner's home isn't a "project"
  expect(runnerFolder("c", { ...w, runners: [...w.runners, { id: "c", online: true }] })).toBe(NO_FOLDER);
  expect(runnerFolder("b", { ...w, store: memory() })).toBe("/q/x");
  // no runner online: nothing
  expect(draftTarget({ page: "home" }, { ...w, runners: [{ id: "off", online: false }] })).toBeUndefined();
});

test("a runner's folder is known once it was used there or its projects are in, not while No folder only stands in", () => {
  const store = memory();
  // nothing remembered, projects not in yet: No folder is a stand-in (a draft's shell waits)
  expect(runnerFolder("b", { runners: [{ id: "b", online: true }], projects: {}, store })).toBe(NO_FOLDER);
  expect(runnerFolderKnown("b", { projects: {}, store })).toBe(false);
  // its projects in, even none: that No folder is the answer
  expect(runnerFolderKnown("b", { projects: { b: [] }, store })).toBe(true);
  expect(runnerFolderKnown("b", { projects: { b: [project("/q/x", 3)] }, store })).toBe(true);
  // another runner's projects don't count
  expect(runnerFolderKnown("b", { projects: { a: [] }, store })).toBe(false);
  // a folder used last there (No folder too) is the answer before its projects come
  rememberStart({ runnerId: "b", folder: NO_FOLDER, harness: "claude", mode: "default" }, store);
  expect(runnerFolderKnown("b", { projects: {}, store })).toBe(true);
  expect(runnerFolderKnown("a", { projects: {}, store })).toBe(false);
});

test("No folder: remembered when it was last used, and the runner's home folder is No folder", () => {
  const store = memory();
  const w: DraftWorld = { runners: [{ id: "b", online: true, userHome: "/home/me" }], projects: { b: [project("/q/x", 3)] }, store };
  rememberStart({ runnerId: "b", folder: NO_FOLDER, harness: "claude", mode: "default" }, store);
  expect(runnerFolder("b", w)).toBe(NO_FOLDER);
  expect(draftTarget({ page: "home" }, w)).toEqual({ runnerId: "b", path: NO_FOLDER });
  rememberStart({ runnerId: "b", folder: "/home/me/", harness: "claude", mode: "default" }, store);
  expect(runnerFolder("b", w)).toBe(NO_FOLDER);
  expect(isNoFolder("~")).toBe(true);
  expect(isNoFolder("/home/me", "/home/me/")).toBe(true);
  expect(isNoFolder("/home/me/app", "/home/me")).toBe(false);
  expect(isNoFolder("/home/me")).toBe(false);
  expect(JSON.parse(store.m.get(FOLDERS_KEY)!)).toEqual({ b: "/home/me/" });
});

test("the agent picker offers only the runner's harnesses, Claude Code first; none reported: Claude Code", () => {
  expect(agentChoices({ harnesses: [{ id: "opencode" }, { id: "codex" }, { id: "claude" }, { id: "someday" }] }).map((c) => c.id)).toEqual(["claude", "codex", "opencode"]);
  expect(agentChoices({ harnesses: [{ id: "codex" }] })).toEqual([{ id: "codex", label: "Codex" }]);
  expect(startableHarnesses({ harnesses: [] })).toEqual(["claude"]);
  expect(startableHarnesses(undefined)).toEqual(["claude"]);
  // the one picked last, when this runner has it
  expect(pickHarness(["claude", "codex"], "codex")).toBe("codex");
  expect(pickHarness(["claude"], "codex")).toBe("claude");
});

test("paths under the runner's home read as ~/…", () => {
  expect(tildePath("/home/ubuntu/projects/railway", "/home/ubuntu")).toBe("~/projects/railway");
  expect(tildePath("/home/ubuntu", "/home/ubuntu/")).toBe("~");
  expect(tildePath("/home/ubuntu2/x", "/home/ubuntu")).toBe("/home/ubuntu2/x");
  expect(tildePath("/srv/app")).toBe("/srv/app");
});

test("a pick in a running session's chips is what that agent's next session starts on", () => {
  const store = memory();
  rememberStart({ runnerId: "a", folder: "/p", harness: "codex", mode: "untrusted", model: "gpt-6", effort: "low" }, store);
  rememberSetting("codex", { model: "gpt-6-luna" }, store);
  rememberSetting("codex", { effort: "high" }, store);
  rememberSetting("codex", { mode: "never" }, store);
  rememberSetting("claude", { mode: "acceptEdits" }, store);
  expect(remembered("codex", store)).toEqual({ mode: "never", model: "gpt-6-luna", effort: "high" });
  expect(remembered("claude", store)).toEqual({ mode: "acceptEdits", model: "default", effort: undefined });
});

test("each agent starts on its own remembered mode and model; an unknown mode falls back to the list's first", () => {
  const store = memory({ [HARNESS_KEY]: "codex" });
  expect(remembered("codex", store)).toEqual({ mode: "untrusted", model: "default", effort: undefined });
  expect(remembered("claude", store)).toEqual({ mode: "default", model: "default", effort: undefined });
  rememberStart({ runnerId: "a", folder: "/p", harness: "claude", mode: "plan", model: "claude-haiku-5-5", effort: "high" }, store);
  // the dialog's keys: Claude's mode under tether.newSessionMode, others' under .<harness>
  expect(store.m.get("tether.newSessionMode")).toBe("plan");
  expect(remembered("claude", store)).toEqual({ mode: "plan", model: "claude-haiku-5-5", effort: "high" });
  expect(remembered("codex", store).mode).toBe("untrusted");
  const models = { models: [{ id: "gpt-6", label: "GPT-6", efforts: ["low", "high"] }], efforts: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }], permissionModes: [{ id: "untrusted", label: "Ask" }, { id: "never", label: "Never ask" }] } as never;
  const s = draftSettings("codex", models, { mode: "plan", model: "gpt-6", effort: "medium" });
  expect([s.mode, s.model, s.efforts.map((e) => e.id), s.effort]).toEqual(["untrusted", "gpt-6", ["low", "high"], undefined]);
  // Claude on an older runner: its fallback modes, and the model it starts on unpicked
  const c = draftSettings("claude", undefined, { mode: "acceptEdits", model: "default" });
  expect([c.mode, c.model, c.modes.length]).toEqual(["acceptEdits", undefined, 4]);
  // a typed model the list doesn't have is sent; deployments replace the list
  expect(draftSettings("codex", models, { mode: "never", model: "my-deploy", custom: true }).model).toBe("my-deploy");
  expect(draftSettings("codex", models, { mode: "never", model: "x" }, [{ name: "d1" }, { name: "d2" }], "azure").model).toBe("d1");
});

function deps(calls: unknown[][], o: { fail?: string } = {}): StartDeps {
  return {
    create: async (runnerId, op, args) => {
      calls.push(["create", runnerId, op, args]);
      if (o.fail) throw new Error(o.fail);
      return { sessionId: "claude:new-1" };
    },
    send: (runnerId, sessionId, text, attachments) => void calls.push(["send", runnerId, sessionId, text, attachments]),
    open: (runnerId, sessionId, how) => void calls.push(["open", runnerId, sessionId, how]),
    keep: (runnerId, sessionId, text, why) => void calls.push(["keep", runnerId, sessionId, text, why]),
    remember: (c) => void calls.push(["remember", c.projectPath]),
  };
}

test("the first message creates the session with every choice, then goes with the normal send, then opens it in the draft's place", async () => {
  const calls: unknown[][] = [];
  const att = { id: "f1", name: "a.png" } as unknown as Attachment;
  const uploaded: string[] = [];
  const staged = [{ upload: async (r: string, s: string) => (uploaded.push(`${r}/${s}`), att) }];
  const id = await startSession(deps(calls), { runnerId: "dev", harness: "codex", projectPath: "~/x", model: "gpt-6", effort: "high", permissionMode: "never", source: "azure", createFolder: true }, "Fix it", staged);
  expect(id).toBe("claude:new-1");
  expect(uploaded).toEqual(["dev/claude:new-1"]);
  expect(calls).toEqual([
    ["create", "dev", "newSession", { harness: "codex", projectPath: "~/x", model: "gpt-6", effort: "high", permissionMode: "never", source: "azure", createFolder: true }],
    ["remember", "~/x"],
    ["send", "dev", "claude:new-1", "Fix it", [att]],
    ["open", "dev", "claude:new-1", { terminal: false }],
  ]);
});

test("a worktree start passes its branch and setup; the default model isn't sent", async () => {
  const calls: unknown[][] = [];
  await startSession(deps(calls), { runnerId: "dev", harness: "claude", projectPath: "/p/web", model: "default", permissionMode: "default", worktree: { branch: "tether/fix", expectSetup: "s1" } }, "Go");
  expect(calls[0]).toEqual(["create", "dev", "newWorktreeSession", { harness: "claude", projectPath: "/p/web", permissionMode: "default", branch: "tether/fix", expectSetup: "s1" }]);
});

test("a failed create throws and nothing else happens: the draft keeps its text and choices", async () => {
  const calls: unknown[][] = [];
  await expect(startSession(deps(calls, { fail: "Not signed in" }), { runnerId: "dev", harness: "claude", projectPath: "/p", permissionMode: "default" }, "Hi")).rejects.toThrow("Not signed in");
  expect(calls.map((c) => c[0])).toEqual(["create"]);
});

test("files that fail to upload: the session opens with the text back in its box and why; in the terminal the text waits in the box", async () => {
  let calls: unknown[][] = [];
  await startSession(deps(calls), { runnerId: "dev", harness: "claude", projectPath: "/p", permissionMode: "default" }, "Look", [{ upload: async () => Promise.reject(new Error("too big")) }]);
  expect(calls.map((c) => c[0])).toEqual(["create", "remember", "keep", "open"]);
  expect(calls[2]![3]).toBe("Look");
  expect(String(calls[2]![4])).toContain("too big");
  calls = [];
  await startSession(deps(calls), { runnerId: "dev", harness: "claude", projectPath: "~", permissionMode: "default", terminal: true }, "Later");
  expect(calls).toEqual([
    ["create", "dev", "newSession", { harness: "claude", projectPath: "~", permissionMode: "default", terminal: true }],
    ["remember", "~"],
    ["keep", "dev", "claude:new-1", "Later", ""],
    ["open", "dev", "claude:new-1", { terminal: true }],
  ]);
});
