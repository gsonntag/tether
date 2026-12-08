import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deploymentOfRevision, privateThreadBusy, providerConfig, privateEnvironment, retirePrivateSource, sourceBilling, threadConnection } from "./sources";
import { remember, remembered, rememberIn } from "./remember";
import { codexAdapter } from ".";
import { CredentialStore } from "../../credentials";

let dir: string | undefined;
afterEach(() => { rememberIn(undefined); if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

test("private OpenAI and Azure providers require only the isolated environment key and disallow account fallback", () => {
  const openai = providerConfig("openai");
  const azure = providerConfig("azure", "https://example.openai.azure.com/openai/v1");
  expect(openai["model_providers.tether_openai.requires_openai_auth"]).toBe(false);
  expect(openai["model_providers.tether_openai.env_key"]).toBe("TETHER_CODEX_API_KEY");
  expect(openai["model_providers.tether_openai.base_url"]).toBe("https://api.openai.com/v1");
  expect(azure["model_providers.tether_azure.requires_openai_auth"]).toBe(false);
  expect(azure["model_providers.tether_azure.base_url"]).toBe("https://example.openai.azure.com/openai/v1");
  expect(() => providerConfig("azure")).toThrow("Azure resource");
  expect(sourceBilling("azure")).toEqual({ kind: "provider", label: "Azure" });
  expect(sourceBilling("openai")).toEqual({ kind: "apiKey", label: "OpenAI API key" });
});

test("only Azure enables native stream retries", () => {
  const azure = providerConfig("azure", "https://example.openai.azure.com/openai/v1");
  expect(azure["model_providers.tether_azure.stream_max_retries"]).toBe(5);
  expect(azure["model_providers.tether_azure.request_max_retries"]).toBe(0);
  expect(providerConfig("openai")["model_providers.tether_openai.stream_max_retries"]).toBe(0);
});

test("private processes remove inherited auth and tracing; unset supplies no key", () => {
  const names = ["OPENAI_API_KEY", "CODEX_API_KEY", "AZURE_OPENAI_API_KEY", "ANTHROPIC_API_KEY", "RUST_LOG", "OTEL_EXPORTER_OTLP_ENDPOINT", "TETHER_CODEX_API_KEY", "TETHER_GATEWAY_KEY"];
  const old = Object.fromEntries(names.map((k) => [k, process.env[k]]));
  const key = randomUUID();
  try {
    for (const k of names) process.env[k] = key;
    const env = privateEnvironment("/tmp/private-codex", key);
    expect(env.TETHER_CODEX_API_KEY).toBe(key);
    expect(env.CODEX_HOME).toBe("/tmp/private-codex");
    for (const name of names.filter((n) => n !== "TETHER_CODEX_API_KEY")) expect(env[name]).toBeUndefined();
    expect(privateEnvironment("/tmp/private-codex").TETHER_CODEX_API_KEY).toBeUndefined();
  } finally { for (const name of names) if (old[name] === undefined) delete process.env[name]; else process.env[name] = old[name]; }
});

test("remembering launch settings cannot put a credential into the session store", () => {
  dir = mkdtempSync("/tmp/claude-1001/keys/codex-remember-");
  const file = join(dir, "threads.json");
  rememberIn(file);
  const key = randomUUID();
  remember("id", { start: { model: "gpt-6-luna", credential: { source: "openai", revision: "r", key } }, applied: { model: "gpt-6-luna", credential: { source: "openai", revision: "r", key }, at: 1 } });
  expect(readFileSync(file, "utf8")).not.toContain(key);
  expect(readFileSync(file, "utf8")).not.toContain("credential");
  expect(remembered("id")?.start).toEqual({ model: "gpt-6-luna" });
});

test("a thread on another app-server than the session's source stops before connecting, naming both", async () => {
  rememberIn(undefined);
  remember("api", { source: { id: "private", source: "openai", projectPath: "/tmp" } });
  await expect(threadConnection("api", { source: "subscription", revision: "subscription" })).rejects.toThrow("on OpenAI API key, not this session's ChatGPT plan");
  await expect(threadConnection("subscription", { source: "azure", revision: "a", key: randomUUID(), endpoint: "https://example.com" })).rejects.toThrow("on ChatGPT plan, not this session's Azure");
});

test("what a Codex thread has on record: its private source, else the shared daemon's login", () => {
  rememberIn(undefined);
  remember("api", { source: { id: "private", source: "azure", projectPath: "/tmp" } });
  expect(codexAdapter.billing!.recorded!("api", "/tmp")).toBe("azure");
  expect(codexAdapter.billing!.recorded!("no-record", "/tmp")).toBe("subscription");
});

test("private retirement only considers a confirmed idle thread with no background terminals", () => {
  expect(privateThreadBusy("t", { thread: { id: "t", status: { type: "idle" } } }, { data: [] })).toBe(false);
  expect(privateThreadBusy("t", { thread: { id: "t", status: { type: "active" } } }, { data: [] })).toBe(true);
  expect(privateThreadBusy("t", { thread: { id: "t", status: { type: "unknown" } } }, { data: [] })).toBe(true);
  expect(privateThreadBusy("t", { thread: { id: "t", status: { type: "idle" } } }, { data: [{ processId: "p" }] })).toBe(true);
  expect(() => privateThreadBusy("t", { thread: { id: "other", status: { type: "idle" } } }, { data: [] })).toThrow("left running");
  expect(() => privateThreadBusy("t", { thread: { id: "t" } }, { data: [] })).toThrow("left running");
  expect(() => privateThreadBusy("t", { thread: { id: "t", status: { type: "idle" } } }, {})).toThrow("left running");
});

test("retirement never connects or starts an unrecorded private process or subscription daemon", async () => {
  rememberIn(undefined);
  remember("missing-private", { source: { id: randomUUID().replaceAll("-", ""), source: "openai", projectPath: "/tmp" } });
  await expect(retirePrivateSource("missing-private")).resolves.toBeUndefined();
  remember("subscription", {});
  await expect(retirePrivateSource("subscription")).resolves.toBeUndefined();
});


test("an API source whose mapping cannot be persisted fails before it can be offered as a session", () => {
  dir = mkdtempSync("/tmp/claude-1001/keys/codex-mapping-");
  writeFileSync(join(dir, "not-a-directory"), "x");
  rememberIn(join(dir, "not-a-directory", "threads.json"));
  expect(() => remember("id", { source: { id: "private", source: "openai", projectPath: "/tmp" } })).toThrow("billing source");
});

test("a rejoined Azure process's credential names the deployment its revision was made for", () => {
  dir = mkdtempSync("/tmp/codex-observed-");
  const store = new CredentialStore(join(dir, "credentials.json"));
  store.set("azure", `fake-${randomUUID()}`);
  store.setAzure({ endpoint: "my-res", deployments: [{ name: "luna", model: "gpt-6-luna" }, { name: "sol", model: "gpt-6.2-sol" }] });
  const sol = store.snapshot("azure", "sol")!.revision;
  expect(deploymentOfRevision(store, sol)).toBe("sol");
  // Without it, the send-time check (the snapshot of no deployment) never matches the process.
  expect(store.snapshot("azure")!.revision).not.toBe(sol);
  expect(deploymentOfRevision(store, "unknown")).toBeUndefined();
  expect(deploymentOfRevision(undefined, sol)).toBeUndefined();
});

test("an Azure private host started before the Anthropic guard isn't reused; other sources' are", async () => {
  const { currentHost, PRIVATE_HOST_VERSION } = await import("./sources");
  const azure = { id: "a", source: "azure" as const, projectPath: "/p" };
  expect(currentHost(azure, { pid: 1, birth: "1", revision: "r" })).toBe(false);
  expect(currentHost(azure, { pid: 1, birth: "1", revision: "r", host: PRIVATE_HOST_VERSION })).toBe(true);
  expect(currentHost({ ...azure, source: "openai" }, { pid: 1, birth: "1", revision: "r" })).toBe(true);
});

test("an Azure thread observed on a host from before the guard keeps its revision, marked stale", async () => {
  const { observedCredential } = await import("./sources");
  rememberIn(undefined);
  remember("old-azure", { source: { id: randomUUID().replaceAll("-", ""), source: "azure", projectPath: "/tmp" } });
  // Observed with its billing as it is (the revision it really has), marked stale for the next send.
  expect(observedCredential("old-azure")).toMatchObject({ revision: "unknown", staleHost: true });
  remember("old-openai", { source: { id: randomUUID().replaceAll("-", ""), source: "openai", projectPath: "/tmp" } });
  expect(observedCredential("old-openai").revision).toBe("unknown");
  expect(observedCredential("old-openai").staleHost).toBeUndefined();
});
