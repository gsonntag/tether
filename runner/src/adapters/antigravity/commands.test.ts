import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGY_TERMINAL_COMMANDS, agyCommandList } from "./commands";
import { commandsIn, keepCommands, keptCommands } from "./commandStore";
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

test("its advertised list: its workflows and /usage are its own, the rest skills", () => {
  const list = agyCommandList([{ name: "goal", description: "Run until done" }, { name: "plan" }, { name: "usage" }, { name: "cloudflare", description: "A skill" }]);
  expect(list).toEqual([
    { name: "goal", description: "Run until done" },
    { name: "plan", description: "" },
    { name: "usage", description: "" },
    { name: "cloudflare", description: "A skill", skill: true },
  ]);
});

test("its TUI-only commands for the menu: never Tether's own; settings only say so", () => {
  for (const c of AGY_TERMINAL_COMMANDS) {
    const r = route(c.name);
    expect(r === undefined || "terminal" in r).toBe(true);
  }
  expect(AGY_TERMINAL_COMMANDS.find((c) => c.name === "config")?.terminal).toBe("needs");
  expect(AGY_TERMINAL_COMMANDS.find((c) => c.name === "context")?.terminal).toBe("opens");
  // Typed for you only where it just shows a panel (1.5.32); the rest you type there.
  // Typing for you is off for now: nothing is typed.
  expect(AGY_TERMINAL_COMMANDS.filter((c) => c.typed).map((c) => c.name)).toEqual([]);
  for (const n of ["add-dir", "agents", "artifact", "mcp", "open", "projects"]) expect(AGY_TERMINAL_COMMANDS.find((c) => c.name === n)).toEqual(expect.objectContaining({ terminal: "opens" }));
  for (const n of ["add-dir", "agents", "artifact", "mcp", "open", "projects"]) expect(AGY_TERMINAL_COMMANDS.find((c) => c.name === n)?.typed).toBeUndefined();
});

test("a folder with no session: what a session there last listed, never another folder's; kept across restarts; never a new conversation", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "tether-agy-cmds-")), "antigravity-commands.json");
  commandsIn(file);
  try {
    expect(keptCommands("/a")).toEqual([]);
    keepCommands([{ name: "goal" }, { name: "a-skill", description: "A's" }], "/a");
    keepCommands([{ name: "goal" }, { name: "b-skill" }], "/b");
    // A reader's list (no folder) isn't any folder's.
    keepCommands([{ name: "goal" }, { name: "r" }]);
    expect(keptCommands("/a").map((c) => c.name)).toEqual(["goal", "a-skill"]);
    // A folder no session listed for: nothing, not the latest from another folder.
    expect(keptCommands("/c")).toEqual([]);
    // A restart: read back from the file.
    commandsIn(file);
    expect(keptCommands("/b").map((c) => c.name)).toEqual(["goal", "b-skill"]);
    expect(JSON.parse(readFileSync(file, "utf8")).folders["/a"].list).toEqual([{ name: "goal" }, { name: "a-skill", description: "A's" }]);
    // Through the adapter, with no driver: from here, marked.
    expect(await antigravityAdapter.listCommands!("/a")).toEqual([{ name: "goal", description: "" }, { name: "a-skill", description: "A's", skill: true }]);
    // At most 50 folders.
    for (let i = 0; i < 60; i++) keepCommands([{ name: `c${i}` }], `/f${i}`);
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).folders).length).toBe(50);
  } finally {
    commandsIn(undefined);
  }
});
