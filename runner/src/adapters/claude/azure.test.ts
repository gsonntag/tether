// Claude Code on an Azure deployment: its Foundry provider confirmed before anything is sent, a lease
// whose environment holds only a loopback capability, and an ambient Foundry setting never inherited.
import { expect, test } from "bun:test";
import type { CredentialSnapshot } from "../../credentials";
import { claudeEnv, claudeKeyLease, confirmClaudeBilling, CLAUDE_AUTH_ENV } from "./credentials";
import { claudeAdapter } from "./index";
import { askWith } from "./ask";

const key = `fake-azure-${crypto.randomUUID()}`;
const azure: CredentialSnapshot = { source: "azure", revision: "r", key, endpoint: "https://r.openai.azure.com/openai/v1", deployment: "deepseek", api: "chat", blockAnthropic: true };

test("Azure is confirmed only by the Foundry provider, and labelled Azure", () => {
  expect(confirmClaudeBilling({ apiProvider: "foundry" }, azure)).toEqual({ kind: "provider", label: "Azure" });
  for (const account of [undefined, { apiProvider: "firstParty", subscriptionType: "max" }, { apiProvider: "bedrock" }, { apiProvider: "firstParty", apiKeySource: "apiKeyHelper" }]) {
    expect(() => confirmClaudeBilling(account, azure)).toThrow("Claude could not confirm Azure");
  }
  // A Foundry report never confirms a key or a plan.
  expect(() => confirmClaudeBilling({ apiProvider: "foundry" }, { source: "subscription", revision: "s" })).toThrow("Sending is blocked");
  expect(claudeAdapter.billing!.keys).toContain("azure");
  expect(claudeAdapter.billing!.label("azure")).toEqual({ kind: "provider", label: "Azure" });
});

test("no ambient Foundry or Azure setting reaches Claude; the lease's environment has no key", async () => {
  const env = claudeEnv(azure, { PATH: "/bin", AZURE_OPENAI_API_KEY: key, ANTHROPIC_FOUNDRY_API_KEY: "ambient", ANTHROPIC_FOUNDRY_RESOURCE: "r", ANTHROPIC_FOUNDRY_BASE_URL: "https://x", CLAUDE_CODE_USE_FOUNDRY: "1" });
  for (const k of ["ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_RESOURCE", "ANTHROPIC_FOUNDRY_BASE_URL", "CLAUDE_CODE_USE_FOUNDRY", "AZURE_OPENAI_API_KEY"]) expect(env[k]).toBeUndefined();
  expect(CLAUDE_AUTH_ENV).toContain("ANTHROPIC_FOUNDRY_AUTH_TOKEN");
  const lease = claudeKeyLease(azure);
  try {
    expect(lease.helper).toBe("");
    expect(lease.env).toMatchObject({ CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_DEFAULT_SONNET_MODEL: "deepseek" });
    expect(lease.env!.ANTHROPIC_FOUNDRY_BASE_URL).toStartWith("http://127.0.0.1:");
    expect(JSON.stringify({ ...env, ...lease.env })).not.toContain(key);
  } finally { await lease.close(); }
});

test("claudeAsk on Azure runs on the session's deployment and reports the gateway's cost", async () => {
  const costs: unknown[] = [];
  let options: any;
  const answer = await askWith({
    bin: "/fake/claude",
    lease: (() => ({ helper: "", env: { CLAUDE_CODE_USE_FOUNDRY: "1" }, cost: () => ({ usd: 0.01, estimated: true, complete: true }), close() {} })) as never,
    query: (({ prompt, options: o }: any) => {
      options = o;
      const out: any[] = [];
      let wake: () => void = () => {};
      void (async () => { for await (const _ of prompt) { out.push({ type: "result", subtype: "success", is_error: false, result: "Draft" }); wake(); } })();
      return { initializationResult: async () => ({}), accountInfo: async () => ({ apiProvider: "foundry" }), close() {},
        async *[Symbol.asyncIterator]() { for (;;) { if (out.length) { yield out.shift(); continue; } await new Promise<void>((r) => (wake = r)); } } };
    }) as never,
  }, "/tmp", "Write it", { credential: azure, timeoutMs: 5000, onCost: (c: unknown) => costs.push(c) } as never);
  expect(answer).toBe("Draft");
  expect(options.model).toBe("deepseek");
  expect(options.maxBudgetUsd).toBeUndefined();
  expect(costs).toEqual([{ usd: 0.01, estimated: true, complete: true }]);
});

test("the terminal launcher's Azure lease reports its costs to the runner's hooks socket", async () => {
  const { mkdirSync, mkdtempSync, readFileSync, writeFileSync, chmodSync, statSync, existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { CredentialStore } = await import("../../credentials");
  const { HookServer, terminalCostToken, terminalCostTokenFile } = await import("../../terminal/hooks");
  const { claudeTerminalScripts } = await import("./credentials");
  const root = "/tmp/claude-1001/keys/unit"; mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "azure-term-"));
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(
    [{ id: "c", model: "DeepSeek-V4", choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }] },
      { id: "c", model: "DeepSeek-V4", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { id: "c", model: "DeepSeek-V4", choices: [], usage: { prompt_tokens: 1000, completion_tokens: 500 } }].map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } }) });
  const costs: [string, string, any, string][] = [];
  const hooks = new HookServer(join(dir, "h.sock"), () => {}, () => {}, (r) => { costs.push([r.sessionId, r.lease, r.cost, r.tui]); });
  hooks.start();
  try {
    const file = join(dir, "credentials.json");
    const store = new CredentialStore(file);
    store.set("azure", `fake-term-${crypto.randomUUID()}`);
    store.setAzure({ endpoint: `https://placeholder.openai.azure.com/openai/v1`, deployments: [] });
    // The fake upstream is plain HTTP on loopback: written into the file as the deployment's endpoint.
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.azureSettings.deployments = [{ name: "ds", api: "chat", type: "global", rates: { input: 1, cached: 0.1, output: 2 }, endpoint: `https://x.invalid/openai/v1` }];
    writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
    // A stand-in for claude: one request through the lease's gateway, as Claude Code's Foundry provider sends it.
    const fakeClaude = join(dir, "claude");
    writeFileSync(fakeClaude, `#!/usr/bin/env bun\nconst r = await fetch(process.env.ANTHROPIC_FOUNDRY_BASE_URL + "/v1/messages?beta=true", { method: "POST", headers: { "x-api-key": process.env.ANTHROPIC_FOUNDRY_API_KEY }, body: JSON.stringify({ model: "x", max_tokens: 5, stream: true, messages: [{ role: "user", content: "hi" }] }) });\nawait r.text();\nawait Bun.sleep(300);\n`);
    chmodSync(fakeClaude, 0o755);
    const credential = new CredentialStore(file).snapshot("azure", "ds")!;
    const { launcher } = claudeTerminalScripts(file);
    // Route the deployment's https endpoint to the fake: the gateway fetches through this preload.
    const preload = join(dir, "route.ts");
    writeFileSync(preload, `const real = globalThis.fetch; globalThis.fetch = (u, o) => real(String(u).replace("https://x.invalid", "http://127.0.0.1:${upstream.port}"), o);\n`);
    const tokenFile = terminalCostTokenFile(hooks.socketPath, "claude:term", "t-claude-term");
    expect((statSync(tokenFile).mode & 0o777)).toBe(0o600);
    const p = Bun.spawn([process.execPath, "--preload", preload, launcher, file, credential.revision, "azure", fakeClaude, "--settings", "{}", "--model", "ds"], {
      env: { ...process.env, TETHER_TERMINAL_COST_SOCKET: hooks.socketPath, TETHER_TERMINAL_COST_SESSION: "claude:term", TETHER_TERMINAL_COST_TUI: "t-claude-term", TETHER_TERMINAL_COST_TOKEN_FILE: tokenFile }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    expect(await p.exited).toBe(0);
    // Read and gone: the token never sat in the launcher's environment.
    expect(existsSync(tokenFile)).toBe(false);
    // The launcher waits for its last report before it exits: nothing to wait for here.
    expect(costs.some(([, , c]) => c.complete)).toBe(true);
    // Without the launch's token (another session's tool, say), nothing is taken.
    const before = costs.length;
    // Nor with another TUI's token for the same session.
    for (const [token, tui] of [[undefined, "t-claude-term"], ["forged", "t-claude-term"], [terminalCostToken(hooks.socketPath, "claude:other", "t-claude-term"), "t-claude-term"], [terminalCostToken(hooks.socketPath, "claude:term", "t-claude-other"), "t-claude-term"]]) {
      await fetch(`http://tether/cost?s=claude%3Aterm&t=${tui}`, { method: "POST", unix: hooks.socketPath, body: JSON.stringify({ id: "azure-x", token, cost: { usd: 99, estimated: true, complete: true } }) } as any);
    }
    expect(costs).toHaveLength(before);
    const last = costs.at(-1)!;
    expect(last[0]).toBe("claude:term");
    expect(last[1]).toStartWith("azure-");
    expect(last[3]).toBe("t-claude-term");
    expect(last[2]).toMatchObject({ usd: (1000 + 1000) / 1e6, complete: true });
  } finally { hooks.stop(); upstream.stop(true); }
}, 20_000);

test("a broken cost key never stops a terminal launch: it goes without a cost token", async () => {
  const { mkdirSync, mkdtempSync, writeFileSync, chmodSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = "/tmp/claude-1001/keys/unit"; mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "badkey-"));
  // Not private to this user: never trusted, never replaced.
  writeFileSync(join(dir, "terminal-cost.key"), "a".repeat(64));
  chmodSync(join(dir, "terminal-cost.key"), 0o644);
  const good = mkdtempSync(join(root, "goodkey-"));
  const credential = { source: "subscription" as const, revision: "s", file: join(dir, "credentials.json") };
  const broken = claudeAdapter.terminalCommand("n1", "/tmp", { fresh: true, credential, report: { socketPath: join(dir, "h.sock"), sessionId: "claude:n1", tui: "t" } } as any);
  expect(broken.env?.TETHER_TERMINAL_COST_TOKEN_FILE).toBeUndefined();
  expect(broken.argv.length).toBeGreaterThan(3);
  const ok = claudeAdapter.terminalCommand("n1", "/tmp", { fresh: true, credential, report: { socketPath: join(good, "h.sock"), sessionId: "claude:n1", tui: "t" } } as any);
  expect(ok.env?.TETHER_TERMINAL_COST_TOKEN_FILE).toStartWith(join(good, "cost-"));
  expect(ok.env?.TETHER_TERMINAL_COST_TUI).toBe("t");
});
