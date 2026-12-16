import { expect, test } from "bun:test";
import { isTuiCommand, OPENCODE_TERMINAL_COMMANDS } from "./commands";
import { opencodeAdapter } from "./index";

const route = (n: string, a = "") => opencodeAdapter.commandRoute!(n, a);

test("Tether's own on OpenCode, by its names too: /models /mo, /variants, /agents", () => {
  for (const n of ["model", "models", "mo"]) expect(route(n, "anthropic/x")).toEqual({ setting: "model", value: "anthropic/x" });
  for (const n of ["effort", "variants"]) expect(route(n, "high")).toEqual({ setting: "effort", value: "high" });
  for (const n of ["mode", "agents"]) expect(route(n)).toEqual({ setting: "mode" });
  expect(route("agents", "plan")).toEqual({ setting: "mode", value: "plan" });
  expect(route("rename", "T")).toEqual({ setting: "title", value: "T" });
  for (const n of ["new", "clear"]) expect(route(n)).toEqual({ fresh: true });
});

test("the server's commands and the rest go to OpenCode; /plan is its plan agent (Tether's Plan mode)", () => {
  for (const n of ["init", "review", "permissions"]) expect(route(n)).toBeUndefined();
  expect(route("plan")).toEqual({ plan: true });
});

test("its own /undo /redo are its server's; /compact /summarize go to the driver; its other TUI-only ones need the terminal", () => {
  expect(route("undo")).toEqual({ harness: "undo" });
  expect(route("redo")).toEqual({ harness: "redo" });
  for (const n of ["compact", "summarize"]) expect(route(n)).toBeUndefined();
  for (const n of ["themes", "timeline", "connect", "editor"]) expect(route(n)).toEqual({ terminal: true });
});

test("Tether's equivalents, by OpenCode's names too: /sessions /continue, /fork, /copy, /export, /diff, /status", () => {
  for (const n of ["resume", "sessions", "continue"]) expect(route(n)).toEqual({ act: "sessions" });
  expect(route("fork")).toEqual({ fork: true });
  expect(route("copy")).toEqual({ copy: 1 });
  expect(route("export")).toEqual({ act: "export" });
  expect(route("diff")).toEqual({ act: "diff" });
  expect(route("status")).toEqual({ status: true });
});

test("its TUI's commands are commands (they wait for a running turn); paths and prose aren't", () => {
  for (const t of ["/undo", "/compact", "/sessions", "/themes"]) expect(isTuiCommand(t)).toBe(true);
  for (const t of ["/review", "/tmp/x", "undo"]) expect(isTuiCommand(t)).toBe(false);
});

test("its TUI-only commands for the menu: never Tether's own; providers, updates and moves only say so", () => {
  for (const c of OPENCODE_TERMINAL_COMMANDS) {
    const r = route(c.name);
    expect(r === undefined || "terminal" in r).toBe(true);
  }
  for (const n of ["connect", "update", "move", "org"]) expect(OPENCODE_TERMINAL_COMMANDS.find((c) => c.name === n)?.terminal).toBe("needs");
  expect(OPENCODE_TERMINAL_COMMANDS.find((c) => c.name === "mcps")?.terminal).toBe("opens");
  expect(OPENCODE_TERMINAL_COMMANDS.some((c) => c.typed)).toBe(false);
});
