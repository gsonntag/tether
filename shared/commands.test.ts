import { describe, expect, test } from "bun:test";
import { commandMenu, findMode, groupLabel, groupOf, instantRoute, menuGroups, opensTerminalHint, TETHER_NAMES, theirs, withTetherCommands, menuMatches, menuPick, menuQuery, parseCommand, tetherRoute, type HarnessCommand } from "./commands";

const list: HarnessCommand[] = [
  { name: "posthog:compact-thing", description: "" },
  { name: "compact", description: "", args: "<instructions>" },
  { name: "recompute", description: "" },
  { name: "usage", description: "", aliases: ["cost"] },
];

describe("reading the box", () => {
  test("a command: a name at the start, then anything", () => {
    expect(parseCommand("/compact")).toEqual({ name: "compact", args: "" });
    expect(parseCommand("  /goal the tests pass\nand lint ")).toEqual({ name: "goal", args: "the tests pass\nand lint" });
    expect(parseCommand("/posthog:skill x")?.name).toBe("posthog:skill");
  });
  test("paths and prose aren't commands", () => {
    for (const t of ["/tmp/x", "/etc/hostname is a file", "/", "hello /compact", "//x"]) expect(parseCommand(t)).toBeUndefined();
  });
  test("the menu searches only while the box holds / and a name", () => {
    expect(menuQuery("/")).toBe("");
    expect(menuQuery("/go")).toBe("go");
    for (const t of ["/go ", "/tmp/x", "x/", "", "!/go"]) expect(menuQuery(t)).toBeUndefined();
  });
});

describe("the menu", () => {
  test("names starting with the search first, a plugin's after the session's own", () => {
    expect(menuMatches(list, "comp").map((c) => c.name)).toEqual(["compact", "recompute", "posthog:compact-thing"]);
    expect(menuMatches(list, "").at(-1)?.name).toBe("posthog:compact-thing");
  });
  test("the whole name comes first", () => {
    expect(menuMatches([{ name: "review-it", description: "" }, { name: "review", description: "" }], "review")[0]?.name).toBe("review");
  });
  test("an alias finds its command", () => {
    expect(menuMatches(list, "cos").map((c) => c.name)).toEqual(["usage"]);
  });
  test("Enter sends what takes nothing or is typed in full; a command that takes arguments waits", () => {
    const compact = list[1]!;
    expect(menuPick(compact, "/com", "Enter")).toBe("fill");
    expect(menuPick(compact, "/compact", "Enter")).toBe("send");
    expect(menuPick(list[2]!, "/re", "Enter")).toBe("send");
    expect(menuPick(list[2]!, "/re", "Tab")).toBe("fill");
    expect(menuPick(list[2]!, "/re", "tap")).toBe("fill");
  });
  test("/model and /effort are the header's; a bare /rename isn't", () => {
    expect(tetherRoute("model", "haiku")).toEqual({ setting: "model", value: "haiku" });
    expect(tetherRoute("effort", "")).toEqual({ setting: "effort" });
    expect(tetherRoute("rename", "")).toBeUndefined();
  });
  test("/mode takes the rest as the mode's name; bare, it says the mode", () => {
    expect(tetherRoute("mode", "accept edits")).toEqual({ setting: "mode", value: "accept edits" });
    expect(tetherRoute("mode", "")).toEqual({ setting: "mode" });
    expect(tetherRoute("permissions", "")).toBeUndefined();
    expect(tetherRoute("permissions", "", { mode: ["permissions"] })).toEqual({ setting: "mode" });
  });
  test("/plan is Plan mode only where the harness says so, and carries its text", () => {
    expect(tetherRoute("plan", "say hi")).toBeUndefined();
    expect(tetherRoute("plan", "", { plan: true })).toEqual({ plan: true });
    expect(tetherRoute("plan", "say hi\nand bye", { plan: true })).toEqual({ plan: true, then: "say hi\nand bye" });
  });
  test("/clear and /new start a fresh session everywhere; a harness adds its other names", () => {
    expect(tetherRoute("clear", "")).toEqual({ fresh: true });
    expect(tetherRoute("new", "Next step")).toEqual({ fresh: true, title: "Next step" });
    expect(tetherRoute("reset", "")).toBeUndefined();
    expect(tetherRoute("reset", "", { fresh: ["reset"] })).toEqual({ fresh: true });
  });
  test("a harness's other names for /model and /effort", () => {
    expect(tetherRoute("models", "x", { model: ["models"] })).toEqual({ setting: "model", value: "x" });
    expect(tetherRoute("variants", "", { effort: ["variants"] })).toEqual({ setting: "effort" });
  });
  test("a mode by its id or its name, case, spaces and dashes aside", () => {
    const modes = [{ id: "default", label: "Ask first" }, { id: "acceptEdits", label: "Accept edits" }, { id: "full-access", label: "Full access" }];
    expect(findMode(modes, "accept edits")?.id).toBe("acceptEdits");
    expect(findMode(modes, "ACCEPTEDITS")?.id).toBe("acceptEdits");
    expect(findMode(modes, "full access")?.id).toBe("full-access");
    expect(findMode(modes, "ask-first")?.id).toBe("default");
    expect(findMode(modes, "default")?.id).toBe("default");
    expect(findMode(modes, "nosuch")).toBeUndefined();
    expect(findMode(modes, "  ")).toBeUndefined();
  });
});

describe("a short command list", () => {
  const COMMANDS: HarnessCommand[] = [
    { name: "new", description: "Start a new chat" },
    { name: "clear", description: "Clear the chat and start over" },
  ];
  test("the menu offers both, filtered as typed; one without args sends on Enter", () => {
    expect(menuMatches(COMMANDS, "").map((c) => c.name)).toEqual(["new", "clear"]);
    expect(menuMatches(COMMANDS, "cl").map((c) => c.name)).toEqual(["clear"]);
    expect(menuPick(COMMANDS[0]!, "/new", "Enter")).toBe("send");
  });
});

describe("Tether's own commands in the menu", () => {
  const claude: HarnessCommand[] = [
    { name: "clear", description: "Clear conversation history", aliases: ["reset", "new"] },
    { name: "model", description: "Set the AI model", args: "[model]" },
    { name: "compact", description: "Compact" },
    { name: "permissions", description: "x" },
  ];
  const route = (n: string, a: string) => tetherRoute(n, a, { mode: ["permissions"], plan: true, fresh: ["reset"] });
  test("first, where the harness's route makes them Tether's; the rows they replace go", () => {
    const menu = withTetherCommands(claude, route);
    expect(menu.map((c) => c.name)).toEqual(["model", "effort", "mode", "plan", "rename", "clear", "new", "fork", "status", "diff", "rewind", "copy", "export", "resume", "usage", "login", "compact"]);
    expect(menu.find((c) => c.name === "clear")!.description).toContain("new session");
  });
  test("not /plan where it isn't Tether's, nor what needs the terminal", () => {
    const menu = withTetherCommands([{ name: "plan", description: "agy's workflow" }], (n, a) => (n === "config" ? { terminal: true } : tetherRoute(n, a)));
    expect(menu.filter((c) => c.name === "plan")).toEqual([{ name: "plan", description: "agy's workflow" }]);
    expect(withTetherCommands([{ name: "config", description: "c" }], (n) => (n === "config" ? { terminal: true } : undefined))).toEqual([{ name: "config", description: "c" }]);
  });
  test("a custom command or skill with a stand-in's name keeps its row, and Tether's goes; settings stay Tether's", () => {
    const list: HarnessCommand[] = [
      { name: "status", description: "Our deploy status", custom: true },
      { name: "export", description: "An export skill", skill: true },
      { name: "usage", description: "Claude Code's own" },
      { name: "model", description: "A custom /model", custom: true },
    ];
    const menu = withTetherCommands(list, route);
    expect(menu.filter((c) => ["status", "export", "usage", "model"].includes(c.name)).map((c) => c.description)).toEqual(["Switch the model; bare, say which it is", "Open Usage", "Our deploy status", "An export skill"]);
    expect(theirs({ status: true }, list[0])).toBe(true);
    expect(theirs({ act: "export" }, list[1])).toBe(true);
    expect(theirs({ act: "usage" }, list[2])).toBe(false);
    expect(theirs({ setting: "model" }, list[3])).toBe(false);
    expect(theirs({ status: true }, undefined)).toBe(false);
    expect(theirs({ terminal: true }, { name: "context", description: "" })).toBe(true);
  });
  test("a bare /mode finds /mode before /model, and sends on Enter", () => {
    const menu = withTetherCommands(claude, route);
    const hit = menuMatches(menu, "mode")[0]!;
    expect(hit.name).toBe("mode");
    expect(menuPick(hit, "/mode", "Enter")).toBe("send");
  });
});

describe("review round 2", () => {
  test("/clear and /new are named by the argument's first line", () => {
    expect(tetherRoute("new", "Part two\nmore notes")).toEqual({ fresh: true, title: "Part two" });
    expect(tetherRoute("clear", "\nonly later")).toEqual({ fresh: true });
  });
  test("OpenCode's /plan is its plan agent; agy's stays agy's", () => {
    expect(tetherRoute("plan", "", TETHER_NAMES.opencode)).toEqual({ plan: true });
    expect(tetherRoute("plan", "", TETHER_NAMES.antigravity)).toBeUndefined();
  });
  test("the menu's Tether rows get the harness's names as aliases, only those it routes", () => {
    const names = TETHER_NAMES.claude;
    const rows = withTetherCommands([], (n, a) => tetherRoute(n, a, names), names);
    expect(rows.find((c) => c.name === "mode")?.aliases).toEqual(["permissions"]);
    expect(rows.find((c) => c.name === "clear")?.aliases).toEqual(["reset"]);
    expect(rows.find((c) => c.name === "model")?.aliases).toBeUndefined();
    // A name the route doesn't make Tether's isn't an alias.
    expect(withTetherCommands([], (n, a) => tetherRoute(n, a), names).find((c) => c.name === "mode")?.aliases).toBeUndefined();
  });
  test("the aliases of the equivalents: /branch, /credits, /logout, and a harness's own", () => {
    const names = TETHER_NAMES.antigravity;
    const rows = withTetherCommands([], (n, a) => tetherRoute(n, a, names), names);
    expect(rows.find((c) => c.name === "fork")?.aliases).toEqual(["branch"]);
    expect(rows.find((c) => c.name === "usage")?.aliases).toEqual(["credits", "quota"]);
    expect(rows.find((c) => c.name === "login")?.aliases).toEqual(["logout"]);
    expect(rows.find((c) => c.name === "resume")?.aliases).toEqual(["switch"]);
    expect(rows.find((c) => c.name === "rewind")?.aliases).toEqual(["undo"]);
  });
});

describe("Tether's equivalents (SPEC §9 Commands)", () => {
  test("the same names on every harness", () => {
    expect(tetherRoute("fork", "")).toEqual({ fork: true });
    expect(tetherRoute("branch", "")).toEqual({ fork: true });
    expect(tetherRoute("resume", "the auth bug")).toEqual({ act: "sessions", arg: "the auth bug" });
    expect(tetherRoute("copy", "")).toEqual({ copy: 1 });
    expect(tetherRoute("copy", "2")).toEqual({ copy: 2 });
    expect(tetherRoute("copy", "0")).toEqual({ copy: 1 });
    expect(tetherRoute("copy", "words")).toEqual({ copy: 1 });
    expect(tetherRoute("diff", "")).toEqual({ act: "diff" });
    expect(tetherRoute("rewind", "")).toEqual({ act: "turn" });
    expect(tetherRoute("export", "x.md")).toEqual({ act: "export" });
    for (const n of ["usage", "credits"]) expect(tetherRoute(n, "")).toEqual({ act: "usage" });
    expect(tetherRoute("status", "")).toEqual({ status: true });
    for (const n of ["login", "logout"]) expect(tetherRoute(n, "")).toEqual({ act: "login" });
    for (const n of ["btw", "side"]) expect(tetherRoute(n, "why?")).toEqual({ act: "side", arg: "why?" });
    expect(tetherRoute("undo", "")).toBeUndefined();
  });
  test("a harness's own names for them, the ones it keeps, and the ones asked about first", () => {
    const names = { resume: ["switch"], turn: ["undo"], usage: ["quota"], confirm: { ultrareview: "It costs." }, own: ["diff"] };
    expect(tetherRoute("switch", "", names)).toEqual({ act: "sessions" });
    expect(tetherRoute("undo", "", names)).toEqual({ act: "turn" });
    expect(tetherRoute("quota", "", names)).toEqual({ act: "usage" });
    expect(tetherRoute("ultrareview", "", names)).toEqual({ confirm: "It costs." });
    expect(tetherRoute("diff", "", names)).toBeUndefined();
  });
  test("answered at once even mid-turn: only what changes nothing and reaches no harness", () => {
    for (const r of [{ act: "diff" }, { copy: 1 }, { status: true }, { folder: true }, { confirm: "x" }] as const) expect(instantRoute(r)).toBe(true);
    for (const r of [{ fork: true }, { fresh: true }, { plan: true }, { setting: "model" }, { harness: "undo" }, { terminal: true }] as const) expect(instantRoute(r)).toBe(false);
  });
  test("a command asked about first keeps its own row in the menu", () => {
    const menu = withTetherCommands([{ name: "ultrareview", description: "Cloud review" }], (n, a) => tetherRoute(n, a, { confirm: { ultrareview: "It costs." } }));
    expect(menu.find((c) => c.name === "ultrareview")).toEqual({ name: "ultrareview", description: "Cloud review" });
  });
});

describe("the menu in sections, and the terminal's own (C3)", () => {
  const harness: HarnessCommand[] = [
    { name: "compact", description: "" },
    { name: "context", description: "" },
    { name: "doctor", description: "listed by the harness" },
    { name: "code-review", description: "", skill: true },
    { name: "commit-it", description: "", custom: true },
  ];
  const terminal: HarnessCommand[] = [
    { name: "doctor", description: "Health-check", terminal: "opens" },
    { name: "hooks", description: "Hooks", terminal: "opens", typed: true },
    { name: "config", description: "Settings", terminal: "needs" },
  ];
  const names = TETHER_NAMES.claude;
  const menu = commandMenu(harness, (n, a) => tetherRoute(n, a, names), terminal, names);

  test("Tether's own first and marked; the harness's list; its terminal-only ones marked or added", () => {
    expect(menu[0]).toMatchObject({ name: "model", tether: true });
    expect(menu.find((c) => c.name === "doctor")).toEqual({ name: "doctor", description: "listed by the harness", terminal: "opens" });
    expect(menu.find((c) => c.name === "hooks")).toMatchObject({ terminal: "opens", typed: true });
    expect(menu.find((c) => c.name === "config")?.terminal).toBe("needs");
    expect(menu.filter((c) => c.name === "doctor")).toHaveLength(1);
    // A row the harness lists too takes the terminal list's `typed` as well as `terminal`: typed when it says so, else not.
    const both = commandMenu([{ name: "hooks", description: "listed" }, { name: "doctor", description: "listed", typed: true }], undefined, terminal);
    expect(both.find((c) => c.name === "hooks")).toEqual({ name: "hooks", description: "listed", terminal: "opens", typed: true });
    expect(both.find((c) => c.name === "doctor")).toEqual({ name: "doctor", description: "listed", terminal: "opens" });
    // With no route (an older adapter), no Tether rows.
    expect(commandMenu(harness, undefined, terminal).some((c) => c.tether)).toBe(false);
  });

  test("sections in order: Tether, the harness's, skills, custom; each by the best match", () => {
    expect(["tether", "harness", "skill", "custom"].map((g) => groupLabel(g as any, "Claude Code"))).toEqual(["Tether", "Claude Code", "Skills", "Custom commands"]);
    const { items, starts } = menuGroups(menu, "co");
    expect(starts.map((s) => s.group)).toEqual(["tether", "harness", "skill", "custom"]);
    expect(items.slice(starts[1]!.at, starts[2]!.at).map((c) => c.name)).toEqual(["compact", "context", "config"]);
    expect(items.map(groupOf)).toEqual([...items.map(groupOf)].sort((a, b) => ["tether", "harness", "skill", "custom"].indexOf(a) - ["tether", "harness", "skill", "custom"].indexOf(b)));
  });

  test("the box starts on the best match, even in a later section: a whole name typed is what Enter picks", () => {
    const g = menuGroups(menu, "compact");
    expect(g.items[g.active]?.name).toBe("compact");
    const h = menuGroups(menu, "hooks");
    expect(h.items[h.active]?.name).toBe("hooks");
    const e = menuGroups([], "x");
    expect(e).toEqual({ items: [], starts: [], active: 0 });
  });

  test("picking a terminal's own: it opens there (C), or only says it needs the terminal (D); Tab only fills the box", () => {
    for (const k of ["Enter", "tap"] as const) {
      expect(menuPick({ name: "hooks", description: "", terminal: "opens" }, "/ho", k)).toBe("terminal");
      expect(menuPick({ name: "config", description: "", terminal: "needs" }, "/config", k)).toBe("needs");
    }
    expect(menuPick({ name: "hooks", description: "", terminal: "opens" }, "/ho", "Tab")).toBe("fill");
    expect(menuPick({ name: "config", description: "", terminal: "needs" }, "/co", "Tab")).toBe("fill");
  });

  test("what the box says after an \"opens\" pick: typed there for you to run (never Enter), or for you to type", () => {
    expect(opensTerminalHint({ name: "hooks", description: "", terminal: "opens", typed: true }, "Claude Code")).toBe("/hooks is typed in Claude Code's terminal: press Enter there to run it.");
    expect(opensTerminalHint({ name: "mcp", description: "", terminal: "opens" }, "Codex")).toBe("Type /mcp in Codex's terminal.");
  });
});

test("an empty search starts on the first entry; a search on the first that matches as well as any", () => {
  const list: HarnessCommand[] = [{ name: "btw", description: "", tether: true }, { name: "model", description: "", tether: true }, { name: "compact", description: "" }, { name: "commit", description: "", custom: true }];
  expect(menuGroups(list, "").active).toBe(0);
  const g = menuGroups(list, "com");
  expect(g.items[g.active]?.name).toBe("compact");
  const e = menuGroups(list, "commit");
  expect(e.items[e.active]?.name).toBe("commit");
});
