import { expect, test } from "bun:test";
import { isTuiCommand } from "./commands";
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

test("its TUI's own commands need the terminal: they never reach the model as text", () => {
  for (const n of ["undo", "redo", "compact", "sessions", "themes", "diff", "export"]) expect(route(n)).toEqual({ terminal: true });
});

test("its TUI's commands are commands (they wait for a running turn); paths and prose aren't", () => {
  for (const t of ["/undo", "/compact", "/sessions", "/themes"]) expect(isTuiCommand(t)).toBe(true);
  for (const t of ["/review", "/tmp/x", "undo"]) expect(isTuiCommand(t)).toBe(false);
});
