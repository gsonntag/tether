// Tether runner: runs coding agents on this machine and serves them to the Tether app. It dials
// out to the app (TETHER_URL) with an app service token (TETHER_TOKEN), or to wherever
// TETHER_URL_FILE says before each dial (the desktop app: core/endpoint.ts). Opt-in, it serves more
// apps at once: one endpoint file each in TETHER_UPSTREAMS_DIR (core/upstreams.ts).

import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json";
import { claudeAdapter } from "./adapters/claude";
import { codexAdapter } from "./adapters/codex";
import { antigravityAdapter } from "./adapters/antigravity";
import { opencodeAdapter } from "./adapters/opencode";
import { detectHarnesses } from "./adapters/detect";
import { CONFIG_DIR, displayName, loadConfig, nameTyped } from "./config";
import { CredentialStore, DATA_DIR, registerSecret } from "./credentials";
import { createRunner } from "./core/runner";
import { MODULES, startModules } from "./modules";
import { ShortLinks } from "./modules/links/store";
import { readBuildInfo } from "./build";
import { TMUX_SOCKET } from "./terminal/tmux";
import { runnerMode } from "./runnerMode";
import { appUrlOf, fileEndpoint } from "./core/endpoint";
import { fakeHarness } from "./core/fakeHarness";
import { HARNESS_BINS } from "./adapters/detect";
import type { HarnessId } from "../../shared/transcript";
import { PROTOCOL_VERSION } from "../../shared/protocol";
import { removeDiscovery, serviceName, upstreamsDirFrom, upstreamsMaxFrom, writeDiscovery } from "./discovery";

/** A URL's host, as the other upstreams' UIs show it; the URL itself when it doesn't parse. */
const hostOf = (u: string) => {
  try {
    return new URL(u).host || u;
  } catch {
    return u;
  }
};

// No silent defaults outside dev: a runner that quietly dialled localhost with token "dev" would
// look healthy while serving nobody.
const DEV = process.env.TETHER_DEV === "1";
const URL_FILE = process.env.TETHER_URL_FILE || "";
const url = process.env.TETHER_URL || (DEV ? "http://localhost:8790" : "");
const token = process.env.TETHER_TOKEN || (DEV ? "dev" : "");
if (!URL_FILE && (!url || !token)) {
  console.error(`Set ${[!url && "TETHER_URL", !token && "TETHER_TOKEN"].filter(Boolean).join(" and ")} (the app's URL and a runner service token), TETHER_URL_FILE, or TETHER_DEV=1 for a local dev server.`);
  process.exit(1);
}
// Before anything else touches a file, a binary or tmux: a desktop runner must be kept apart from
// other runners here, and the fake harness is for tests only (runnerMode.ts).
const mode = runnerMode(process.env);
if ("error" in mode) {
  console.error(mode.error);
  process.exit(1);
}
// More servers to serve (opt-in): absent, the runner is exactly what it always was.
const upstreams = upstreamsDirFrom(process.env, CONFIG_DIR);
if ("error" in upstreams) {
  console.error(upstreams.error);
  process.exit(1);
}
// The runner's own token never leaves in an answer (a file view of /proc/self/environ, a shell's output).
if (token) registerSecret(token);
/** where links to the app point: TETHER_URL, or the URL file's as last read */
let appUrl = url;
/**
 * With TETHER_URL_FILE, read before every dial: the desktop app may move its server or change the
 * token while the runner runs. Each token read is redacted from then on. A missing or broken file is
 * a failed dial (backoff), never an exit.
 */
const endpoint = URL_FILE ? fileEndpoint(URL_FILE, (ep) => (appUrl = appUrlOf(ep))) : undefined;
if (endpoint) {
  try {
    endpoint();
  } catch (e) {
    console.log(`TETHER_URL_FILE: ${(e as Error).message}; the runner starts anyway and keeps trying.`);
  }
}

// TETHER_FAKE_HARNESS=1: a scripted harness under Claude Code's id (core/fakeHarness.ts), and no
// real one: their binaries are made unfindable, so nothing real is started, asked or updated.
const FAKE = mode.fake;
const fake = FAKE ? fakeHarness(process.env, DATA_DIR) : undefined;
if (FAKE) for (const k of Object.keys(HARNESS_BINS) as HarnessId[]) HARNESS_BINS[k] = `/nonexistent/tether-fake-harness/${k}`;
// A private tmux socket directory (TMUX_TMPDIR; a desktop runner's was checked above): tmux wants it to exist.
if (process.env.TMUX_TMPDIR && !mode.desktop) mkdirSync(process.env.TMUX_TMPDIR, { recursive: true, mode: 0o700 });

const config = loadConfig();
const credentials = new CredentialStore();
CredentialStore.current = credentials;
const runnerFolder = join(import.meta.dir, "..");
const build = await readBuildInfo(runnerFolder);
const runner = createRunner({
  costsFile: join(DATA_DIR, "costs.json"),
  credentials,
  ...(endpoint ? { endpoint } : { url, token }),
  // What the other servers' UIs call this one ("Also used by …").
  primaryMeta: URL_FILE ? { kind: "desktop", label: "Tether desktop app" } : { kind: "cloud", label: hostOf(url) },
  ...(upstreams.dir ? { upstreamsDir: upstreams.dir, upstreamsMax: upstreamsMaxFrom(process.env) } : {}),
  runnerId: config.runnerId,
  name: displayName(config),
  defaultName: displayName({ ...config, name: undefined }),
  // The desktop app's own "Local" (TETHER_DEFAULT_NAME) isn't typed: the web app shows the Mac's name.
  nameTyped: nameTyped(config, process.env.TETHER_DEFAULT_NAME),
  ...(process.env.TETHER_DEFAULT_NAME ? { appName: process.env.TETHER_DEFAULT_NAME } : {}),
  version: pkg.version,
  build,
  detectBuild: () => readBuildInfo(runnerFolder, undefined, true),
  detectHarnesses: fake ? async () => [{ id: fake.id, version: "0.0.0-fake" }] : () => detectHarnesses(),
  adapters: fake ? [fake] : [claudeAdapter, codexAdapter, antigravityAdapter, opencodeAdapter],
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
const links = new ShortLinks(join(CONFIG_DIR, "modules", "links", "links.json"), Date.now, undefined, (line) => console.log(`[links] ${line}`));
// With the fake harness, no harness updates or their checks (they'd run the real binaries).
const stopModules = await startModules(FAKE ? MODULES.filter((m) => m.name !== "updates") : MODULES, (m) => {
  const dataDir = join(CONFIG_DIR, "modules", m.name);
  mkdirSync(dataDir, { recursive: true });
  return {
    bus: runner.bus,
    ops: runner.ops,
    dataDir,
    log: (line) => console.log(`[${m.name}] ${line}`),
    runnerId: config.runnerId,
    // A getter: TETHER_URL_FILE may name another URL later.
    get appUrl() {
      return appUrl;
    },
    attachmentsDir: join(CONFIG_DIR, "attachments"),
    links,
    ...runner.look,
  };
});

const buildStamp = build ? ` (${build.commit}${build.dirty ? ", local changes" : ""})` : "";
console.log(`Tether runner ${pkg.version}${buildStamp}: ${displayName(config)} (${config.runnerId}), config in ${CONFIG_DIR}, data in ${DATA_DIR}, tmux socket ${TMUX_SOCKET}${process.env.TMUX_TMPDIR ? ` in ${process.env.TMUX_TMPDIR}` : ""}${mode.desktop ? ", desktop runner" : ""}${FAKE ? ", fake harness" : ""}`);
console.log(`harnesses: ${(await runner.harnesses()).map((h) => `${h.id} ${h.version}`).join(", ") || "none found"}`);
await runner.start();
if (runner.live.pausedAll()) console.log("paused (stopAll from the desktop app): nothing is sent until resumeAll");
/** The discovery file (discovery.ts), only with extra upstreams on: how a desktop app finds this runner. */
let discovery: string | undefined;
if (upstreams.dir) {
  console.log(`upstreams: ${runner.upstreams.describe()}; more from ${upstreams.dir}`);
  try {
    discovery = writeDiscovery({
      runnerId: config.runnerId,
      name: displayName(config),
      pid: process.pid,
      version: pkg.version,
      protocol: PROTOCOL_VERSION,
      configDir: CONFIG_DIR,
      upstreamsDir: upstreams.dir,
      multiHome: 1,
      ...(serviceName() ? { service: serviceName() } : {}),
      desktop: mode.desktop,
    });
  } catch (e) {
    console.log(`couldn't write the discovery file (${(e as Error).message}): a desktop app on another computer won't find this runner by itself`);
  }
}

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
    if (discovery) removeDiscovery(discovery);
    // Live sessions' harnesses are closed so they flush; a hung one doesn't hold the exit up.
    await Promise.race([runner.stop(), Bun.sleep(5000)]);
    process.exit(0);
  });
