import { expect, test } from "bun:test";
import { draftCommand, draftHasMenu, draftMenu, draftSend, type DraftChips } from "./draftCommands";

const chips: DraftChips = {
  modelChoices: [{ id: "default", label: "Default" }, { id: "haiku", label: "Haiku 5.5" }, { id: "opus", label: "Opus 5" }],
  efforts: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
  modes: [{ id: "default", label: "Ask first" }, { id: "acceptEdits", label: "Accept edits" }, { id: "plan", label: "Plan" }],
  modelText: "Default",
  effortText: "Default",
  mode: "default",
};

test("/plan sets the Mode chip; with text, the session starts in Plan with it; again, it says so", () => {
  expect(draftCommand("claude", "/plan", chips)).toEqual({ pick: { mode: "plan" }, say: "Mode: Plan" });
  expect(draftCommand("claude", "/plan look at the parser\nfirst", chips)).toEqual({ pick: { mode: "plan" }, say: "Mode: Plan", then: "look at the parser\nfirst" });
  expect(draftCommand("claude", "/plan", { ...chips, mode: "plan" })).toEqual({ say: "Already in Plan mode." });
  expect(draftCommand("codex", "/plan", chips)?.pick).toEqual({ mode: "plan" });
  expect(draftCommand("opencode", "/plan", chips)?.pick).toEqual({ mode: "plan" });
  expect(draftCommand("claude", "/plan", { ...chips, modes: chips.modes.slice(0, 2) })).toEqual({ say: "There's no Plan mode here.", warn: true });
});

test("agy's /plan is its own workflow: it goes with the first message as typed", () => {
  expect(draftCommand("antigravity", "/plan the refactor", chips)).toBeUndefined();
});

test("/model, /effort, /mode set their chips, by id or name; bare, they say what's set; unknown, they say so", () => {
  expect(draftCommand("claude", "/model sonnet", chips)).toEqual({ say: "No model sonnet.", warn: true });
  expect(draftCommand("claude", "/model HAIKU", chips)).toEqual({ pick: { model: "haiku", custom: false }, say: "Model: Haiku 5.5" });
  expect(draftCommand("claude", "/model", { ...chips, modelText: "Opus 5" })).toEqual({ say: "Model: Opus 5" });
  expect(draftCommand("claude", "/effort high", chips)).toEqual({ pick: { effort: "high" }, say: "Effort: High" });
  expect(draftCommand("claude", "/effort max", chips)).toEqual({ say: "No effort max.", warn: true });
  expect(draftCommand("claude", "/effort", chips)).toEqual({ say: "Effort: Default" });
  expect(draftCommand("claude", "/effort low", { ...chips, efforts: [] })?.warn).toBe(true);
  expect(draftCommand("claude", "/mode accept edits", chips)).toEqual({ pick: { mode: "acceptEdits" }, say: "Mode: Accept edits" });
  expect(draftCommand("claude", "/permissions", chips)).toEqual({ say: "Mode: Ask first" });
  expect(draftCommand("claude", "/mode yolo", chips)).toEqual({ say: "No mode yolo. The modes: Ask first, Accept edits, Plan.", warn: true });
});

test("each harness's own names for them: OpenCode's /models, /variants, /agents", () => {
  expect(draftCommand("opencode", "/models opus", chips)?.pick).toEqual({ model: "opus", custom: false });
  expect(draftCommand("opencode", "/variants low", chips)?.pick).toEqual({ effort: "low" });
  expect(draftCommand("opencode", "/agents plan", chips)?.pick).toEqual({ mode: "plan" });
  expect(draftCommand("claude", "/models opus", chips)).toBeUndefined();
});

test("anything else goes with the first message as typed: the harness's, /rename, /clear, words, paths", () => {
  for (const t of ["/compact", "/rename Parser", "/clear", "/review HEAD", "hello", "/tmp/x", "/doctor"]) expect(draftCommand("claude", t, chips)).toBeUndefined();
});

test("a draft's menu: only from a runner that lists a folder's commands, for a folder that's there", () => {
  expect(draftHasMenu({ up: true, folderCommands: true, noFolder: false, folderState: "exists" })).toBe(true);
  expect(draftHasMenu({ up: true, folderCommands: true, noFolder: true })).toBe(true);
  // An older runner: no menu.
  expect(draftHasMenu({ up: true, noFolder: false, folderState: "exists" })).toBe(false);
  expect(draftHasMenu({ up: false, folderCommands: true, noFolder: true })).toBe(false);
  for (const folderState of ["missing", "error", "relative", undefined]) expect(draftHasMenu({ up: true, folderCommands: true, noFolder: false, folderState })).toBe(false);
});

test("a draft's menu leaves out Tether's commands for a session that isn't there yet", () => {
  const list = ["model", "effort", "mode", "plan", "rename", "clear", "new", "fork", "status", "diff", "copy", "export", "resume", "usage", "login"].map((name) => ({ name, description: "", tether: true }));
  const harness = [{ name: "compact", description: "" }, { name: "grill-me", description: "", skill: true }, { name: "hooks", description: "", terminal: "opens" as const }];
  expect(draftMenu([...list, ...harness]).map((c) => c.name)).toEqual(["model", "effort", "mode", "plan", "rename", "compact", "grill-me", "hooks"]);
});

test("a draft's Send: /plan <text> starts with its text in Plan mode (over.mode, before a render has the chip); else as typed", () => {
  expect(draftSend("claude", "/plan look at the parser", chips)).toEqual({ text: "look at the parser", over: { mode: "plan" } });
  expect(draftSend("claude", "hello", chips)).toEqual({ text: "hello" });
  // agy's /plan is its own: as typed, in the mode picked.
  expect(draftSend("antigravity", "/plan the refactor", chips)).toEqual({ text: "/plan the refactor" });
  // start() takes the mode from `over` first (DraftSession.tsx).
  const { readFileSync } = require("node:fs");
  const draft = readFileSync(require("node:path").join(import.meta.dir, "components/DraftSession.tsx"), "utf8") as string;
  expect(draft).toContain("permissionMode: o.over?.mode ?? s.mode");
  expect(draft).toContain("await start(go.text, staged, false, go.over ? { over: go.over } : {});");
});
