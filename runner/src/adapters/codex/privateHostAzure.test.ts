// The real private host on Azure, in front of a fake Azure, with a stand-in for Codex: the block's
// last layer (requests naming, and answers from, an Anthropic model) and its off switch.
import { afterAll, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AZURE_ANTHROPIC_ANSWER, AZURE_ANTHROPIC_BLOCKED } from "../../../../shared/azurePolicy";

const key = `fake-azure-${crypto.randomUUID()}`;
const event = (o: { type: string }) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
const asked: { path: string; model: string }[] = [];
const upstream = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    if (req.method === "GET") return Response.json({ object: "list", data: [{ id: "gpt-6-luna" }, { id: "claude-sonnet-4-5" }, { id: 7 }] });
    const body = await req.json().catch(() => ({})) as any;
    asked.push({ path: new URL(req.url).pathname, model: body.model });
    const model = body.model === "spoofed" ? "claude-sonnet-4-5-20250929" : body.model;
    const usage = { input_tokens: 5, output_tokens: 2, input_tokens_details: { cached_tokens: 0 } };
    if (body.stream === false) return Response.json({ id: "r1", model, output: [{ type: "message", content: [{ type: "output_text", text: "SECRET TEXT" }] }], usage });
    return new Response(event({ type: "response.created", response: { id: "r1", model } } as any) + event({ type: "response.output_text.delta", delta: "SECRET TEXT" } as any)
      + event({ type: "response.completed", response: { id: "r1", model, usage, output: [] } } as any), { headers: { "content-type": "text/event-stream" } });
  },
});
const hosts: ChildProcess[] = [];
afterAll(() => { for (const h of hosts) h.kill("SIGTERM"); upstream.stop(true); });

async function host(deployment: string, o: { block?: "0"; file?: string } = {}) {
  const root = "/tmp/claude-1001/keys/unit"; mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "azure-host-"));
  const home = join(dir, "home"), project = join(dir, "project");
  mkdirSync(home, { recursive: true }); mkdirSync(project, { recursive: true });
  const stand = join(dir, "codex"); writeFileSync(stand, "#!/bin/sh\nexec sleep 60\n"); chmodSync(stand, 0o755);
  const env: Record<string, string | undefined> = { ...process.env, TETHER_GATEWAY_KEY: key, TETHER_GATEWAY_DEPLOYMENT: deployment, ...(o.block ? { TETHER_GATEWAY_BLOCK_ANTHROPIC: o.block } : {}), ...(o.file ? { TETHER_GATEWAY_FILE: o.file } : {}), TETHER_GATEWAY_PRICING: JSON.stringify({ type: "global", rates: { input: 1, cached: 0, output: 1 } }) };
  const child = spawn(process.execPath, [join(import.meta.dir, "privateHost.ts"), home, project, "azure", `http://127.0.0.1:${upstream.port}/openai/v1`, "azure-host", stand], { stdio: "ignore", env });
  hosts.push(child);
  for (let i = 0; i < 200 && !existsSync(join(home, "source.json")); i++) await Bun.sleep(25);
  const { proxyBase } = JSON.parse(readFileSync(join(home, "source.json"), "utf8"));
  const bearer = readFileSync(join(home, "bearer"), "utf8");
  const send = (model: string, stream = true, path = "/responses", method = "POST") => fetch(`${proxyBase}${path}`, { method, headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify({ model, stream, input: [] }) } : {}) });
  return Object.assign(send, { home });
}

test("Azure inference is pinned to the host's deployment; only Codex's routes go out", async () => {
  const send = await host("gpt");
  asked.length = 0;
  // Whatever model a request names (an Anthropic one too), it goes to the deployment.
  expect(await (await send("claude-sonnet-4-5")).text()).toContain("SECRET TEXT");
  expect(asked).toEqual([{ path: "/openai/v1/responses", model: "gpt" }]);
  for (const [path, method] of [["/files", "GET"], ["/chat/completions", "POST"], ["/responses/abc", "GET"], ["/models", "POST"], ["/responses/compact", "POST"]]) {
    expect((await send("gpt", true, path, method)).status).toBe(404);
  }
  expect(asked).toHaveLength(1);
}, 20_000);

test("the model list goes through, without Anthropic's", async () => {
  const send = await host("gpt");
  const res = await send("", true, "/models", "GET");
  expect(res.status).toBe(200);
  expect((await res.json() as any).data).toEqual([{ id: "gpt-6-luna" }]);
}, 20_000);

test("on by default: an Anthropic deployment is refused, and an answer from one never reaches Codex", async () => {
  const named = await (await host("claude-sonnet-4-5"))("x");
  expect(named.status).toBe(403);
  expect((await named.json() as any).error.message).toBe(AZURE_ANTHROPIC_BLOCKED);
  const send = await host("spoofed");
  const streamed = await (await send("x")).text();
  expect(streamed).not.toContain("SECRET TEXT");
  expect(streamed).toContain("response.failed");
  expect(streamed).toContain(AZURE_ANTHROPIC_ANSWER);
  const whole = await send("x", false);
  expect(whole.status).toBe(403);
  expect(await whole.text()).not.toContain("SECRET TEXT");
}, 20_000);

test("turned off, a spoofed answer goes through; turned on in the credentials file, the next request is checked again", async () => {
  const root = "/tmp/claude-1001/keys/unit";
  const file = join(mkdtempSync(join(root, "azure-policy-")), "credentials.json");
  writeFileSync(file, JSON.stringify({ version: 3, azureSettings: { deployments: [], blockAnthropic: false } }), { mode: 0o600 });
  const send = await host("spoofed", { block: "0", file });
  expect(await (await send("x")).text()).toContain("SECRET TEXT");
  // Remote compaction (older Codex builds) only while the block is off.
  const reports = () => Object.entries(JSON.parse(readFileSync(join(send.home, "costs.json"), "utf8")).sessions["azure-host"].reports) as [string, any][];
  const before = new Set(reports().map(([id]) => id));
  expect((await send("x", false, "/responses/compact")).status).toBe(200);
  // Priced like inference, from its usage: 5 in and 2 out at $1 per 1M.
  expect(reports().filter(([id]) => !before.has(id)).map(([, r]) => [r.usd, r.complete])).toEqual([[7e-6, true]]);
  writeFileSync(file, JSON.stringify({ version: 3, azureSettings: { deployments: [] } }), { mode: 0o600 });
  expect((await send("x", false, "/responses/compact")).status).toBe(404);
  const now = await (await send("x")).text();
  expect(now).not.toContain("SECRET TEXT");
  expect(now).toContain(AZURE_ANTHROPIC_ANSWER);
}, 20_000);
