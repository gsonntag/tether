// Tether server: the Foliation app's backend (relay.ts does the routing, app.ts the front door).
// With TETHER_LOCAL=1 it is the desktop app's local server instead (local.ts): no Foliation.

import { startApp } from "./app";
import { CloudBridge } from "./cloudBridge";
import { readBuildInfo } from "./build";
import { DEV, PRODUCTION_CONFIG_ERROR } from "./identity";
import { localConfigFrom, localIdentify, TokenFile } from "./local";
import { loadPushKeys } from "./push";
import { parseRunnerOwners, type RunnerOwners } from "./tenancy";
import { join } from "node:path";

const build = await readBuildInfo(join(import.meta.dir, ".."));

// Local mode is decided first, on its own: it never falls through to dev mode or Foliation. Any
// other value of TETHER_LOCAL ("true", "yes", "") is a mistake, never dev mode.
if (process.env.TETHER_LOCAL !== undefined && process.env.TETHER_LOCAL !== "1") {
  console.error(`TETHER_LOCAL must be "1" for local mode (or unset). Refusing to start.`);
  process.exit(1);
}
if (process.env.TETHER_LOCAL === "1") {
  const cfg = localConfigFrom(process.env, join(import.meta.dir, ".."));
  if ("error" in cfg) {
    console.error(cfg.error);
    process.exit(1);
  }
  const log = (l: string) => console.log(l);
  const tokens = new TokenFile(cfg.tokensFile, log);
  tokens.current();
  const { server } = startApp({
    port: cfg.port,
    hostname: "127.0.0.1",
    dev: false,
    identify: localIdentify({ browserKey: cfg.browserKey, tokens }),
    local: { staticDir: cfg.staticDir, tokens, ...(cfg.socket ? { socket: cfg.socket } : {}), ...(cfg.cloudFile ? { cloud: new CloudBridge({ file: cfg.cloudFile, log }) } : {}) },
    build,
    log,
  });
  console.log(`Tether server (local mode) on ${server.hostname}:${server.port}${cfg.socket ? ` and ${cfg.socket}` : ""}, web from ${cfg.staticDir}${cfg.cloudFile ? `; the web app's computers too while ${cfg.cloudFile} holds a Foliation sign-in` : ""}`);
} else {
  if (PRODUCTION_CONFIG_ERROR) {
    console.error(PRODUCTION_CONFIG_ERROR);
    process.exit(1);
  }

  let owners: RunnerOwners | null;
  try {
    owners = parseRunnerOwners(process.env.TETHER_RUNNER_OWNERS);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  if (owners) console.log(`Several tenants: ${owners.size} runner token(s) in TETHER_RUNNER_OWNERS; each person sees only their own runners.`);

  const port = Number(process.env.PORT) || 8790;
  const allowedOrigins = (process.env.TETHER_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  // Dev mode treats every browser as the owner, so it never listens beyond loopback.
  const push = await loadPushKeys(process.env, DEV);
  // Sessions on one person's runners may reach each other through the web app (relay.ts sameTenant): on
  // unless TETHER_PEER_LINKS=0. Anything else than 0 or 1 is a mistake.
  const peerEnv = process.env.TETHER_PEER_LINKS;
  if (peerEnv !== undefined && peerEnv !== "0" && peerEnv !== "1") {
    console.error(`TETHER_PEER_LINKS must be "1" or "0" (or unset: on). Refusing to start.`);
    process.exit(1);
  }
  const peerLinks = peerEnv !== "0";
  const { server } = startApp({ port, hostname: process.env.PORT && !DEV ? "0.0.0.0" : "127.0.0.1", allowedOrigins, push: push.keys, owners, build, peerLinks });
  console.log(peerLinks ? "Peer links on: one person's runners may reach each other's sessions (TETHER_PEER_LINKS=0 turns this off)." : "Peer links off (TETHER_PEER_LINKS=0).");
  if (build) console.log(`Tether server build ${build.commit} (${build.date}${build.dirty ? ", local changes" : ""})`);
  console.log(push.note);

  console.log(`Tether server on ${server.hostname}:${server.port}${DEV ? " (dev mode: no Foliation identity)" : ""}`);
}
