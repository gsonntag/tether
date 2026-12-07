import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CredentialStore, redact } from "./credentials";
import { AzureCredentialCopy } from "./azureCredentialCopy";
import { AZURE_ANTHROPIC_BLOCKED } from "../../shared/azurePolicy";

const dir = () => { const root = "/tmp/claude-1001/keys/unit"; mkdirSync(root, { recursive: true }); return mkdtempSync(join(root, "azure-keys-")); };
const fake = (tag: string) => `fake-${tag}-${crypto.randomUUID()}`;

describe("named Azure keys", () => {
  test("the primary key keeps its slot; named keys are added, renamed without a restart, rotated, and removed", () => {
    const file = join(dir(), "credentials.json");
    const store = new CredentialStore(file);
    const primary = fake("primary"), east = fake("east"), east2 = fake("east2");
    store.set("azure", primary);
    expect(store.status().azure.keys).toEqual([{ id: "default", name: "Default", set: true, last4: primary.slice(-4) }]);
    store.setAzureKey({ id: "default", name: "Main resource" });
    expect(store.status().azure.keys![0]).toMatchObject({ id: "default", name: "Main resource", set: true });
    const added = store.setAzureKey({ name: "Foundry East US2", key: east }).azure.keys!;
    expect(added).toHaveLength(2);
    const id = added[1]!.id;
    expect(added[1]).toEqual({ id, name: "Foundry East US2", set: true, last4: east.slice(-4) });
    expect(() => store.setAzureKey({ name: "main RESOURCE", key: fake("x") })).toThrow("already named");
    expect(() => store.setAzureKey({ name: "No secret" })).toThrow("new key");
    expect(() => store.setAzureKey({ id: crypto.randomUUID(), name: "gone" })).toThrow("removed");
    expect(() => store.setAzureKey({ name: `has ${east}`, key: fake("y") })).toThrow("must not contain a key");
    expect(() => store.setAzureKey({ name: " ", key: fake("y") })).toThrow("key name");
    expect(redact(`x ${east} y`)).toBe("x [redacted] y");

    store.setAzure({ endpoint: "main-res", deployments: [{ name: "luna", model: "gpt-6-luna" }, { name: "deepseek", model: "DeepSeek-V4", api: "chat", keyId: id, endpoint: "https://east.services.ai.azure.com/openai/v1" }] });
    expect(store.snapshot("azure", "luna")).toMatchObject({ key: primary, keyId: "default", api: "responses", endpoint: "https://main-res.openai.azure.com/openai/v1", blockAnthropic: true });
    const ds = store.snapshot("azure", "deepseek")!;
    expect(ds).toMatchObject({ key: east, keyId: id, api: "chat", endpoint: "https://east.services.ai.azure.com/openai/v1" });
    const luna = store.snapshot("azure", "luna")!.revision;
    // A rename restarts nothing; a rotation restarts only that key's deployments.
    store.setAzureKey({ id, name: "Foundry East" });
    expect(store.snapshot("azure", "deepseek")!.revision).toBe(ds.revision);
    store.setAzureKey({ id, name: "Foundry East", key: east2 });
    expect(store.snapshot("azure", "deepseek")!.revision).not.toBe(ds.revision);
    expect(store.snapshot("azure", "deepseek")!.key).toBe(east2);
    expect(store.snapshot("azure", "luna")!.revision).toBe(luna);
    // Old secrets stay redacted: a process may still finish a turn with them.
    expect(redact(east)).toBe("[redacted]");

    // Reloaded from the file: same keys, names and revisions.
    const again = new CredentialStore(file);
    expect(again.status().azure.keys).toEqual(store.status().azure.keys);
    expect(again.snapshot("azure", "deepseek")!.revision).toBe(store.snapshot("azure", "deepseek")!.revision);
    expect(readFileSync(file, "utf8")).toContain('"azureKeyName":"Main resource"');

    // Settings name only saved keys.
    expect(() => store.setAzure({ endpoint: "main-res", deployments: [{ name: "x", keyId: crypto.randomUUID() }] })).toThrow("choose a saved Azure key");
    // Removing a key leaves its deployments unable to start, with a reason naming where to fix it.
    store.unsetAzureKey({ id });
    expect(store.status().azure.keys).toHaveLength(1);
    expect(store.snapshot("azure", "deepseek")).toBeUndefined();
    expect(store.azureProblem("deepseek")).toContain("key was removed");
    expect(store.snapshot("azure", "luna")).toBeDefined();
    store.unsetAzureKey({ id: "default" });
    expect(store.status().azure.keys).toEqual([{ id: "default", name: "Main resource", set: false }]);
    expect(store.azureProblem("luna")).toContain('"Main resource" isn\'t set');
    expect(() => store.unsetAzureKey({ id: "nope" })).toThrow("removed");
  });

  test("a deployment's own endpoint needs no resource; a Chat deployment's revision differs from a Responses one", () => {
    const store = new CredentialStore(join(dir(), "credentials.json"));
    store.set("azure", fake("k"));
    store.setAzure({ endpoint: "", deployments: [{ name: "kimi", model: "Kimi-K2", api: "chat", endpoint: "kimi-res" }, { name: "orphan" }] });
    expect(store.snapshot("azure", "kimi")).toMatchObject({ endpoint: "https://kimi-res.openai.azure.com/openai/v1", api: "chat" });
    expect(store.snapshot("azure", "orphan")).toBeUndefined();
    expect(store.azureProblem("orphan")).toContain("no resource");
    const chat = store.snapshot("azure", "kimi")!.revision;
    store.setAzure({ endpoint: "", deployments: [{ name: "kimi", model: "Kimi-K2", endpoint: "kimi-res" }] });
    expect(store.snapshot("azure", "kimi")!.revision).not.toBe(chat);
    expect(() => store.setAzure({ endpoint: "r", deployments: [{ name: "x", api: "messages" }] })).toThrow("Responses or Chat Completions");
    expect(() => store.setAzure({ endpoint: "r", deployments: [{ name: "x", endpoint: "http://insecure" }] })).toThrow("resource name or HTTPS");
  });

  test("a deployment saved before keeps its revision: only non-defaults join the digest", () => {
    const file = join(dir(), "credentials.json"), key = fake("old");
    writeFileSync(file, JSON.stringify({ version: 3, azure: { key, revision: "rev" }, azureSettings: { endpoint: "https://r.openai.azure.com/openai/v1", deployments: [{ name: "d", model: "gpt-6-luna", type: "global" }] } }), { mode: 0o600 });
    // The digest of a pre-named-keys runner, computed as it did.
    const { createHash } = require("node:crypto");
    const { AZURE_RATES_DATE } = require("../../shared/azureRates");
    const digest = createHash("sha256").update(JSON.stringify(["https://r.openai.azure.com/openai/v1", "d", null, "gpt-6-luna", "global", AZURE_RATES_DATE])).digest("hex").slice(0, 16);
    expect(new CredentialStore(file).snapshot("azure", "d")!.revision).toBe(`rev:${digest}`);
  });

  test("Block Anthropic models: on by default, refuses at save, hides at start; a file is never refused for it", () => {
    const file = join(dir(), "credentials.json");
    const store = new CredentialStore(file);
    store.set("azure", fake("k"));
    expect(store.status().azure.blockAnthropic).toBe(true);
    for (const d of [{ name: "claude-sonnet-4-5" }, { name: "d", model: "claude-opus-4-5" }, { name: "sonnet" }, { name: "d", endpoint: "https://f.services.ai.azure.com/anthropic" }]) {
      expect(() => store.setAzure({ endpoint: "r", deployments: [d] })).toThrow(AZURE_ANTHROPIC_BLOCKED);
    }
    expect(() => store.setAzure({ endpoint: "https://f.services.ai.azure.com/anthropic/v1", deployments: [] })).toThrow(AZURE_ANTHROPIC_BLOCKED);
    // Off: saved, and they start.
    store.setAzure({ endpoint: "r", deployments: [{ name: "claude-sonnet-4-5" }, { name: "gpt" }], blockAnthropic: false });
    expect(store.status().azure.blockAnthropic).toBe(false);
    expect(store.snapshot("azure", "claude-sonnet-4-5")).toMatchObject({ blockAnthropic: false });
    // A browser from before leaves it as it was.
    store.setAzure({ endpoint: "r", deployments: [{ name: "claude-sonnet-4-5" }, { name: "gpt" }] });
    expect(store.status().azure.blockAnthropic).toBe(false);
    const gptOff = store.snapshot("azure", "gpt")!.revision;
    // Turned back on by hand in the file (or by an owner with an old row): the file still reads, the row can't start.
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.azureSettings.blockAnthropic = true;
    writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
    const again = new CredentialStore(file);
    expect(again.status().azure.deployments).toHaveLength(2);
    expect(again.snapshot("azure", "claude-sonnet-4-5")).toBeUndefined();
    expect(again.azureProblem("claude-sonnet-4-5")).toBe(AZURE_ANTHROPIC_BLOCKED);
    // Toggling restarts an idle process on the other rows, so its gateway learns the new setting.
    expect(again.snapshot("azure", "gpt")!.revision).not.toBe(gptOff);
    // Saving with the block on keeps a row saved before (marked, never started); a new or changed one is refused.
    expect(again.setAzure({ endpoint: "r", deployments: [{ name: "claude-sonnet-4-5" }, { name: "gpt" }], blockAnthropic: true }).azure.deployments).toHaveLength(2);
    expect(again.snapshot("azure", "claude-sonnet-4-5")).toBeUndefined();
    expect(() => again.setAzure({ endpoint: "r", deployments: [{ name: "claude-sonnet-4-5", model: "claude-sonnet-4-5" }] })).toThrow(AZURE_ANTHROPIC_BLOCKED);
    expect(() => again.setAzure({ endpoint: "r", deployments: [{ name: "claude-opus" }] })).toThrow(AZURE_ANTHROPIC_BLOCKED);
    expect(() => again.setAzure({ endpoint: "r", deployments: [], blockAnthropic: "no" })).toThrow("valid Azure settings");
  });

  test("a browser from before saving its one deployment keeps the row's key, API, model, endpoint and the block", () => {
    const store = new CredentialStore(join(dir(), "credentials.json"));
    store.set("azure", fake("p"));
    const id = store.setAzureKey({ name: "Other", key: fake("o") }).azure.keys![1]!.id;
    store.setAzure({ endpoint: "r", deployments: [{ name: "ds", model: "DeepSeek-V4", api: "chat", keyId: id, endpoint: "east" }, { name: "b" }], blockAnthropic: false });
    store.set("azure", fake("p2"), "r", "ds", { input: 1, output: 2, cached: 0.5 });
    expect(store.status().azure.deployments![0]).toEqual({ name: "ds", model: "DeepSeek-V4", type: "global", api: "chat", keyId: id, endpoint: "https://east.openai.azure.com/openai/v1", rates: { input: 1, output: 2, cached: 0.5 } });
    expect(store.status().azure.deployments).toHaveLength(2);
    expect(store.status().azure.blockAnthropic).toBe(false);
  });

  test("a value shaped like a key is refused in public metadata, saved or not", () => {
    const store = new CredentialStore(join(dir(), "credentials.json"));
    const hex = "0123456789abcdef0123456789abcdef";
    const b62 = "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAb7cDe0fGh3iJk6lMn9oPq2rSt5uVw8xYz1aBc";
    for (const d of [{ name: `d-${hex}` }, { name: "d", model: b62.slice(0, 48) }, { name: "d", endpoint: `https://x.openai.azure.com/${hex}` }]) {
      expect(() => store.setAzure({ endpoint: "r", deployments: [d] })).toThrow("must not contain a key");
    }
    expect(() => store.setAzureKey({ name: b62.slice(0, 50), key: fake("k") })).toThrow("must not contain a key");
    expect(store.setAzure({ endpoint: "r", deployments: [{ name: "gpt-4o-2024-08-06", model: "Llama-4-Maverick-17B-128E-Instruct-FP8" }] }).azure.deployments).toHaveLength(1);
    // Azure's fine-tuned ids end in .ft-<32 hex>: ids, not keys.
    expect(store.setAzure({ endpoint: "r", deployments: [{ name: "ft", model: "gpt-35-turbo-0613.ft-b044a9d3cf9c4228b5d393567f693b83" }] }).azure.deployments).toHaveLength(1);
    // A row saved before (written to the file by hand, say) never blocks later saves; only new values are checked.
    const file = store.file;
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.azureSettings.deployments.push({ name: `old-${hex}`, type: "global" });
    writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
    const again = new CredentialStore(file);
    expect(again.setAzure({ endpoint: "r", deployments: [...again.azure().deployments, { name: "new" }] }).azure.deployments).toHaveLength(3);
  });

  test("a copy carries the named keys, their names and the block; a runner from before sends only the primary key", () => {
    const source = new CredentialStore(join(dir(), "credentials.json")), target = new CredentialStore(join(dir(), "credentials.json"));
    const sender = new AzureCredentialCopy(source), receiver = new AzureCredentialCopy(target);
    const primary = fake("p"), other = fake("o");
    source.set("azure", primary);
    const id = source.setAzureKey({ name: "Other", key: other }).azure.keys![1]!.id;
    source.setAzureKey({ id: "default", name: "Main" });
    source.setAzure({ endpoint: "r", deployments: [{ name: "a" }, { name: "b", keyId: id, api: "chat" }], blockAnthropic: false });
    const sealed = sender.handle({ t: "azureCopy", id: "e", action: "export", targetKey: receiver.publicKey }, () => {}).data as string;
    expect(sealed).not.toContain(other);
    expect(receiver.handle({ t: "azureCopy", id: "i", action: "import", sealed, replace: false }, () => {})).toEqual({ ok: true, data: null });
    expect(target.status().azure).toEqual(source.status().azure);
    expect(target.snapshot("azure", "b")?.key).toBe(other);
    // From a runner from before: { key, settings } only.
    const older = new CredentialStore(join(dir(), "credentials.json"));
    expect(older.receiveAzureCopy({ key: primary, settings: { endpoint: "https://r.openai.azure.com/openai/v1", deployments: [{ name: "a" }] } }, false)).toBe(true);
    expect(older.status().azure.keys).toEqual([{ id: "default", name: "Default", set: true, last4: primary.slice(-4) }]);
    expect(() => older.receiveAzureCopy({ key: primary, settings: { deployments: [] }, keys: [{ id: "bad", name: "x", key: other }] }, true)).toThrow("copied Azure keys are invalid");
  });
});
