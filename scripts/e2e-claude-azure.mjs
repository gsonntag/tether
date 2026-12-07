// Claude Code on Azure deployments that aren't Anthropic's, through the real `claude` and Tether's
// runner, with scripts/fake-responses.ts as Azure: on a Chat Completions and a Responses deployment, a
// turn with a tool call (Bash) and its result, then a second turn; a deployment switch between turns;
// gitDraft (claudeAsk) on the session's deployment; and a deployment Azure answers as Claude, stopped.
// Needs an ISOLATED dev stack whose runner has NODE_TLS_REJECT_UNAUTHORIZED=0 (and, so its transcripts
// stay out of ~/.claude, CLAUDE_CONFIG_DIR set to a scratch folder), fake keys only:
//   BASE=http://127.0.0.1:<vite> RUNNER_ID=<id> FAKE_ENDPOINT=https://127.0.0.1:<port>/openai/v1 \
//     FAKE_LOG=<fake's log> PROJECT=<scratch git folder> node scripts/e2e-claude-azure.mjs
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const { chromium } = await import(process.env.PLAYWRIGHT ?? "/home/ubuntu/foliation/web/site/node_modules/playwright/index.mjs");
const { BASE = "http://127.0.0.1:5180", RUNNER_ID: RUNNER, FAKE_ENDPOINT: FAKE, FAKE_LOG, PROJECT } = process.env;
const SHOTS = process.env.SHOTS ?? "/tmp/claude-1001/azure-e2e/shots";
if (!RUNNER || !FAKE || !FAKE_LOG || !PROJECT) throw new Error("RUNNER_ID, FAKE_ENDPOINT, FAKE_LOG and PROJECT are required");
if (!["127.0.0.1", "localhost"].includes(new URL(BASE).hostname)) throw new Error("Use an isolated loopback dev stack");
mkdirSync(SHOTS, { recursive: true });
const assert = (v, m) => { if (!v) throw new Error(m); };
const until = async (what, f, ms = 90000) => { const end = Date.now() + ms; for (;;) { const v = await f().catch(() => undefined); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 250)); } };
const requests = () => readFileSync(FAKE_LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => { const r = JSON.parse(l); let b = {}; try { b = JSON.parse(r.body); } catch {} return { path: r.path, body: b }; });
mkdirSync(PROJECT, { recursive: true });
try { execFileSync("git", ["-C", PROJECT, "rev-parse"], { stdio: "ignore" }); } catch { execFileSync("git", ["-C", PROJECT, "init", "-q"]); }

const browser = await chromium.launch();
const p = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
const errors = [];
p.on("pageerror", (e) => errors.push(e.message));
await p.goto(`${BASE}/#/settings/azure`);
await p.waitForFunction(() => performance.getEntriesByType("resource").some((e) => e.name.includes("/src/connection.ts")));
const call = (op, args) => p.evaluate(async ({ runner, op, args }) => {
  const url = performance.getEntriesByType("resource").map((e) => e.name).find((n) => n.includes("/src/connection.ts"));
  return (await import(url)).rpc(runner, op, args);
}, { runner: RUNNER, op, args });
const snapshot = (sessionId) => call("subscribe", { sessionId, limit: 200 });
const texts = (snap) => (snap.messages ?? []).map((m) => `${m.role}: ${(m.parts ?? []).map((x) => x.text ?? x.name ?? x.type ?? "").join(" ")}`);
async function turn(sessionId, text, expect) {
  const before = (await snapshot(sessionId)).messages?.length ?? 0;
  await call("send", { sessionId, text });
  return until(`"${expect}" in ${sessionId}`, async () => {
    const snap = await snapshot(sessionId);
    const lines = texts(snap).slice(before);
    if (snap.state?.error) throw new Error(`${sessionId}: ${snap.state.error}`);
    return snap.state?.status === "idle" && lines.some((l) => l.includes(expect)) && snap;
  });
}

try {
  const status = (await call("credentials", {})).azure;
  const other = status.keys.find((k) => k.id !== "default" && k.set);
  assert(status.keys[0].set && other, "set the primary key and a named one first (e2e-azure-policy does)");
  await call("setAzure", { endpoint: FAKE, blockAnthropic: true, deployments: [
    { name: "deepseek-chat", model: "DeepSeek-V4", api: "chat", keyId: other.id, rates: { input: 1, cached: 0.1, output: 2 } },
    { name: "kimi-think", model: "Kimi-K2", api: "chat", rates: { input: 1, cached: 0.1, output: 2 } },
    { name: "luna", model: "gpt-6-luna" },
    { name: "spoofed-chat", api: "chat" },
  ] });
  const sources = (await call("billingSources", { harness: "claude" })).options.find((o) => o.source === "azure");
  assert(sources?.deployments?.length === 4, `Claude isn't offered the Azure deployments: ${JSON.stringify(sources)}`);

  for (const deployment of ["deepseek-chat", "luna"]) {
    const { sessionId } = await call("newSession", { harness: "claude", projectPath: PROJECT, source: "azure", model: deployment, permissionMode: "bypassPermissions" });
    const asked = requests().length;
    const first = await turn(sessionId, "Run the check. FAKE_TOOL", "Tool said: fake-tool-ran");
    const sent = requests().slice(asked).filter((r) => /\/(responses|chat\/completions)$/.test(r.path));
    assert(sent.every((r) => r.body.model === deployment), `${deployment}: a request named another model: ${JSON.stringify(sent.map((r) => r.body.model))}`);
    assert(sent.every((r) => r.path.endsWith(deployment === "luna" ? "/responses" : "/chat/completions")), `${deployment}: wrong API`);
    const followUp = sent.at(-1).body;
    const carried = deployment === "luna" ? followUp.input.some((i) => i.type === "function_call_output" && String(i.output).includes("fake-tool-ran")) : followUp.messages.some((m) => m.role === "tool" && String(m.content).includes("fake-tool-ran"));
    assert(carried, `${deployment}: the tool's result didn't reach Azure`);
    assert(first.state.billing?.label === "Azure" && first.state.billing?.kind === "provider", `${deployment}: billing ${JSON.stringify(first.state.billing)}`);
    assert(texts(first).some((l) => l.includes("Bash")), `${deployment}: no Bash tool card`);
    const second = await turn(sessionId, "And now say hi.", "Fake reply");
    assert(typeof second.state.cost?.usd === "number" || deployment === "luna", `${deployment}: no cost: ${JSON.stringify(second.state.cost)}`);
    console.log(`ok ${deployment}: tool call, its result, a second turn; billing Azure; cost ${JSON.stringify(second.state.cost)}`);
    await p.goto(`${BASE}/#/s/${RUNNER}/${encodeURIComponent(sessionId)}`);
    await p.waitForTimeout(1500);
    await p.screenshot({ path: `${SHOTS}/claude-azure-${deployment}.png` });

    if (deployment === "deepseek-chat") {
      // Between turns: the next send restarts Claude on the new deployment, its reasoning as thinking.
      await call("setModel", { sessionId, model: "kimi-think" });
      const at = requests().length;
      // A thinking-mode deployment: its reasoning on the tool call must go back with the tool's result.
      const switched = await turn(sessionId, "Again, with FAKE_TOOL.", "Tool said: fake-tool-ran");
      const after = requests().slice(at).filter((r) => r.path.endsWith("/chat/completions"));
      assert(after.length && after.every((r) => r.body.model === "kimi-think"), `switch: ${JSON.stringify(after.map((r) => r.body.model))}`);
      assert(switched.state.model === "kimi-think", `switch: model ${switched.state.model}`);
      console.log("ok deployment switch between turns: the next send went to kimi-think");
      // gitDraft runs claudeAsk on the session's own deployment.
      writeFileSync(`${PROJECT}/note-${randomBytes(3).toString("hex")}.txt`, "change\n");
      const before = requests().length;
      await call("gitDraft", { sessionId, kind: "commit" }).catch((e) => console.log(`  gitDraft answered: ${e.message}`));
      const ask = requests().slice(before).filter((r) => r.path.endsWith("/chat/completions"));
      assert(ask.length && ask.every((r) => r.body.model === "kimi-think" && !r.body.tools), `gitDraft requests: ${JSON.stringify(ask.map((r) => r.body.model))}`);
      console.log("ok gitDraft (claudeAsk) went to the session's deployment, no tools");
    }
  }

  // Azure answers as Claude: stopped before any text, the policy's message shown.
  const { sessionId } = await call("newSession", { harness: "claude", projectPath: PROJECT, source: "azure", model: "spoofed-chat", permissionMode: "bypassPermissions" });
  await call("send", { sessionId, text: "Say hi." });
  const stopped = await until("the spoofed deployment stopped", async () => {
    const snap = await snapshot(sessionId);
    const all = JSON.stringify(snap.messages ?? []) + (snap.state?.error ?? "");
    return snap.state?.status === "idle" && all.includes("Blocked: Anthropic model on Azure") && snap;
  });
  assert(!JSON.stringify(stopped.messages).includes("Fake reply"), "the spoofed answer's text reached the transcript");
  console.log("ok block: a deployment Azure answers as Claude is stopped before any text");
  assert(!errors.length, `page errors: ${errors.join("; ")}`);
  console.log("PASS e2e-claude-azure");
} finally { await browser.close(); }
