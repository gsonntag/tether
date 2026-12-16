import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HarnessCommand } from "../../shared/commands";
import { terminalPick } from "./terminalPick";

const typed: HarnessCommand = { name: "hooks", description: "", terminal: "opens", typed: true };
const yours: HarnessCommand = { name: "mcp", description: "", terminal: "opens" };
const needs: HarnessCommand = { name: "config", description: "", terminal: "needs" };

test("an opens pick opens the terminal and says what happens there; a needs pick only says so", () => {
  const opened: string[] = [];
  const open = (c: HarnessCommand) => void opened.push(c.name);
  expect(terminalPick(typed, "terminal", "Claude Code", open)).toBe("/hooks is typed in Claude Code's terminal: press Enter there to run it.");
  expect(terminalPick(yours, "terminal", "Codex", open)).toBe("Type /mcp in Codex's terminal.");
  expect(terminalPick(needs, "needs", "Claude Code", open)).toBe("/config needs the terminal: open Claude Code's terminal from ⋯ and type it there.");
  expect(opened).toEqual(["hooks", "mcp"]);
  // No terminal here: it only needs one.
  expect(terminalPick(typed, "terminal", "Claude Code")).toContain("/hooks needs the terminal");
  // The page's own word wins (a draft: nothing starts for one it can't type).
  expect(terminalPick(yours, "terminal", "Codex", () => "Start it first.")).toBe("Start it first.");
});

test("the box empties on a terminal pick, before the hint (Composer.tsx)", () => {
  const composer = readFileSync(join(import.meta.dir, "components/Composer.tsx"), "utf8");
  expect(composer).toMatch(/if \(how === "terminal" \|\| how === "needs"\) \{\n\s+setMenuClosed\(true\);\n\s+change\(""\);\n[^\n]*\n\s+return setHint\(terminalPick\(c, how, harnessLabel \?\? agent, onTerminalCommand\)\);/);
});
