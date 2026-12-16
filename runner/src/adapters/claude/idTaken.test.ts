import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeIdTaken, claudeNeverStarted, claudeSessionInfo } from "./discovery";

// A new session started in Claude Code's terminal where only a local command was typed (/hooks):
// Claude 2.1.348 stores it, as below, but no list shows it.
const ID = "d2569526-cde7-46bd-b0f8-4025b05f7798";
const CWD = "/tmp/tether-idtaken-folder";
let home: string;
let before: string | undefined;

beforeAll(() => {
  before = process.env.CLAUDE_CONFIG_DIR;
  home = mkdtempSync(join(tmpdir(), "tether-claude-"));
  process.env.CLAUDE_CONFIG_DIR = home;
  const dir = join(home, "projects", CWD.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const lines = [
    { type: "mode", mode: "normal", sessionId: ID },
    { type: "permission-mode", permissionMode: "default", sessionId: ID },
    { parentUuid: null, isSidechain: false, type: "system", subtype: "local_command", content: "<command-name>/hooks</command-name>\n            <command-message>hooks</command-message>\n            <command-args></command-args>", level: "info", timestamp: "2026-12-16T09:46:03.075Z", uuid: "6db0df67-7d41-4566-9b43-f00475e46b0e", isMeta: false, cwd: CWD, sessionId: ID, version: "2.1.348" },
    { parentUuid: "6db0df67-7d41-4566-9b43-f00475e46b0e", isSidechain: false, type: "system", subtype: "local_command", content: "<local-command-stdout>Hooks dialog dismissed</local-command-stdout>", level: "info", timestamp: "2026-12-16T09:46:03.075Z", uuid: "665f538c-cef4-4e1b-9375-aa786decf122", isMeta: false, cwd: CWD, sessionId: ID, version: "2.1.348" },
    { type: "last-prompt", leafUuid: "665f538c-cef4-4e1b-9375-aa786decf122", sessionId: ID },
  ];
  writeFileSync(join(dir, `${ID}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
});

afterAll(() => {
  if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = before;
  rmSync(home, { recursive: true, force: true });
});

test("a store with only a local command: no list shows it, yet its id is taken", async () => {
  expect(await claudeSessionInfo(ID, CWD)).toBeUndefined();
  expect(await claudeNeverStarted(ID, CWD)).toBe(true);
  expect(await claudeIdTaken(ID, CWD)).toBe(true);
  // Found by its id even from another folder (a session moved, a worktree).
  expect(await claudeIdTaken(ID, "/somewhere/else")).toBe(true);
  expect(await claudeIdTaken("00000000-0000-4000-8000-000000000000", CWD)).toBe(false);
});
