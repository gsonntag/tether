import { expect, test } from "bun:test";
import { antigravityAdapter } from "./index";

const route = (n: string, a = "") => antigravityAdapter.commandRoute!(n, a);

test("Tether's own on Antigravity: /model, /effort, /rename, /mode and /permissions, /clear and /new", () => {
  expect(route("model", "gemini-x")).toEqual({ setting: "model", value: "gemini-x" });
  expect(route("effort")).toEqual({ setting: "effort" });
  expect(route("rename", "A title")).toEqual({ setting: "title", value: "A title" });
  expect(route("mode", "accept edits")).toEqual({ setting: "mode", value: "accept edits" });
  expect(route("permissions")).toEqual({ setting: "mode" });
  expect(route("clear")).toEqual({ fresh: true });
  expect(route("new", "x")).toEqual({ fresh: true, title: "x" });
});

test("/plan is agy's own planning workflow: it goes to agy, as its workflows and skills do", () => {
  for (const n of ["plan", "goal", "compact", "grill-me"]) expect(route(n, "x")).toBeUndefined();
});

test("agy's TUI commands ACP doesn't advertise and Tether has no equivalent for need the terminal", () => {
  for (const n of ["context", "theme", "artifact", "projects", "mcp"]) expect(route(n)).toEqual({ terminal: true });
});

test("Tether's equivalents, by agy's names too: /fork /branch, /resume /switch, /rewind /undo, /usage /quota /credits, /copy, /diff", () => {
  for (const n of ["fork", "branch"]) expect(route(n)).toEqual({ fork: true });
  for (const n of ["resume", "switch"]) expect(route(n)).toEqual({ act: "sessions" });
  for (const n of ["rewind", "undo"]) expect(route(n)).toEqual({ act: "turn" });
  for (const n of ["usage", "quota", "credits"]) expect(route(n)).toEqual({ act: "usage" });
  expect(route("copy", "2")).toEqual({ copy: 2 });
  expect(route("diff")).toEqual({ act: "diff" });
  expect(route("btw", "why")).toEqual({ act: "side", arg: "why" });
  expect(route("status")).toEqual({ status: true });
  expect(route("logout")).toEqual({ act: "login" });
});
