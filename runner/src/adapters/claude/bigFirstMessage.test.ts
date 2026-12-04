// A session whose first message carries a big image: the SDK finds no cwd in the file's first
// 64 KB, so Tether reads it from the store (discovery.ts firstCwd) and the session stays listed.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeProjects, claudeSessionInfo, claudeSessions, firstCwd } from "./discovery";

const id = "b16f1257-0000-4000-8000-000000000001";
const cwd = join(tmpdir(), "tether-big-first-message-project");
let root = "";
let before: string | undefined;

beforeAll(() => {
  before = process.env.CLAUDE_CONFIG_DIR;
  root = mkdtempSync(join(tmpdir(), "tether-big-first-"));
  process.env.CLAUDE_CONFIG_DIR = root;
  mkdirSync(cwd, { recursive: true });
  const dir = join(root, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const at = "2026-12-04T21:51:24.979Z";
  const lines = [
    { type: "queue-operation", operation: "enqueue", timestamp: at, sessionId: id },
    // The screenshot: ~150 KB before any line names the folder.
    { type: "user", sessionId: id, timestamp: at, uuid: "u1", parentUuid: null, message: { role: "user", content: [{ type: "text", text: "the mobile UI is broken, fix it" }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "A".repeat(150_000) } }] } },
    { type: "user", sessionId: id, timestamp: at, uuid: "u2", parentUuid: "u1", cwd, message: { role: "user", content: "[Image]" }, isMeta: true },
    { type: "assistant", sessionId: id, timestamp: "2026-12-04T21:52:00.000Z", uuid: "a1", parentUuid: "u2", cwd, message: { role: "assistant", content: [{ type: "text", text: "Fixed." }] } },
    { type: "custom-title", customTitle: "Mobile UI layout", sessionId: id },
  ];
  writeFileSync(join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
});

afterAll(() => {
  if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = before;
  rmSync(root, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

test("the folder comes from the first entry that names one", async () => {
  expect(await firstCwd(join(root, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${id}.jsonl`))).toBe(cwd);
});

test("a session whose first message is a big image is still listed, in its folder", async () => {
  const all = await claudeSessions();
  expect(all.find((s) => s.nativeId === id)).toMatchObject({ projectPath: cwd, title: "Mobile UI layout" });
  expect((await claudeSessions({ projectPath: cwd })).map((s) => s.nativeId)).toEqual([id]);
  expect((await claudeProjects()).map((p) => p.path)).toContain(cwd);
  expect(await claudeSessionInfo(id)).toMatchObject({ projectPath: cwd });
});
