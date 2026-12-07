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
