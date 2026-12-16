import { expect, test } from "bun:test";
import { CODEX_TERMINAL_COMMANDS, codexCommandRoute } from "./commands";

test("Tether's own on Codex: /plan is Plan mode (its collaboration mode), /permissions the mode, /new and /clear a fresh session", () => {
  expect(codexCommandRoute("plan", "")).toEqual({ plan: true });
  expect(codexCommandRoute("plan", "look at x")).toEqual({ plan: true, then: "look at x" });
  expect(codexCommandRoute("permissions", "")).toEqual({ setting: "mode" });
  expect(codexCommandRoute("mode", "full access")).toEqual({ setting: "mode", value: "full access" });
  expect(codexCommandRoute("new", "")).toEqual({ fresh: true });
  expect(codexCommandRoute("clear", "")).toEqual({ fresh: true });
  expect(codexCommandRoute("model", "gpt-x")).toEqual({ setting: "model", value: "gpt-x" });
  expect(codexCommandRoute("rename", "y")).toEqual({ setting: "title", value: "y" });
});

test("Tether's equivalents on Codex: /fork /resume /copy /diff /export /usage /status /logout /side, /pwd the folder", () => {
  expect(codexCommandRoute("fork", "")).toEqual({ fork: true });
  expect(codexCommandRoute("resume", "")).toEqual({ act: "sessions" });
  expect(codexCommandRoute("copy", "")).toEqual({ copy: 1 });
  expect(codexCommandRoute("diff", "")).toEqual({ act: "diff" });
  expect(codexCommandRoute("export", "")).toEqual({ act: "export" });
  expect(codexCommandRoute("usage", "")).toEqual({ act: "usage" });
  expect(codexCommandRoute("status", "")).toEqual({ status: true });
  expect(codexCommandRoute("logout", "")).toEqual({ act: "login" });
  expect(codexCommandRoute("side", "why?")).toEqual({ act: "side", arg: "why?" });
  expect(codexCommandRoute("pwd", "")).toEqual({ folder: true });
});

test("TUI screens the app-server has no call for still need the terminal; its own calls go on", () => {
  for (const n of ["init", "mcp", "ps", "stop", "theme", "archive", "worktree"]) expect(codexCommandRoute(n, "")).toEqual({ terminal: true });
  for (const n of ["compact", "review", "goal"]) expect(codexCommandRoute(n, "")).toBeUndefined();
});

test("every TUI command of 0.177.4 that used to reach the model as text is Tether's or needs the terminal; /init needs the terminal (decision 5)", () => {
  const toModel = ["presets", "daybreak", "ide", "vim", "approve", "memories", "import", "hooks", "archive", "delete", "worktree", "init", "config", "recap", "voice", "agents", "side", "export", "raw", "tui", "daemon", "rc", "warnings", "cd", "pwd", "pets", "feedback", "subagents"];
  expect(toModel).toHaveLength(28);
  for (const n of toModel) expect(codexCommandRoute(n, "")).toBeDefined();
  expect(codexCommandRoute("init", "")).toEqual({ terminal: true });
});

test("its TUI-only commands for the menu: each once, never Tether's own; /init (it writes AGENTS.md), account and thread-taking ones only say so", () => {
  const names = CODEX_TERMINAL_COMMANDS.map((c) => c.name);
  expect(new Set(names).size).toBe(names.length);
  for (const c of CODEX_TERMINAL_COMMANDS) {
    const r = codexCommandRoute(c.name, "");
    expect(r === undefined || "terminal" in r).toBe(true);
  }
  for (const n of ["init", "config", "plugins", "archive", "delete", "worktree", "cd", "rc", "approve", "recap", "stop", "presets"]) expect(CODEX_TERMINAL_COMMANDS.find((c) => c.name === n)?.terminal).toBe("needs");
  // Codex's screen isn't read: nothing is typed for you, the terminal only opens.
  expect(CODEX_TERMINAL_COMMANDS.some((c) => c.typed)).toBe(false);
  for (const n of ["vim", "theme", "pets", "exit", "logout"]) expect(names).not.toContain(n);
});
