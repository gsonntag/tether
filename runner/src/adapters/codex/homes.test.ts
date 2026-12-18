import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processStart } from "../../procStart";
import { COMPACT_IDLE_MS, hostMayRun } from "./homes";
import { privateHostConfig } from "./privateHost";
import { providerConfig, sweepPrivateHomes, tidyPrivateHome, withSourceLock } from "./sources";

// Every home here is under a temporary folder passed in as the homes' root: never the runner's own.
let dir: string;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
const fresh = () => {
  dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "codex-homes-"));
  const root = join(dir, "codex-keys");
  const outside = join(dir, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "keep"), "x");
  return { root, outside };
};
const ID = (c: string) => c.repeat(32);
const KEPT = [".sqlite-maintenance.lock", "config.toml", "costs.json", "future_9.sqlite", "installation_id", "sessions", "source.json", "state_5.sqlite", "thread_history_1.sqlite"];
const DISPOSABLE = [".tmp", "bearer", "daemon.json", "goals_1.sqlite", "logs_2.sqlite", "logs_2.sqlite-wal", "memories_1.sqlite", "queue_1.sqlite", "s", "skills", "tmp"];

/** A home as Codex 0.177 leaves it, with `s` and a link inside .tmp pointing outside it. */
function home(root: string, name: string, outside: string, record: "dead" | "live" | "none" = "dead") {
  const h = join(root, name);
  mkdirSync(join(h, "sessions", "2026", "11", "17"), { recursive: true });
  writeFileSync(join(h, "sessions", "2026", "11", "17", "rollout-x.jsonl"), "{}\n");
  for (const f of ["config.toml", "costs.json", "source.json", "state_5.sqlite", "thread_history_1.sqlite", "future_9.sqlite", "installation_id", ".sqlite-maintenance.lock", "bearer", "goals_1.sqlite", "logs_2.sqlite", "logs_2.sqlite-wal", "memories_1.sqlite", "queue_1.sqlite"]) writeFileSync(join(h, f), "x");
  for (const d of [".tmp/plugins/.git", "tmp/arg0", "skills/.system"]) { mkdirSync(join(h, d), { recursive: true }); writeFileSync(join(h, d, "f"), "x"); }
  symlinkSync(outside, join(h, ".tmp", "plugins", "escape"));
  symlinkSync(outside, join(h, "s"));
  if (record === "dead") writeFileSync(join(h, "daemon.json"), JSON.stringify({ pid: 2147483646, birth: "gone", revision: "r" }));
  if (record === "live") writeFileSync(join(h, "daemon.json"), JSON.stringify({ pid: process.pid, birth: processStart(process.pid), revision: "r" }));
  return h;
}
function age(path: string, ms: number) {
  const t = new Date(Date.now() - ms);
  for (const d of readdirSync(path, { withFileTypes: true })) {
    const p = join(path, d.name);
    if (d.isSymbolicLink()) continue;
    if (d.isDirectory()) age(p, ms); else utimesSync(p, t, t);
  }
}

test("a private host's config turns Codex's plugins off (no 120 MB catalog in its home at each start)", () => {
  const toml = privateHostConfig("openai", providerConfig("openai"));
  const features = toml.split("\n[").find((s) => s.startsWith("features]"));
  expect(features).toContain("\nplugins=false");
  expect(features).toContain("\nshell_snapshot=false");
  expect(privateHostConfig("bedrock", { ...providerConfig("bedrock", "https://bedrock.example") }, "m", true)).toContain("plugins=false");
});

test("a stopped home loses its plugin cache; a live one, other folders and links are left as they are; again does nothing", async () => {
  const { root, outside } = fresh();
  const dead = home(root, ID("a"), outside);
  const unrecorded = home(root, ID("b"), outside, "none");
  const live = home(root, ID("c"), outside, "live");
  const others = ["notahome", ID("A"), "a".repeat(31), `${ID("d")}x`].map((n) => home(root, n, outside));
  // A home folder that is itself a link: never entered.
  const linked = join(dir, "linked");
  home(dir, "linked", outside);
  symlinkSync(linked, join(root, ID("e")));

  const tidied = await sweepPrivateHomes(root);
  expect(Object.keys(tidied).sort()).toEqual([ID("a"), ID("b")]);
  expect(tidied[ID("a")]).toEqual({ tmp: true, compacted: [] });
  for (const h of [dead, unrecorded]) {
    expect(existsSync(join(h, ".tmp"))).toBe(false);
    // Recent: nothing else goes.
    expect(readdirSync(h).sort()).toEqual([...KEPT, ...DISPOSABLE.filter((n) => n !== ".tmp" && (h === dead || n !== "daemon.json"))].sort());
  }
  for (const h of [live, linked, ...others]) expect(existsSync(join(h, ".tmp", "plugins", ".git", "f"))).toBe(true);
  expect(readdirSync(outside)).toEqual(["keep"]);

  expect(await sweepPrivateHomes(root)).toEqual({});
  expect(readdirSync(dead).sort()).toEqual([...KEPT, ...DISPOSABLE.filter((n) => n !== ".tmp")].sort());
});

test("a stopped home idle a week is compacted to what its thread needs; links are removed, never followed", async () => {
  const { root, outside } = fresh();
  const old = home(root, ID("a"), outside);
  const recent = home(root, ID("b"), outside);
  const live = home(root, ID("c"), outside, "live");
  age(old, COMPACT_IDLE_MS + 60_000);
  age(recent, COMPACT_IDLE_MS - 24 * 60 * 60 * 1000);
  age(live, COMPACT_IDLE_MS + 60_000);

  const tidied = await sweepPrivateHomes(root);
  expect(tidied[ID("a")]!.compacted.sort()).toEqual(DISPOSABLE.filter((n) => n !== ".tmp").sort());
  expect(readdirSync(old).sort()).toEqual(KEPT);
  expect(existsSync(join(old, "sessions", "2026", "11", "17", "rollout-x.jsonl"))).toBe(true);
  // Six days: only the plugin cache.
  expect(tidied[ID("b")]).toEqual({ tmp: true, compacted: [] });
  expect(lstatSync(join(recent, "s")).isSymbolicLink()).toBe(true);
  expect(readdirSync(live).sort()).toEqual([...KEPT, ...DISPOSABLE].sort());
  expect(readdirSync(outside)).toEqual(["keep"]);
  expect(await sweepPrivateHomes(root)).toEqual({});
});

test("a home whose socket still answers (a host left without its record) is left alone", async () => {
  const { root, outside } = fresh();
  const h = home(root, ID("a"), outside, "none");
  rmSync(join(h, "s"));
  const server = Bun.serve({ unix: join(h, "s"), fetch: () => new Response("") });
  try {
    expect(await hostMayRun(h)).toBe(true);
    expect(await sweepPrivateHomes(root)).toEqual({});
    expect(existsSync(join(h, ".tmp"))).toBe(true);
  } finally { server.stop(true); }
  expect(await hostMayRun(h)).toBe(false);
  // An unreadable record counts as running too.
  writeFileSync(join(h, "daemon.json"), "{torn");
  expect(await hostMayRun(h)).toBe(true);
});

test("a tidy waits for the source's start or connection under way, and the start waits for a tidy", async () => {
  const { root, outside } = fresh();
  const h = home(root, ID("a"), outside);
  let release!: () => void;
  const starting = withSourceLock(ID("a"), () => new Promise<void>((r) => { release = r; }));
  const tidy = tidyPrivateHome(ID("a"), root);
  await Bun.sleep(50);
  expect(existsSync(join(h, ".tmp"))).toBe(true);
  release();
  await starting;
  expect(await tidy).toMatchObject({ tmp: true });
  expect(existsSync(join(h, ".tmp"))).toBe(false);
  // A name that isn't a source id is never tidied.
  expect(await tidyPrivateHome("../outside", root)).toBeUndefined();
});

test("orphaned private hosts: an idle one is stopped and tidied, a busy or open one kept; a compacted home still reads and costs", async () => {
  const data = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "codex-housekeeping-"));
  dir = data;
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "housekeepingCheck.ts")], {
    env: { PATH: process.env.PATH ?? "", HOME: data, NODE_ENV: "test", TETHER_DATA_DIR: join(data, "data"), TETHER_CONFIG_DIR: join(data, "config"), CODEX_HOME: join(data, "codex") },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err] = [await new Response(p.stdout).text(), await new Response(p.stderr).text()];
  expect(await p.exited, err).toBe(0);
  const r = JSON.parse(out.trim().split("\n").at(-1)!);
  expect(r.retired).toEqual(["thread-a"]);
  expect(r.alive).toEqual({ a: false, b: true, c: true, d: true });
  expect(r.tmp).toEqual({ a: false, b: true, c: true, d: true });
  expect(r.swept).toEqual([ID("e")]);
  expect(r.left).toEqual(["config.toml", "costs.json", "installation_id", "sessions", "source.json", "state_5.sqlite", "thread_history_1.sqlite"]);
  expect(r.turns).toBe(1);
  expect(r.cost).toBe(0.25);
}, 30_000);
