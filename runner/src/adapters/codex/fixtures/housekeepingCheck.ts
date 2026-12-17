// Tests (homes.test.ts): run in a process of its own with TETHER_DATA_DIR and TETHER_CONFIG_DIR on
// a temporary folder (DATA_DIR is fixed when the runner's modules load), so the homes it makes and
// tidies are never the runner's own. Prints what it saw as JSON.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../../../credentials";
import { childEnv } from "../../../childEnv";
import { CostLedger } from "../../../costs";
import { processStart } from "../../../procStart";
import { readPrivateRollout } from "../offline";
import { remember } from "../remember";
import { reapOrphanedHosts, sourceHome, sweepPrivateHomes, type PrivateSource } from "../sources";

if (!process.env.TETHER_DATA_DIR || !DATA_DIR.startsWith(process.env.TETHER_DATA_DIR) || process.env.NODE_ENV !== "test") throw new Error("Only on a temporary TETHER_DATA_DIR, under NODE_ENV=test.");

const hex = (c: string) => c.repeat(32);
const src = (c: string): PrivateSource => ({ id: hex(c), source: "openai", projectPath: "/tmp" });
const pids: number[] = [];

async function host(source: PrivateSource, status: string) {
  const home = sourceHome(source);
  mkdirSync(join(home, ".tmp", "plugins"), { recursive: true });
  writeFileSync(join(home, ".tmp", "plugins", "README.md"), "x");
  const socket = join(home, "s");
  const p = spawn(process.execPath, [join(import.meta.dir, "fakePrivateHost.ts"), socket, status], { env: childEnv(), detached: true, stdio: "ignore" });
  p.unref();
  pids.push(p.pid!);
  for (let i = 0; i < 100 && !existsSync(socket); i++) await Bun.sleep(50);
  writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: p.pid, birth: processStart(p.pid!), revision: "r", host: 2 }));
  return p.pid!;
}

const out: Record<string, unknown> = {};
try {
  // Orphans: a idle, b busy, c idle but its session is open, d idle but a child of it is open.
  const idle = src("a"), busy = src("b"), open = src("c"), parent = src("d");
  remember("thread-a", { source: idle });
  remember("thread-b", { source: busy });
  remember("thread-c", { source: open });
  remember("thread-d", { source: parent });
  remember("thread-d-child", { source: parent, parentSource: true });
  const hostPids = { a: await host(idle, "idle"), b: await host(busy, "active"), c: await host(open, "idle"), d: await host(parent, "idle") };
  out.retired = await reapOrphanedHosts((id) => id === "thread-c" || id === "thread-d-child");
  out.alive = Object.fromEntries(Object.entries(hostPids).map(([k, pid]) => [k, !!processStart(pid, { zombieGone: true })]));
  out.tmp = Object.fromEntries(["a", "b", "c", "d"].map((k) => [k, existsSync(join(sourceHome(src(k)), ".tmp"))]));

  // A stopped home idle 8 days: compacted, and its thread still reads and its cost still counts.
  const old = src("e");
  const home = sourceHome(old);
  remember("thread-e", { source: old });
  const day = join(home, "sessions", "2026", "11", "17");
  mkdirSync(day, { recursive: true });
  const line = (type: string, payload: any, i: number) => JSON.stringify({ timestamp: `2026-11-17T22:00:0${i}Z`, type, payload });
  writeFileSync(join(day, "rollout-2026-11-17T22-00-00-thread-e.jsonl"), [
    line("session_meta", { id: "thread-e", cwd: "/tmp", model_provider: "tether_openai", timestamp: "2026-11-17T22:00:00Z" }, 0),
    line("event_msg", { type: "task_started", turn_id: "turn" }, 1),
    line("event_msg", { type: "user_message", message: "Still here?" }, 2),
    line("response_item", { type: "message", id: "reply", role: "assistant", content: [{ type: "output_text", text: "Yes." }] }, 3),
    line("event_msg", { type: "task_complete", turn_id: "turn" }, 4),
  ].join("\n") + "\n");
  new CostLedger(join(home, "costs.json")).report(old.id, "request-1", { usd: 0.25, estimated: false, complete: true });
  for (const f of ["thread_history_1.sqlite", "state_5.sqlite", "logs_2.sqlite", "logs_2.sqlite-wal", "goals_1.sqlite", "memories_1.sqlite", "queue_1.sqlite", "config.toml", "source.json", "bearer", "installation_id"]) writeFileSync(join(home, f), "x");
  for (const d of ["tmp", "skills/.system", ".tmp/plugins"]) { mkdirSync(join(home, d), { recursive: true }); writeFileSync(join(home, d, "f"), "x"); }
  writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: 2147483646, birth: "gone", revision: "r" }));
  const then = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  const age = (dir: string) => { for (const d of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, d.name); if (d.isDirectory()) age(p); else utimesSync(p, then, then); } };
  age(home);
  out.swept = Object.keys(await sweepPrivateHomes());
  out.left = readdirSync(home).sort();
  const read = await readPrivateRollout("thread-e", old);
  out.turns = read.turns.length;
  out.cost = new CostLedger(join(home, "costs.json")).get(old.id).usd;
} finally {
  for (const pid of pids) try { process.kill(-pid, "SIGKILL"); } catch {}
}
console.log(JSON.stringify(out));
process.exit(0);
