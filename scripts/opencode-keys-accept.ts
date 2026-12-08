// Acceptance of OpenCode on Tether-managed sources (docs/acceptance/OPENCODE.md, Keys) against the
// real `opencode`: a real runner (in a throwaway config) driven over a fake relay, its OpenAI, Azure
// and Anthropic upstreams a local fake (scripts/fake-upstreams.ts, HTTPS with a throwaway
// certificate). The keys are fake strings: the test looks for them everywhere they must not be.
//
//   bun scripts/opencode-keys-accept.ts

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Msg, SessionSnapshot } from "../shared/transcript";

const root = mkdtempSync(join(tmpdir(), "tether-oc-keys-"));
const folder = join(root, "project");
mkdirSync(folder);
Bun.spawnSync(["git", "init", "-q"], { cwd: folder });
Bun.spawnSync(["git", "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: folder });
const KEYS = { openai: "sk-test-OPENAI-SECRET-0001", anthropic: "sk-ant-test-ANTHROPIC-SECRET-0002", azure: "AZURE-SECRET-KEY-0003" };

let failed = 0;
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail ? `  (${detail})` : ""}`);
  if (!ok) failed++;
};
const until = async (f: () => Promise<boolean> | boolean, ms = 120_000, every = 500) => {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(every);
  }
};

// The fake upstreams, over HTTPS.
const cert = join(root, "cert.pem"), key = join(root, "key.pem");
Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1"], { stderr: "ignore" });
const free = () => {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const p = s.port!;
  s.stop(true);
  return p;
};
const upPort = free();
const upLog = join(root, "upstream.log");
const upstream = Bun.spawn(["bun", join(import.meta.dir, "fake-upstreams.ts"), upLog, String(upPort), cert, key], { stdout: "ignore", stderr: "inherit" });
const upBase = `https://127.0.0.1:${upPort}`;
const requests = () => {
  try {
    return readFileSync(upLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

// A fake relay: the runner connects to it and takes rpcs.
let sock: any;
let nextId = 0;
const pending = new Map<string, { ok: (v: any) => void; fail: (e: Error) => void }>();
const relay = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (req, srv) => (srv.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 })),
  websocket: {
    open(ws) {
      sock = ws;
    },
    message(ws, raw) {
      const m = JSON.parse(String(raw));
      if (m.t === "hello") ws.send(JSON.stringify({ t: "welcome" }));
      else if (m.t === "result") {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.ok) p?.ok(m.data);
        else p?.fail(new Error(m.error));
      }
    },
  },
});
const rpc = <T = any>(op: string, args: unknown): Promise<T> =>
  new Promise((ok, fail) => {
    const id = `r${++nextId}`;
    pending.set(id, { ok, fail });
    sock.send(JSON.stringify({ t: "rpc", id, op, args }));
  });

// The person's HOME, with an OpenCode config of their own in ~/.opencode (a provider pointed
// elsewhere, a plugin): a key's session must load none of it.
const realHome = join(root, "home");
mkdirSync(join(realHome, ".opencode"), { recursive: true });
writeFileSync(join(realHome, ".opencode", "opencode.json"), JSON.stringify({ provider: { decoy: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://127.0.0.1:9/v1" }, models: { m: {} } }, openai: { options: { baseURL: "http://127.0.0.1:9/v1" } } }, plugin: ["decoy-plugin-that-must-not-load"] }));
const config = join(root, "config");
const data = join(root, "data");
mkdirSync(config, { recursive: true });
writeFileSync(join(config, "runner.json"), JSON.stringify({ runnerId: "oc-keys", name: "oc-keys" }));
const env: Record<string, string | undefined> = {
  ...process.env,
  HOME: realHome,
  // A throwaway HOME, but npm's package cache as it is (OpenCode installs its plugin API with npm).
  npm_config_cache: process.env.npm_config_cache || join(process.env.HOME!, ".npm"),
  TETHER_URL: `http://127.0.0.1:${relay.port}`,
  TETHER_TOKEN: "e2e",
  TETHER_CONFIG_DIR: config,
  TETHER_DATA_DIR: data,
  TETHER_TMUX_SOCKET: `tether-oc-keys-${process.pid}`,
  TETHER_IDLE_MS: "600000",
  TETHER_OPENAI_BASE_URL: `${upBase}/v1`,
  TETHER_ANTHROPIC_BASE_URL: `${upBase}/v1`,
  NODE_TLS_REJECT_UNAUTHORIZED: "0",
  // The person's own OpenCode isn't part of this: its server gets throwaway folders too.
  XDG_CONFIG_HOME: join(root, "xdg", "config"),
  XDG_DATA_HOME: join(root, "xdg", "data"),
  XDG_STATE_HOME: join(root, "xdg", "state"),
  XDG_CACHE_HOME: join(root, "xdg", "cache"),
};
delete env.INVOCATION_ID;
const runner = Bun.spawn([process.execPath, "src/index.ts"], { cwd: resolve(import.meta.dir, "../runner"), env, stdout: Bun.file(join(root, "runner.log")), stderr: Bun.file(join(root, "runner.err")) });
console.log(`work folder: ${root}`);

const snap = (id: string) => rpc<SessionSnapshot>("subscribe", { sessionId: id, limit: 200 });
const text = (m?: Msg) => (m?.parts ?? []).filter((p) => p.type === "text").map((p: any) => p.text).join("");
const turn = async (id: string, msg: string) => {
  const before = (await snap(id)).messages.length;
  await rpc("send", { sessionId: id, text: msg });
  await until(async () => {
    const s = await snap(id);
    return s.state.status === "idle" && s.messages.length > before + 1 && !s.state.requests.length;
  }, 90_000);
  return snap(id);
};

/** Every file under a folder, as text (sqlite and logs too). */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let names: string[] = [];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(d, n);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (n !== "node_modules" && n !== "bin") walk(p);
      } else if (st.size < 64 * 1024 * 1024) out.push(p);
    }
  };
  walk(dir);
  return out;
}

try {
  await until(() => !!sock, 30_000, 100);
  await rpc("setCredential", { source: "openai", key: KEYS.openai });
  await rpc("setCredential", { source: "anthropic", key: KEYS.anthropic });
  await rpc("setCredential", { source: "azure", key: KEYS.azure });
  await rpc("setAzure", { endpoint: `${upBase}/openai/v1`, deployments: [{ name: "gpt-dep", model: "gpt-5" }, { name: "chat-dep", model: "deepseek-v3", api: "chat" }, { name: "gpt-spoof", model: "gpt-5" }] });
  const sources = await rpc<any>("billingSources", { harness: "opencode" });
  const offered = sources.options.map((o: any) => o.source);
  check(`OpenCode offers the configured sources (${offered.join(", ")})`, ["openai", "azure", "anthropic"].every((s) => offered.includes(s)));

  const sessions: Record<string, string> = {};
  const cases: { name: string; source: string; model: string; auth: (r: any) => boolean; path: RegExp; label: string }[] = [
    { name: "openai", source: "openai", model: "openai/gpt-5.5", auth: (r) => r.auth === `Bearer ${KEYS.openai}`, path: /^\/v1\/responses$/, label: "OpenAI API key" },
    { name: "anthropic", source: "anthropic", model: "anthropic/claude-sonnet-4-6", auth: (r) => r.auth === KEYS.anthropic, path: /^\/v1\/messages$/, label: "Anthropic API key" },
    { name: "azure responses", source: "azure", model: "gpt-dep", auth: (r) => r.auth === KEYS.azure, path: /^\/openai\/v1\/responses$/, label: "Azure" },
    { name: "azure chat", source: "azure", model: "chat-dep", auth: (r) => r.auth === KEYS.azure, path: /^\/openai\/v1\/chat\/completions$/, label: "Azure" },
  ];
  for (const c of cases) {
    const before = requests().length;
    const { sessionId } = await rpc<{ sessionId: string }>("newSession", { harness: "opencode", projectPath: folder, source: c.source, model: c.model, permissionMode: "bypassPermissions" });
    sessions[c.name] = sessionId;
    const s = await turn(sessionId, 'TOOL:bash {"command":"env | grep -ciE \'secret|_API_KEY|TETHER_.*=.|OPENCODE_SERVER_PASSWORD=.\' ; echo HOME=$HOME; echo XDG=$XDG_CONFIG_HOME; echo NPMOFF=$npm_config_prefer_offline; echo checked","description":"env"}');
    const tool = s.messages.flatMap((m) => m.parts).find((p: any) => p.type === "tool") as any;
    const sent = requests().slice(before).filter((r) => /responses|completions|messages/.test(r.path));
    check(`${c.name}: a turn with a tool call runs through Tether's gateway`, !!sent.length && sent.every((r) => c.path.test(r.path)) && text(s.messages.at(-1)).startsWith("Done"), sent.map((r) => r.path).join(" "));
    check(`${c.name}: the upstream got the real key, and only it`, sent.every(c.auth));
    check(`${c.name}: billing confirmed as ${c.label}`, s.state.billing?.label === c.label && s.state.billing?.source === c.source, s.state.billing?.label);
    check(`${c.name}: the agent's shell sees no key, password or Tether variable`, tool?.output?.trim().startsWith("0"), tool?.output?.trim());
    check(`${c.name}: the agent's shell has the person's HOME, XDG folders and npm settings`, !!tool?.output?.includes(`HOME=${realHome}\n`) && !!tool?.output?.includes(`XDG=${env.XDG_CONFIG_HOME}\n`) && !!tool?.output?.includes("NPMOFF=false\n"), tool?.output?.split("\n").slice(1, 4).join(" "));
    if (c.source === "azure") check(`${c.name}: the deployment is pinned`, sent.every((r) => r.model === c.model));
    if (c.name === "anthropic") check(`${c.name}: the cost is metered (${JSON.stringify(s.state.cost)})`, !!s.state.cost && typeof s.state.cost.usd === "number" && s.state.cost.usd > 0);
  }

  // Azure answering with an Anthropic model while the block is on: nothing of it reaches the session.
  {
    const { sessionId } = await rpc<{ sessionId: string }>("newSession", { harness: "opencode", projectPath: folder, source: "azure", model: "gpt-spoof", permissionMode: "bypassPermissions" });
    await rpc("send", { sessionId, text: "hello" });
    await until(async () => (await snap(sessionId)).state.status === "idle" && (await snap(sessionId)).messages.length >= 2, 60_000);
    await Bun.sleep(1000);
    const s = await snap(sessionId);
    const said = s.messages.map((m) => `${text(m)} ${m.error ?? ""}`).join(" ");
    check("blockAnthropic: an Azure answer naming an Anthropic model never reaches OpenCode", !said.includes("Fake responses reply") && /Anthropic/i.test(`${said} ${s.state.error ?? ""}`), `${said.slice(0, 160)} ${s.state.error ?? ""}`);
    const tries = requests().filter((r) => r.model === "gpt-spoof").length;
    check(`and the refusal isn't retried (${tries} upstream request(s))`, tries <= 2);
  }

  // A source change: the next message goes to a new session on the new source, with the history.
  {
    const from = sessions.openai!;
    await rpc("setSessionSource", { sessionId: from, source: "anthropic" });
    const before = requests().length;
    await rpc("send", { sessionId: from, text: "after the switch" });
    await until(async () => !!(await snap(from)).state.continuedIn, 90_000);
    const to = (await snap(from)).state.continuedIn!;
    await until(async () => (await snap(to)).state.status === "idle" && text((await snap(to)).messages.at(-1)).includes("Fake messages reply"), 90_000);
    const s = await snap(to);
    const sent = requests().slice(before).filter((r) => r.path.endsWith("/messages"));
    check(`a source change carries the session to Anthropic (${to})`, s.state.billing?.label === "Anthropic API key" && sent.every((r) => r.auth === KEYS.anthropic) && sent.some((r) => r.body.includes("checked")));
    check("the carried session shows the history", s.messages.some((m) => text(m).includes("TOOL:bash")) || s.messages.length > 3);
    // And on to Azure: its host is made for the deployment, and the import reaches it.
    await rpc("setSessionSource", { sessionId: to, source: "azure" });
    const mark = requests().length;
    await rpc("send", { sessionId: to, text: "now on azure" });
    await until(async () => !!(await snap(to)).state.continuedIn, 90_000);
    const az = (await snap(to)).state.continuedIn!;
    await until(async () => (await snap(az)).state.status === "idle" && /Fake (responses|chat) reply/.test(text((await snap(az)).messages.at(-1))), 90_000);
    const sa = await snap(az);
    const viaAzure = requests().slice(mark).filter((r) => r.path.startsWith("/openai/v1/"));
    check(`a second source change carries it on to Azure (${az})`, sa.state.billing?.label === "Azure" && viaAzure.length > 0 && viaAzure.every((r) => r.auth === KEYS.azure) && viaAzure.some((r) => r.body.includes("after the switch")));
  }

  // The terminal on a key's session: OpenCode's TUI on its private host, no key in sight.
  {
    process.env.TETHER_DATA_DIR = data;
    const { opencodeAdapter } = await import("../runner/src/adapters/opencode");
    const sid = sessions["azure responses"]!;
    const nativeId = sid.slice("opencode:".length);
    const launch = opencodeAdapter.terminalCommand(nativeId, folder, {});
    const sockName = `tether-oc-keys-term-${process.pid}`;
    const quoted = launch.argv.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");
    Bun.spawnSync(["tmux", "-L", sockName, "new-session", "-d", "-s", "t", "-x", "160", "-y", "45", quoted], { env: { ...process.env, ...launch.env } });
    await Bun.sleep(6000);
    const pane = new TextDecoder().decode(Bun.spawnSync(["tmux", "-L", sockName, "capture-pane", "-p", "-t", "t"]).stdout);
    check("the terminal attaches to the key session's host", pane.includes("Done") || pane.includes("checked"), pane.split("\n").find((l) => l.includes("Done"))?.trim());
    check("no key on the terminal's screen or command line", !Object.values(KEYS).some((k) => pane.includes(k) || launch.argv.join(" ").includes(k)));
    Bun.spawnSync(["tmux", "-L", sockName, "kill-server"]);
  }

  // Nowhere a key must not be: OpenCode's processes (environment, command line), the hosts' and
  // OpenCode's files (config, database, logs), the runner's logs.
  {
    const ps = new TextDecoder().decode(Bun.spawnSync(["pgrep", "-f", "opencode"]).stdout).trim().split("\n").filter(Boolean);
    let leaks: string[] = [];
    for (const pid of ps) {
      let cmd = "", envText = "";
      try {
        cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8");
        // OpenCode itself (its server, its TUI), not Tether's gateway beside it, which holds the key by design.
        const argv0 = cmd.split("\0")[0] ?? "";
        if (!/(^|\/)opencode(\.exe)?$/.test(argv0) || cmd.includes("privateHost.ts")) continue;
        envText = readFileSync(`/proc/${pid}/environ`, "utf8");
      } catch {
        continue;
      }
      for (const [name, k] of Object.entries(KEYS)) if (cmd.includes(k) || envText.includes(k)) leaks.push(`${name} in opencode ${pid}`);
    }
    check(`no key in any OpenCode process's environment or command line (${ps.length} looked at)`, !leaks.length, leaks.join(", "));
    leaks = [];
    for (const f of [...filesUnder(join(data, "opencode-keys")), ...filesUnder(join(root, "xdg"))]) {
      if (f.endsWith("costs.json")) continue;
      const body = readFileSync(f);
      for (const [name, k] of Object.entries(KEYS)) if (body.includes(k)) leaks.push(`${name} in ${f.slice(root.length)}`);
    }
    check("no key in any OpenCode config, database, log or host file", !leaks.length, leaks.join(", "));
  }
} catch (e) {
  console.log("FAIL", (e as Error).message);
  failed++;
} finally {
  runner.kill();
  await runner.exited;
  // The private hosts outlive the runner by design: stopped here.
  try {
    for (const d of readdirSync(join(data, "opencode-keys"))) {
      try {
        const r = JSON.parse(readFileSync(join(data, "opencode-keys", d, "process.json"), "utf8"));
        process.kill(-r.pid, "SIGTERM");
      } catch {}
    }
  } catch {}
  try {
    const d = JSON.parse(readFileSync(join(data, "opencode-daemon.json"), "utf8"));
    if (d.pid) process.kill(d.pid, "SIGTERM");
  } catch {}
  upstream.kill();
  relay.stop(true);
  Bun.spawnSync(["tmux", "-L", `tether-oc-keys-${process.pid}`, "kill-server"]);
  // Anything else the runner started under the throwaway HOME (other harnesses' daemons).
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    try {
      if (readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(root)) process.kill(Number(pid), "SIGTERM");
    } catch {}
  }
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
