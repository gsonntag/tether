import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../config";
import { Prefs } from "./prefs";

test("session settings are saved into runner.json beside the rest and read back", () => {
  const file = join(mkdtempSync(join(tmpdir(), "tether-prefs-")), "runner.json");
  saveConfig({ runnerId: "box", name: "Box" }, file);
  const p = new Prefs(file);
  p.set("claude:1", { model: "haiku", projectPath: "/p" });
  p.set("claude:1", { effort: "high" });
  p.flush();
  const saved = JSON.parse(readFileSync(file, "utf8"));
  expect(saved.runnerId).toBe("box");
  expect(saved.name).toBe("Box");
  expect(saved.sessions["claude:1"]).toMatchObject({ model: "haiku", effort: "high", projectPath: "/p" });
  expect(new Prefs(file).get("claude:1")).toMatchObject({ model: "haiku", effort: "high" });
  expect(new Prefs(file).get("claude:2")).toEqual({});
});

test("runner settings are kept in runner.json and survive a session save", () => {
  const file = join(mkdtempSync(join(tmpdir(), "tether-prefs-")), "runner.json");
  saveConfig({ runnerId: "r1" }, file);
  const p = new Prefs(file, 0);
  expect(p.settings()).toEqual({});
  expect(p.setSettings({ backgroundSubagents: true })).toEqual({ backgroundSubagents: true });
  p.set("claude:s1", { model: "opus" });
  p.flush();
  const saved = JSON.parse(readFileSync(file, "utf8"));
  expect(saved.settings).toEqual({ backgroundSubagents: true });
  expect(new Prefs(file).settings()).toEqual({ backgroundSubagents: true });
  p.setSettings({ backgroundSubagents: false });
  expect(JSON.parse(readFileSync(file, "utf8")).settings).toBeUndefined();
});

test("Concise replies: on unless turned off, and only `false` is kept", () => {
  const file = join(mkdtempSync(join(tmpdir(), "tether-prefs-")), "runner.json");
  saveConfig({ runnerId: "r1" }, file);
  const p = new Prefs(file, 0);
  expect(p.settings().conciseReplies).toBeUndefined();
  expect(p.setSettings({ conciseReplies: false })).toEqual({ conciseReplies: false });
  expect(new Prefs(file).settings()).toEqual({ conciseReplies: false });
  expect(p.setSettings({ conciseReplies: true })).toEqual({});
});

test("Agents on other computers: off on a fresh runner, the Mac and a host alike; a level the person set is kept", async () => {
  const { createRunner } = await import("./runner");
  for (const runnerId of ["runner-local", "runner-dev"]) {
    const file = join(mkdtempSync(join(tmpdir(), "tether-prefs-")), "runner.json");
    saveConfig({ runnerId }, file);
    const r = createRunner({ url: "http://x", token: "t", runnerId, name: runnerId, version: "0", detectHarnesses: async () => [], adapters: [], prefsFile: file, core: { evictMs: 60_000 } });
    try {
      expect(await r.ops.handle("runnerSettings", {})).toEqual({ ok: true, data: { peerAccess: "none", peerOptIn: true } });
      // Reading it writes nothing: an unset level stays unset.
      expect(new Prefs(file).settings()).toEqual({});
      expect(await r.ops.handle("setRunnerSettings", { peerAccess: "bogus" })).toEqual({ ok: true, data: { peerAccess: "none", peerOptIn: true } });
      expect(new Prefs(file).settings()).toEqual({});
      for (const level of ["start", "message", "none"] as const) {
        expect(await r.ops.handle("setRunnerSettings", { peerAccess: level })).toEqual({ ok: true, data: { peerAccess: level, peerOptIn: true } });
        expect(new Prefs(file).settings()).toEqual({ peerAccess: level });
      }
      // Another setting leaves it alone.
      await r.ops.handle("setRunnerSettings", { peerAccess: "message" });
      expect(await r.ops.handle("setRunnerSettings", { conciseReplies: false })).toEqual({ ok: true, data: { conciseReplies: false, peerAccess: "message", peerOptIn: true } });
    } finally {
      r.core.stop();
    }
  }
});

test("Agents on other computers: a level saved before the default changed (only ever the person's pick) is kept", async () => {
  const { createRunner } = await import("./runner");
  for (const [runnerId, level] of [["runner-local", "start"], ["runner-dev", "message"], ["runner-dev", "start"]] as const) {
    const file = join(mkdtempSync(join(tmpdir(), "tether-prefs-")), "runner.json");
    saveConfig({ runnerId, settings: { peerAccess: level } } as any, file);
    const r = createRunner({ url: "http://x", token: "t", runnerId, name: runnerId, version: "0", detectHarnesses: async () => [], adapters: [], prefsFile: file, core: { evictMs: 60_000 } });
    try {
      expect(await r.ops.handle("runnerSettings", {})).toEqual({ ok: true, data: { peerAccess: level, peerOptIn: true } });
    } finally {
      r.core.stop();
    }
  }
});
