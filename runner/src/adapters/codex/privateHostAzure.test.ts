// The real private host on Azure, in front of a fake Azure, with a stand-in for Codex: the block's
// last layer (requests naming, and answers from, an Anthropic model) and its off switch.
import { afterAll, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AZURE_ANTHROPIC_ANSWER, AZURE_ANTHROPIC_BLOCKED } from "../../../../shared/azurePolicy";

const key = `fake-azure-${crypto.randomUUID()}`;
const event = (o: { type: string }) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
const upstream = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const asked = await req.json() as any;
    const model = asked.model === "spoofed" ? "claude-sonnet-4-5-20250929" : asked.model;
    const usage = { input_tokens: 5, output_tokens: 2 };
    if (asked.stream === false) return Response.json({ id: "r1", model, output: [{ type: "message", content: [{ type: "output_text", text: "SECRET TEXT" }] }], usage });
    return new Response(event({ type: "response.created", response: { id: "r1", model } } as any) + event({ type: "response.output_text.delta", delta: "SECRET TEXT" } as any)
      + event({ type: "response.completed", response: { id: "r1", model, usage, output: [] } } as any), { headers: { "content-type": "text/event-stream" } });
  },
});
const hosts: ChildProcess[] = [];
afterAll(() => { for (const h of hosts) h.kill("SIGTERM"); upstream.stop(true); });

async function host(block?: "0") {
  const root = "/tmp/claude-1001/keys/unit"; mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "azure-host-"));
  const home = join(dir, "home"), project = join(dir, "project");
  mkdirSync(home, { recursive: true }); mkdirSync(project, { recursive: true });
  const stand = join(dir, "codex"); writeFileSync(stand, "#!/bin/sh\nexec sleep 60\n"); chmodSync(stand, 0o755);
  const env: Record<string, string | undefined> = { ...process.env, TETHER_GATEWAY_KEY: key, TETHER_GATEWAY_DEPLOYMENT: "gpt", ...(block ? { TETHER_GATEWAY_BLOCK_ANTHROPIC: block } : {}) };
  const child = spawn(process.execPath, [join(import.meta.dir, "privateHost.ts"), home, project, "azure", `http://127.0.0.1:${upstream.port}/openai/v1`, "azure-host", stand], { stdio: "ignore", env });
  hosts.push(child);
  for (let i = 0; i < 200 && !existsSync(join(home, "source.json")); i++) await Bun.sleep(25);
  const { proxyBase } = JSON.parse(readFileSync(join(home, "source.json"), "utf8"));
  const bearer = readFileSync(join(home, "bearer"), "utf8");
  return (model: string, stream = true) => fetch(`${proxyBase}/responses`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify({ model, stream, input: [] }) });
}

test("on by default: a request naming an Anthropic model is refused, and an answer from one never reaches Codex", async () => {
  const send = await host();
  const plain = await send("gpt");
  expect(await plain.text()).toContain("SECRET TEXT");
  const named = await send("claude-sonnet-4-5");
  expect(named.status).toBe(403);
  expect((await named.json() as any).error.message).toBe(AZURE_ANTHROPIC_BLOCKED);
  const streamed = await (await send("spoofed")).text();
  expect(streamed).not.toContain("SECRET TEXT");
  expect(streamed).toContain("response.failed");
  expect(streamed).toContain(AZURE_ANTHROPIC_ANSWER);
  const whole = await send("spoofed", false);
  expect(whole.status).toBe(403);
  expect(await whole.text()).not.toContain("SECRET TEXT");
}, 20_000);

test("turned off, the same requests go through", async () => {
  const send = await host("0");
  expect((await send("claude-sonnet-4-5")).status).toBe(200);
  expect(await (await send("spoofed")).text()).toContain("SECRET TEXT");
}, 20_000);
