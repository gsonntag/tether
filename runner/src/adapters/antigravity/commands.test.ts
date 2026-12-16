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
  for (const n of ["plan", "goal", "compact", "usage", "grill-me"]) expect(route(n, "x")).toBeUndefined();
});

test("agy's TUI commands ACP doesn't advertise need the terminal (they'd reach the model as text)", () => {
  for (const n of ["diff", "copy", "resume", "switch", "rewind", "undo", "fork", "branch", "context", "credits", "theme"]) expect(route(n)).toEqual({ terminal: true });
});
