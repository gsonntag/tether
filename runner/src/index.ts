// Tether runner: runs coding agents on this machine and serves them to the Tether app. It dials
// out to the app (TETHER_URL) with an app service token (TETHER_TOKEN).

import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json";
import { claudeAdapter } from "./adapters/claude";
import { codexAdapter } from "./adapters/codex";
import { antigravityAdapter } from "./adapters/antigravity";
import { opencodeAdapter } from "./adapters/opencode";
import { detectHarnesses } from "./adapters/detect";
import { CONFIG_DIR, displayName, loadConfig } from "./config";
import { CredentialStore, DATA_DIR, registerSecret } from "./credentials";
import { createRunner } from "./core/runner";
import { MODULES, startModules } from "./modules";
import { PhoneLine } from "./modules/phoneLine";
import { ShortLinks } from "./modules/links/store";
import { readBuildInfo } from "./build";

// No silent defaults outside dev: a runner that quietly dialled localhost with token "dev" would
// look healthy while serving nobody.
const DEV = process.env.TETHER_DEV === "1";
const url = process.env.TETHER_URL || (DEV ? "http://localhost:8790" : "");
const token = process.env.TETHER_TOKEN || (DEV ? "dev" : "");
if (!url || !token) {
  console.error(`Set ${[!url && "TETHER_URL", !token && "TETHER_TOKEN"].filter(Boolean).join(" and ")} (the app's URL and a runner service token), or TETHER_DEV=1 for a local dev server.`);
  process.exit(1);
}
// The runner's own token never leaves in an answer (a file view of /proc/self/environ, a shell's output).
registerSecret(token);

const config = loadConfig();
const credentials = new CredentialStore();
CredentialStore.current = credentials;
const runnerFolder = join(import.meta.dir, "..");
const build = await readBuildInfo(runnerFolder);
const runner = createRunner({
  costsFile: join(DATA_DIR, "costs.json"),
  cswap: process.env.TETHER_CSWAP !== "0",
  credentials,
  url,
  token,
  runnerId: config.runnerId,
  name: displayName(config),
  defaultName: displayName({ ...config, name: undefined }),
  version: pkg.version,
  build,
  detectBuild: () => readBuildInfo(runnerFolder, undefined, true),
  detectHarnesses: () => detectHarnesses(),
  adapters: [claudeAdapter, codexAdapter, antigravityAdapter, opencodeAdapter],
  noticesFile: join(CONFIG_DIR, "notices.json"),
  attachmentsDir: join(CONFIG_DIR, "attachments"),
  core: {
    // The removed Home agent's old chats (in its folder) stay out of the lists, as they always were.
    hideProjects: [process.env.TETHER_HIDE_PROJECTS, join(CONFIG_DIR, "modules", "homeAgent", "workspace")].filter(Boolean).join(","),
    // Dev stacks shorten these to see what comes after.
    ...(process.env.TETHER_EVICT_MS ? { evictMs: Number(process.env.TETHER_EVICT_MS) } : {}),
    ...(process.env.TETHER_IDLE_MS ? { idleMs: Number(process.env.TETHER_IDLE_MS) } : {}),
    // A shared host: the most sessions this runner keeps live at once (unset or 0: no limit).
    ...(Number(process.env.TETHER_MAX_LIVE_SESSIONS) > 0 ? { maxLive: Math.floor(Number(process.env.TETHER_MAX_LIVE_SESSIONS)) } : {}),
  },
  // Hooks of TUIs in terminal mode report here (terminal/hooks.ts); the path outlives restarts.
  terminal: { hookSocket: join(CONFIG_DIR, "hooks.sock") },
});

mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
// Private: it holds runner.json and the terminal hooks' socket.
chmodSync(CONFIG_DIR, 0o700);
const phoneLine = new PhoneLine();
const links = new ShortLinks(join(CONFIG_DIR, "modules", "links", "links.json"), Date.now, undefined, (line) => console.log(`[links] ${line}`));
const stopModules = await startModules(MODULES, (m) => {
  const dataDir = join(CONFIG_DIR, "modules", m.name);
  mkdirSync(dataDir, { recursive: true });
  return { bus: runner.bus, ops: runner.ops, dataDir, log: (line) => console.log(`[${m.name}] ${line}`), runnerId: config.runnerId, appUrl: url, attachmentsDir: join(CONFIG_DIR, "attachments"), phoneLine, links, ...runner.look };
});

const buildStamp = build ? ` (${build.commit}${build.dirty ? ", local changes" : ""})` : "";
console.log(`Tether runner ${pkg.version}${buildStamp}: ${displayName(config)} (${config.runnerId}), config in ${CONFIG_DIR}`);
console.log(`harnesses: ${(await runner.harnesses()).map((h) => `${h.id} ${h.version}`).join(", ") || "none found"}`);
await runner.start();

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    if (stopping) {
      // A second Ctrl-C doesn't wait: what `!` commands a stop was ending get SIGKILL first.
      runner.shellRuns.killNow();
      process.exit(1);
    }
    stopping = true;
    console.log(`stopping (${sig})`);
    stopModules();
    // Live sessions' harnesses are closed so they flush; a hung one doesn't hold the exit up.
    await Promise.race([runner.stop(), Bun.sleep(5000)]);
    process.exit(0);
  });
