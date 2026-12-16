// From real runs on Claude Code 2.1.316 (fixtures/commands*.j*, scratch project).

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Sink } from "../../core/adapter";
import { Transcript } from "../../core/transcript";
import { CLAUDE_TERMINAL_COMMANDS, claudeCommandRoute, commandList, isTuiCommand, lastGoalStatus } from "./commands";
import { ClaudeStream } from "./stream";
import { userMessage } from "./content";

const raw = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/commands-list.json"), "utf8"));
const frames = readFileSync(join(import.meta.dir, "fixtures/commands.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
function fakeSink() {
  const t = new Transcript();
  const sink = { event: (e: any) => t.apply(e), message: (id: string) => t.get(id), state() {}, request: async () => ({ allow: true }), subagent: () => sink } as unknown as Sink;
  return { ...sink, event: sink.event, msgs: () => t.messages } as Sink & { msgs(): any[] };
}
const texts = (msgs: any[]) => msgs.filter((m) => m.role === "notice").map((m) => m.parts[0].text);

describe("the list", () => {
  const list = commandList(raw, new Set(["grilling"]), new Set(["code-review"]));
  const names = list.map((c) => c.name);
  test("what Claude Code reports, without internals, config or what it says only suits a terminal", () => {
    expect(names).toContain("compact");
    expect(names).toContain("goal");
    expect(names.some((n) => n.startsWith("__"))).toBe(false);
    expect(names).not.toContain("config");
    expect(names).not.toContain("code-review");
  });
  test("/goal takes a condition, though its non-interactive row has no hint", () => {
    expect(list.find((c) => c.name === "goal")?.args).toBe("[<condition> | clear]");
  });
  test("a command that isn't Claude Code's own (builtin) is marked custom; with no marks at all, none is", () => {
    const rows = [
      { name: "usage", description: "Show usage", argumentHint: "", builtin: true },
      { name: "status", description: "Our deploy status", argumentHint: "" },
      { name: "grilling", description: "Grill", argumentHint: "" },
    ];
    const marked = commandList(rows as any, new Set(["grilling"]));
    expect(marked.map((c) => [c.name, !!c.custom, !!c.skill])).toEqual([["usage", false, false], ["status", true, false], ["grilling", false, true]]);
    const old = commandList(rows.map(({ builtin: _b, ...r }) => r) as any, new Set());
    expect(old.some((c) => c.custom)).toBe(false);
  });
  test("skills are marked, an argument hint kept", () => {
    expect(list.find((c) => c.name === "grilling")?.skill).toBe(true);
    expect(list.find((c) => c.name === "compact")?.args).toBeTruthy();
  });
});

test("what stays out of the chat's reach", () => {
  for (const n of ["config", "install", "plugin"]) expect(claudeCommandRoute(n, "")).toEqual({ terminal: true });
  expect(claudeCommandRoute("model", "haiku")).toEqual({ setting: "model", value: "haiku" });
  expect(claudeCommandRoute("compact", "")).toBeUndefined();
});

test("Tether's own: /plan is Plan mode, /mode and /permissions the mode, /clear /new /reset a fresh session", () => {
  expect(claudeCommandRoute("plan", "")).toEqual({ plan: true });
  expect(claudeCommandRoute("plan", "say hi")).toEqual({ plan: true, then: "say hi" });
  expect(claudeCommandRoute("mode", "default")).toEqual({ setting: "mode", value: "default" });
  expect(claudeCommandRoute("permissions", "")).toEqual({ setting: "mode" });
  for (const n of ["clear", "new", "reset"]) expect(claudeCommandRoute(n, "")).toEqual({ fresh: true });
  expect(claudeCommandRoute("clear", "Part two")).toEqual({ fresh: true, title: "Part two" });
  expect(claudeCommandRoute("effort", "high")).toEqual({ setting: "effort", value: "high" });
  expect(claudeCommandRoute("rename", "x")).toEqual({ setting: "title", value: "x" });
});

test("Tether's equivalents: /fork /branch, /resume, /copy [n], /diff, /rewind, /export, /usage /cost /stats, /status, /login /logout, /btw", () => {
  for (const n of ["fork", "branch"]) expect(claudeCommandRoute(n, "")).toEqual({ fork: true });
  expect(claudeCommandRoute("resume", "auth bug")).toEqual({ act: "sessions", arg: "auth bug" });
  expect(claudeCommandRoute("copy", "")).toEqual({ copy: 1 });
  expect(claudeCommandRoute("copy", "3")).toEqual({ copy: 3 });
  expect(claudeCommandRoute("diff", "")).toEqual({ act: "diff" });
  expect(claudeCommandRoute("rewind", "")).toEqual({ act: "turn" });
  expect(claudeCommandRoute("export", "out.md")).toEqual({ act: "export" });
  for (const n of ["usage", "cost", "stats", "credits"]) expect(claudeCommandRoute(n, "")).toEqual({ act: "usage" });
  expect(claudeCommandRoute("status", "")).toEqual({ status: true });
  for (const n of ["login", "logout"]) expect(claudeCommandRoute(n, "")).toEqual({ act: "login" });
  expect(claudeCommandRoute("btw", "why?")).toEqual({ act: "side", arg: "why?" });
  // Claude Code has no /undo of its own: it goes to Claude Code (which refuses it).
  expect(claudeCommandRoute("undo", "")).toBeUndefined();
});

test("/ultrareview and /usage-credits (/extra-usage) are asked about first (decision 4)", () => {
  for (const n of ["ultrareview", "usage-credits", "extra-usage"]) expect(claudeCommandRoute(n, "")).toMatchObject({ confirm: expect.stringContaining("account") });
  expect((claudeCommandRoute("ultrareview", "") as { confirm: string }).confirm).toContain("$5–25");
});

test("a TUI-only command is a command (it waits for a running turn), whatever Claude Code's own list says", () => {
  for (const t of ["/diff", "/resume", "/status", "/export out.md", "/config", "/doctor"]) expect(isTuiCommand(t, new Set(["doctor"]))).toBe(true);
  for (const t of ["/compact", "/nosuch", "/tmp/x", "plain words"]) expect(isTuiCommand(t, new Set(["doctor"]))).toBe(false);
});

describe("what commands say", () => {
  const replay = (host: object = {}) => {
    const sink = fakeSink();
    const s = new ClaudeStream(sink, { nativeId: "n", ...host });
    for (const m of frames) s.handle(m);
    return { sink, s };
  };
  test("output, refusals in Tether's words, why Claude goes on, and its limit", () => {
    const said = texts(replay().sink.msgs());
    expect(said.some((t) => t.startsWith("## Context Usage"))).toBe(true);
    expect(said.some((t) => t.startsWith("Goal set:"))).toBe(true);
    expect(said).toContain("/help needs the terminal.");
    expect(said.some((t) => t.startsWith("Not done yet: Only the first assistant message"))).toBe(true);
    expect(said).toContain("Claude Code ended the turn: a Stop hook kept it going too many times.");
    expect(said).toContain("Context compacted.");
  });
  test("a goal met shows from the store, once", async () => {
    const { sink, s } = replay({ goalStatus: async () => ({ uuid: "g1", met: true, reason: "It said mango." }) });
    s.handle({ type: "result", subtype: "success", session_id: "n" });
    await Bun.sleep(5);
    s.handle({ type: "result", subtype: "success", session_id: "n" });
    await Bun.sleep(5);
    expect(texts(sink.msgs()).filter((t) => t === "Goal met: It said mango.")).toHaveLength(1);
  });
  test("the store reads the same", () => {
    expect(userMessage("<goal-met>It said mango.</goal-met>", "g1", 1)?.parts[0]).toEqual({ type: "text", text: "Goal met: It said mango." });
    expect(userMessage("Stop hook feedback:\n[cond]: not yet", "u", 1, { isMeta: true })?.parts[0]).toEqual({ type: "text", text: "Not done yet: not yet" });
  });
});

test("the last evaluation in the store, not its opening sentinel", async () => {
  const f = join(mkdtempSync(join(tmpdir(), "goal-")), "s.jsonl");
  const line = (uuid: string, attachment: object) => JSON.stringify({ type: "attachment", uuid, attachment });
  writeFileSync(f, [line("a", { type: "goal_status", met: false, sentinel: true, condition: "c" }), line("b", { type: "goal_status", met: true, reason: "done", condition: "c" }), line("c", { type: "goal_status", met: false, sentinel: true, condition: "d" })].join("\n") + "\n");
  expect(await lastGoalStatus(f)).toEqual({ uuid: "b", met: true, reason: "done" });
  expect(await lastGoalStatus(undefined)).toBeUndefined();
});

describe("the menu's sections and the terminal's own (C3)", () => {
  const list = commandList(raw, new Set(["grilling", "agents-sdk"]));
  test("a command Claude Code doesn't call its own (builtin) is custom; skills are skills", () => {
    expect(list.find((c) => c.name === "posthog:llma-cc-ingest")?.custom).toBe(true);
    expect(list.find((c) => c.name === "grilling")).toMatchObject({ skill: true });
    expect(list.find((c) => c.name === "grilling")?.custom).toBeUndefined();
    expect(list.find((c) => c.name === "compact")?.custom).toBeUndefined();
    // An older Claude Code that marks nothing: nothing is called custom.
    expect(commandList(raw.map(({ builtin: _b, ...c }: any) => c), new Set()).some((c) => c.custom)).toBe(false);
  });
  test("what's no use in the menu is left out: color, focus, reload-plugins, heapdump, removed ones", () => {
    const more = commandList([...raw, ...["color", "focus", "reload-plugins", "heapdump", "workflow-launch-exec"].map((name) => ({ name, description: "x", argumentHint: "", builtin: true })), { name: "agents", description: "(removed) use /x", argumentHint: "", builtin: true }], new Set());
    for (const n of ["color", "focus", "reload-plugins", "heapdump", "workflow-launch-exec", "agents"]) expect(more.some((c) => c.name === n)).toBe(false);
  });
  test("its TUI-only commands: each once, marked, never one Tether answers itself; the account ones only say so", () => {
    const names = CLAUDE_TERMINAL_COMMANDS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const c of CLAUDE_TERMINAL_COMMANDS) {
      expect(c.terminal === "opens" || c.terminal === "needs").toBe(true);
      const r = claudeCommandRoute(c.name, "");
      expect(r === undefined || "terminal" in r).toBe(true);
    }
    for (const n of ["config", "plugin", "install", "upgrade", "bug", "cd"]) expect(CLAUDE_TERMINAL_COMMANDS.find((c) => c.name === n)?.terminal).toBe("needs");
    for (const n of ["doctor", "hooks", "skills", "memory"]) expect(CLAUDE_TERMINAL_COMMANDS.find((c) => c.name === n)?.terminal).toBe("opens");
    // Typed into its box for you (its screen is read), never with Enter: only the ones that just open a dialog or a list (2.1.348).
    // Typing for you is off for now: nothing is typed; the candidates stay listed for later.
    expect(CLAUDE_TERMINAL_COMMANDS.filter((c) => c.typed).map((c) => c.name)).toEqual([]);
    expect(CLAUDE_TERMINAL_COMMANDS.filter((c) => c.typed).every((c) => c.terminal === "opens")).toBe(true);
    // A prompt command whose turn edits settings and memory, a skill (a turn): they open the terminal, but you type them.
    for (const n of ["doctor", "claude-in-chrome"]) expect(CLAUDE_TERMINAL_COMMANDS.find((c) => c.name === n)).toMatchObject({ terminal: "opens" });
    for (const n of ["doctor", "claude-in-chrome"]) expect(CLAUDE_TERMINAL_COMMANDS.find((c) => c.name === n)?.typed).toBeUndefined();
    // A turn writing settings, a cloud agent pushing (spending, unasked), a swapped conversation, Chrome's global settings: never typed.
    for (const n of ["statusline", "autofix-pr", "teleport", "chrome"]) expect(CLAUDE_TERMINAL_COMMANDS.find((c) => c.name === n)?.terminal).toBe("needs");
    // Pointless or unsafe in Tether: not in the menu at all.
    for (const n of ["theme", "vim", "color", "buddy", "exit", "remote-control", "login", "logout"]) expect(names).not.toContain(n);
  });
});
