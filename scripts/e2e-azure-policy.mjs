// Settings, Azure: named keys, a Chat Completions deployment on its own key and endpoint, and "Block
// Anthropic models through Azure" (on by default) refusing a save and a spoofed answer in Test.
// Against an ISOLATED dev stack whose runner uses fake keys and scripts/fake-responses.ts as Azure:
//   BASE=http://127.0.0.1:<vite> RUNNER_ID=<id> FAKE_ENDPOINT=https://127.0.0.1:<port>/openai/v1 \
//     FAKE_LOG=<fake's log> CREDENTIAL_FILE=<runner's credentials.json> node scripts/e2e-azure-policy.mjs
// The runner needs NODE_TLS_REJECT_UNAUTHORIZED=0 for the fake's certificate. No real Azure usage.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
const { chromium } = await import(process.env.PLAYWRIGHT ?? "/home/ubuntu/foliation/web/site/node_modules/playwright/index.mjs");
const BASE = process.env.BASE ?? "http://127.0.0.1:5180";
const RUNNER = process.env.RUNNER_ID;
const FAKE = process.env.FAKE_ENDPOINT;
const SHOTS = process.env.SHOTS ?? "/tmp/claude-1001/azure-e2e/shots";
if (!RUNNER || !FAKE || !process.env.FAKE_LOG || !process.env.CREDENTIAL_FILE) throw new Error("RUNNER_ID, FAKE_ENDPOINT, FAKE_LOG and CREDENTIAL_FILE are required");
if (!["127.0.0.1", "localhost"].includes(new URL(BASE).hostname)) throw new Error("Use an isolated loopback dev stack");
mkdirSync(SHOTS, { recursive: true });
const keys = [];
const newKey = () => { const k = `test-${randomBytes(24).toString("hex")}`; keys.push(k); return k; };
const assert = (v, m) => { if (!v) throw new Error(m); };
const until = async (what, f, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = await f().catch(() => undefined); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 100)); } };
const fakeRequests = () => readFileSync(process.env.FAKE_LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => { const r = JSON.parse(l); let b = {}; try { b = JSON.parse(r.body); } catch {} return { path: r.path, model: b.model }; });

const browser = await chromium.launch();
const errors = [];
const page = async (phone) => {
  const ctx = await browser.newContext(phone ? { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 900 } });
  const p = await ctx.newPage();
  p.on("pageerror", (e) => errors.push(e.message));
  await p.goto(`${BASE}/#/settings/azure`);
  return p;
};
const call = (p, op, args) => p.evaluate(async ({ runner, op, args }) => {
  const url = performance.getEntriesByType("resource").map((e) => e.name).find((n) => n.includes("/src/connection.ts")) ?? "/src/connection.ts";
  return (await import(url)).rpc(runner, op, args);
}, { runner: RUNNER, op, args });
const status = async (p) => (await call(p, "credentials", {})).azure;
const shot = async (p, name) => { for (const i of await p.locator('input[type="password"]').all()) assert(await i.inputValue() === "", "a key stayed in its field"); await p.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); };
const noKeys = async (p) => { const text = await p.locator("body").innerText(); for (const k of keys) assert(!text.includes(k), "a key shows on the page"); };

try {
  const p = await page(false);
  const form = p.getByRole("form", { name: "Azure settings" });
  await p.getByRole("form", { name: "Azure API key", exact: true }).waitFor();
  const block = form.getByLabel("Block Anthropic models through Azure");
  assert(await block.isChecked(), "the block isn't on by default");
  // The primary key, renamed; a second named key.
  const primary = p.getByRole("form", { name: "Azure API key", exact: true });
  await primary.getByLabel("Key name").fill("Main");
  await primary.locator('input[type="password"]').fill(newKey());
  await primary.getByRole("button", { name: "Save", exact: true }).click();
  await until("primary key saved", async () => (await status(p)).keys[0].set && (await status(p)).keys[0].name === "Main");
  await p.getByRole("button", { name: "Add key", exact: true }).click();
  const added = p.getByRole("form", { name: "New Azure key" });
  await added.getByLabel("New key name").fill("Foundry East");
  await added.getByLabel("New key", { exact: true }).fill(newKey());
  await added.getByRole("button", { name: "Add", exact: true }).click();
  const east = await until("named key saved", async () => (await status(p)).keys.find((k) => k.name === "Foundry East" && k.set));
  console.log("ok keys: primary renamed and set, a named key added");

  // Two rows: a Responses one on the resource and the primary key; a Chat one on its own key and endpoint.
  await form.getByLabel("Resource", { exact: true }).fill(FAKE);
  const row = (n) => p.locator(".t-azure-row").nth(n);
  await form.getByRole("button", { name: "Add deployment", exact: true }).click();
  await form.getByRole("button", { name: "Add deployment", exact: true }).click();
  await row(0).getByLabel("Deployment", { exact: true }).fill("luna");
  await row(0).getByLabel("Model", { exact: true }).fill("gpt-6-luna");
  await row(1).getByLabel("Deployment", { exact: true }).fill("deepseek-chat");
  await row(1).getByLabel("Model", { exact: true }).fill("DeepSeek-V4");
  await row(1).getByLabel("API", { exact: true }).selectOption("chat");
  await row(1).getByLabel("Key", { exact: true }).selectOption(east.id);
  await row(1).getByLabel("Endpoint", { exact: true }).fill(FAKE);
  // A third, Anthropic, row: the page warns, and the runner refuses the save.
  await form.getByRole("button", { name: "Add deployment", exact: true }).click();
  await row(2).getByLabel("Deployment", { exact: true }).fill("claude-sonnet-4-5");
  await row(2).getByText("Anthropic model: blocked").waitFor();
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await p.getByRole("alert").filter({ hasText: "Anthropic models through Azure are blocked" }).waitFor();
  assert(!(await status(p)).deployments.length, "the Anthropic row was saved");
  await shot(p, "azure-blocked-save");
  console.log("ok block: an Anthropic row warns and isn't saved");
  await row(2).getByRole("button", { name: "Remove", exact: true }).click();
  await form.getByRole("button", { name: "Save", exact: true }).click();
  const saved = await until("saved", async () => { const a = await status(p); return a.deployments.length === 2 && a; });
  assert(JSON.stringify(saved.deployments[1]) === JSON.stringify({ name: "deepseek-chat", model: "DeepSeek-V4", type: "global", api: "chat", keyId: east.id, endpoint: FAKE }), `saved: ${JSON.stringify(saved.deployments)}`);
  const sources = (await call(p, "billingSources", { harness: "codex" })).options.find((o) => o.source === "azure");
  assert(JSON.stringify(sources?.deployments) === JSON.stringify([{ name: "luna", model: "gpt-6-luna" }]), `Codex is offered a Chat deployment: ${JSON.stringify(sources)}`);

  const test = async (n, expect) => {
    await row(n).getByRole("button", { name: "Test", exact: true }).click();
    const result = row(n).locator(".t-azure-result");
    const text = await until(`Test ${expect}`, async () => { const t = await result.innerText(); return t !== "Testing…" && t; });
    assert(text === expect, `Test said "${text}", not "${expect}"`);
  };
  const before = fakeRequests().length;
  await test(0, "OK · luna");
  await test(1, "OK · deepseek-chat");
  const sent = fakeRequests().slice(before);
  assert(sent[0].path === "/openai/v1/responses" && sent[1].path === "/openai/v1/chat/completions" && sent[1].model === "deepseek-chat", `Test requests: ${JSON.stringify(sent)}`);
  console.log("ok Test: Responses and Chat Completions deployments, each where a session's requests go");

  // A deployment Azure answers as Claude: Test fails while the block is on, passes with it off.
  await form.getByRole("button", { name: "Add deployment", exact: true }).click();
  await row(2).getByLabel("Deployment", { exact: true }).fill("spoofed-router");
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await until("spoofed saved", async () => (await status(p)).deployments.length === 3);
  await test(2, "Blocked: Anthropic model on Azure");
  await shot(p, "azure-spoofed-blocked");
  await block.uncheck();
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await until("block off", async () => (await status(p)).blockAnthropic === false);
  await test(2, "OK · claude-sonnet-4-5-20250929");
  await block.check();
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await until("block on", async () => (await status(p)).blockAnthropic === true);
  console.log("ok block: a spoofed Anthropic answer fails Test while on, passes while off");
  await noKeys(p);
  await shot(p, "azure-desktop");
  const phone = await page(true);
  await phone.locator(".t-azure-row").nth(2).waitFor();
  assert(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "the phone page overflows sideways");
  await shot(phone, "azure-phone");
  const file = readFileSync(process.env.CREDENTIAL_FILE, "utf8");
  for (const k of keys) assert(file.includes(k), "a key isn't in the private file");
  assert(!errors.length, `page errors: ${errors.join("; ")}`);
  console.log("PASS e2e-azure-policy");
} finally { await browser.close(); }
