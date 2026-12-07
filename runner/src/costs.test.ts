import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addSideCost, CostLedger, estimateTokenCost, priceResponse } from "./costs";

const file = () => { const root = "/tmp/claude-1001/keys/unit"; mkdirSync(root, { recursive: true }); return join(mkdtempSync(join(root, "cost-")), "costs.json"); };
describe("session API dollars", () => {
  test("cumulative process reports replace replayed totals and add across processes and restart", () => {
    const path = file(), ledger = new CostLedger(path);
    expect(ledger.get("s")).toEqual({ estimated: true, complete: false, reasons: ["earlier-usage"] });
    expect(ledger.begin("s", true)).toEqual({ usd: 0, estimated: false, complete: true });
    ledger.report("s", "first-process", { usd: 0.1, estimated: true, complete: true });
    ledger.report("s", "first-process", { usd: 0.3, estimated: true, complete: true });
    ledger.report("s", "first-process", { usd: 0.3, estimated: true, complete: true });
    expect(ledger.report("s", "second-process", { usd: 0.2, estimated: true, complete: true })).toEqual({ usd: 0.5, estimated: true, complete: true });
    expect(new CostLedger(path).get("s")).toEqual({ usd: 0.5, estimated: true, complete: true });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).not.toContain("transcript");
  });
  test("unknown history/rates remain unknown, never a complete partial subtotal", () => {
    const ledger = new CostLedger();
    expect(ledger.report("older", "new", { usd: 2, estimated: true, complete: true })).toEqual({ usd: 2, estimated: true, complete: false, reasons: ["earlier-usage"] });
    ledger.begin("new", true);
    ledger.report("new", "priced", { usd: 1, estimated: true, complete: true });
    expect(ledger.report("new", "unpriced", { estimated: true, complete: false })).toEqual({ usd: 1, estimated: true, complete: false, reasons: ["no-usage"] });
    expect(ledger.report("new", "unpriced", { usd: 0.5, estimated: true, complete: true })).toEqual({ usd: 1.5, estimated: true, complete: true });
    ledger.markUnknown("new");
    expect(ledger.get("new")).toMatchObject({ usd: 1.5, complete: false, reasons: ["terminal"] });
    ledger.begin("new", true);
    expect(ledger.get("new").complete).toBe(false);
  });
  test("a failed request without final usage preserves its known subtotal but invalidates completeness", () => {
    const ledger = new CostLedger();
    ledger.begin("s", true);
    ledger.report("s", "query", { usd: 0.2, estimated: true, complete: true });
    expect(ledger.report("s", "query", { estimated: true, complete: false })).toEqual({ usd: 0.2, estimated: true, complete: false, reasons: ["no-usage"] });
  });
  test("special report ids are safe and lower cumulative totals cannot reduce prior totals", () => {
    const ledger = new CostLedger();
    ledger.begin("__proto__", true);
    ledger.report("__proto__", "__proto__", { usd: 0.4, estimated: true, complete: true });
    expect(ledger.report("__proto__", "__proto__", { usd: 0.2, estimated: true, complete: true }).usd).toBe(0.4);
    expect(ledger.get("__proto__").usd).toBe(0.4);
  });
  test("failed persistence does not expose an unsaved report in the in-memory ledger", () => {
    const path = file();
    mkdirSync(path, { recursive: true });
    const ledger = new CostLedger(path);
    expect(() => ledger.report("s", "r", { usd: 1, estimated: true, complete: true })).toThrow("Couldn't save");
    expect(ledger.has("s")).toBe(false);
    expect(ledger.get("s")).toEqual({ estimated: true, complete: false, reasons: ["earlier-usage"] });
  });
  test("a corrupt saved ledger cannot turn lost costs into a new zero total", () => {
    const path = file(); writeFileSync(path, '{broken', { mode: 0o600 });
    const ledger = new CostLedger(path);
    expect(ledger.begin("s", true).complete).toBe(false);
    expect(ledger.report("s", "now", { usd: 0.3, estimated: true, complete: true }).complete).toBe(false);
    expect(() => ledger.report("s", "bad", { usd: NaN, estimated: true, complete: true })).toThrow("Invalid");
    expect(() => ledger.report("s", "missing", { estimated: true, complete: true })).toThrow("Invalid");
  });
  test("OpenAI standard estimates subtract cached input instead of double billing it", () => {
    const value = estimateTokenCost("gpt-6-luna", { input: 100_000, cached: 50_000, output: 10_000, write30m: 0, write12h: 0 }, { tier: "default" });
    expect(value.complete).toBe(true);
    expect(value.estimated).toBe(true);
    expect(value.usd).toBeCloseTo(0.0105, 10);
    expect(estimateTokenCost("gpt-6.1-sol", { input: 100_000, cached: 0, output: 1_000, write30m: 0, write12h: 0 }, { tier: "standard" }).usd).toBeCloseTo(0.21, 10);
  });
  test("OpenAI cache write tiers use their published multipliers and require a full breakdown", () => {
    const base = { input: 100_000, output: 0, cached: 10_000 };
    const priced = estimateTokenCost("gpt-6-luna", { ...base, write30m: 20_000, write12h: 30_000 }, { tier: "standard" });
    expect(priced.usd).toBeCloseTo((40_000 * 0.1 + 10_000 * 0.01 + 20_000 * 0.125 + 30_000 * 0.25) / 1_000_000, 12);
    for (const usage of [base, { ...base, write30m: 20_000 }, { ...base, write30m: 90_001, write12h: 0 }, { ...base, write30m: -1, write12h: 0 }]) {
      expect(estimateTokenCost("gpt-6-luna", usage, { tier: "standard" })).toMatchObject({ estimated: true, complete: false });
    }
  });
  test("unknown models, tiers, long context and invalid usage are not guessed", () => {
    const usage = { input: 1000, output: 100, cached: 0 };
    for (const result of [
      estimateTokenCost("unknown", { ...usage, write30m: 0, write12h: 0 }, { tier: "default" }),
      estimateTokenCost("gpt-6-luna", { ...usage, write30m: 0, write12h: 0 }),
      estimateTokenCost("gpt-6-luna", { ...usage, write30m: 0, write12h: 0 }, { tier: "priority" }),
      estimateTokenCost("gpt-6-luna", { ...usage, write30m: 0, write12h: 0, input: 272_001 }, { tier: "default" }),
      estimateTokenCost("gpt-6-luna", { ...usage, write30m: 0, write12h: 0, cached: 1001 }, { tier: "default" }),
      estimateTokenCost("gpt-6-luna", { ...usage, write30m: 0, write12h: 0, input: -1 }, { tier: "default" }),
    ]) expect(result.usd === undefined && !result.complete && result.reasons?.length).toBe(1);
  });
});

// Shaped as the docs show: the reference's usage, the guide's write breakdown, and what Codex really sends.
describe("pricing a finished response", () => {
  const codex = JSON.stringify({ model: "gpt-6-luna", stream: true, input: [{ type: "message", content: "a line with \"ttl\":\"12h\" in it" }] });
  const response = (details: object, more: object = {}) => ({
    id: "resp_1", model: "gpt-6-luna", service_tier: "default", output: [],
    usage: { input_tokens: 100_000, output_tokens: 1_000, input_tokens_details: { cached_tokens: 40_000, ...details } }, ...more,
  });
  const breakdown = { cache_write_tokens: 50_000, cache_write_tokens_details: { ttl_30m_tokens: 20_000, ttl_12h_tokens: 30_000 } };
  // 10k ordinary, 40k cached, 1k output at gpt-6-luna's rates
  const rest = (10_000 * 0.1 + 40_000 * 0.01 + 1_000 * 0.5) / 1e6;
  const at30m = rest + (50_000 * 0.125) / 1e6;

  test("the full documented shape prices both lifetimes", () => {
    const cost = priceResponse("openai", response(breakdown), { request: codex });
    expect(cost.usd).toBeCloseTo(rest + (20_000 * 0.125 + 30_000 * 0.25) / 1e6, 10);
    expect(cost).toMatchObject({ estimated: true, complete: true });
    expect(cost.reasons).toBeUndefined();
  });
  test("the prod session's shape: a write total, no lifetimes, no tier, a request that chose neither", () => {
    const cost = priceResponse("openai", response({ cache_write_tokens: 50_000 }, { service_tier: undefined }), { request: codex });
    expect(cost.usd).toBeCloseTo(at30m, 10);
    expect(cost).toEqual({ usd: cost.usd, estimated: true, complete: true, notes: ["no-cache-ttl", "tier:missing"] });
  });
  test("standard by default: default and standard, or auto and missing on a request that left it", () => {
    for (const service_tier of ["default", "standard"]) expect(priceResponse("openai", response({ cache_write_tokens: 0 }, { service_tier }), { request: codex }).reasons).toBeUndefined();
    for (const service_tier of ["auto", null, undefined, ""]) expect(priceResponse("openai", response({ cache_write_tokens: 0 }, { service_tier }), { request: codex })).toMatchObject({ complete: true, estimated: true });
    for (const asked of ["auto", "default", null]) expect(priceResponse("openai", response({ cache_write_tokens: 0 }, { service_tier: undefined }), { request: JSON.stringify({ service_tier: asked }) }).complete).toBe(true);
  });
  test("any other tier, asked for or served, isn't priced as Standard", () => {
    const zero = { cache_write_tokens: 0 };
    expect(priceResponse("openai", response(zero, { service_tier: "priority" }), { request: codex })).toEqual({ estimated: true, complete: false, reasons: ["tier:priority"] });
    expect(priceResponse("openai", response(zero, { service_tier: "flex" }), { request: codex }).reasons).toEqual(["tier:flex"]);
    expect(priceResponse("openai", response(zero, { service_tier: undefined }), { request: JSON.stringify({ service_tier: "priority" }) }).reasons).toEqual(["tier:priority"]);
    expect(priceResponse("openai", response(zero, { service_tier: "auto" }), { request: JSON.stringify({ service_tier: "flex" }) }).reasons).toEqual(["tier:flex"]);
    expect(priceResponse("openai", response(zero, { service_tier: undefined }), { request: "\u0028 not json" }).reasons).toEqual(["tier:missing"]);
    expect(priceResponse("openai", response(zero, { service_tier: undefined })).reasons).toEqual(["tier:missing"]);
  });
  test("a chosen lifetime with no breakdown is the cheaper rate, a lower bound, never complete", () => {
    for (const ttl of [{ prompt_cache_options: { ttl: "12h" } }, { input: [{ prompt_cache_breakpoint: { ttl: "12h" } }] }]) {
      const cost = priceResponse("openai", response({ cache_write_tokens: 50_000 }), { request: JSON.stringify(ttl) });
      expect(cost.usd).toBeCloseTo(at30m, 10);
      expect(cost).toMatchObject({ estimated: true, complete: false, reasons: ["no-cache-ttl"] });
    }
    expect(priceResponse("openai", response({ cache_write_tokens: 50_000 }), { request: JSON.stringify({ prompt_cache_options: { ttl: "30m" } }) }).complete).toBe(true);
    expect(priceResponse("openai", response({ cache_write_tokens: 50_000 }), { request: codex }).complete).toBe(true); // text isn't a setting
  });
  test("a breakdown that doesn't add up, or no write count, is a lower bound", () => {
    const wrong = priceResponse("openai", response({ cache_write_tokens: 50_000, cache_write_tokens_details: { ttl_30m_tokens: 1, ttl_12h_tokens: 2 } }), { request: codex });
    expect(wrong).toMatchObject({ complete: false, reasons: ["no-cache-ttl"] });
    expect(wrong.usd).toBeCloseTo(at30m, 10);
    const none = priceResponse("openai", response({}), { request: codex });
    expect(none).toMatchObject({ complete: false, reasons: ["no-cache-ttl"] });
    expect(none.usd).toBeCloseTo((60_000 * 0.1 + 40_000 * 0.01 + 1_000 * 0.5) / 1e6, 10);
  });
  test("no usage, and writes that exceed the input", () => {
    expect(priceResponse("openai", { id: "resp_1", usage: null, status: "failed" }, { request: codex })).toEqual({ estimated: true, complete: false, reasons: ["no-usage"] });
    expect(priceResponse("openai", undefined).reasons).toEqual(["no-usage"]);
    expect(priceResponse("openai", response({ cache_write_tokens: 100_000 }), { request: codex }).reasons).toEqual(["no-usage"]);
  });
  test("a dated or unlisted model isn't priced, and only its id is kept", () => {
    expect(priceResponse("openai", response({ cache_write_tokens: 0 }, { model: "gpt-6-luna-2026-10-01" }), { request: codex })).toEqual({ estimated: true, complete: false, reasons: ["model:gpt-6-luna-2026-10-01"] });
    expect(priceResponse("openai", response({ cache_write_tokens: 0 }, { model: "not a model: sk-[redacted]" }), { request: codex }).reasons).toEqual(["model:other"]);
    expect(priceResponse("openai", response({ cache_write_tokens: 0 }, { service_tier: "x".repeat(99) }), { request: codex }).reasons).toEqual(["tier:other"]);
  });
  test("long context stays unpriced, at the boundary and over it", () => {
    const usage = (input_tokens: number) => ({ id: "r", model: "gpt-6-luna", service_tier: "default", usage: { input_tokens, output_tokens: 1, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } } });
    expect(priceResponse("openai", usage(272_000), { request: codex }).complete).toBe(true);
    expect(priceResponse("openai", usage(272_001), { request: codex })).toEqual({ estimated: true, complete: false, reasons: ["long-context"] });
  });
  test("tool fees keep the token subtotal and are never complete", () => {
    const cost = priceResponse("openai", response({ cache_write_tokens: 0 }, { output: [{ type: "web_search_call" }] }), { request: codex });
    expect(cost.usd).toBeGreaterThan(0);
    expect(cost).toMatchObject({ complete: false, reasons: ["tool-fee"] });
  });
});

// Azure, from Tether's dated table or the owner's Override. The fake's shapes: Codex sends no tier.
describe("pricing an Azure response", () => {
  const usage = (input_tokens: number, details: object = {}, more: object = {}) => ({
    id: "r", model: "whatever-azure-says", output: [],
    usage: { input_tokens, output_tokens: 1_000, input_tokens_details: { cached_tokens: 40_000, ...details } }, ...more,
  });
  const luna = { model: "gpt-6-luna", type: "global" as const };
  const per = (n: number, rate: number) => (n * rate) / 1e6;
  test("GPT-6.2 Sol prices both write lifetimes and gives a lower bound for a total alone", () => {
    const pricing = { model: "gpt-6.2-sol", type: "global" as const };
    const details = { cache_write_tokens: 30_000 };
    const full = priceResponse("azure", usage(300_000, {
      ...details, cache_write_tokens_details: { ttl_30m_tokens: 10_000, ttl_12h_tokens: 20_000 },
    }), { pricing });
    expect(full).toMatchObject({ complete: true, notes: ["azure-sol-table"] });
    expect(full.usd).toBeCloseTo(per(230_000, 4) + per(40_000, 0.20) + per(10_000, 5) + per(20_000, 10) + per(1_000, 15), 12);
    const partial = priceResponse("azure", usage(300_000, details), { pricing });
    expect(partial).toMatchObject({ complete: false, reasons: ["no-cache-ttl"], notes: ["azure-sol-table"] });
    expect(partial.usd).toBeCloseTo(full.usd! - per(20_000, 5), 12);
  });
  test("short context from the table, with its note, whatever model the response names", () => {
    const cost = priceResponse("azure", usage(100_000, { cache_write_tokens: 0 }), { pricing: luna });
    expect(cost).toMatchObject({ estimated: true, complete: true, notes: ["azure-table"] });
    expect(cost.usd).toBeCloseTo(per(60_000, 0.10) + per(40_000, 0.01) + per(1_000, 0.50), 12);
    // No write count at all: none written.
    expect(priceResponse("azure", usage(100_000), { pricing: luna }).complete).toBe(true);
  });
  test("long context over 272,000 input tokens uses the long rates; the boundary is short", () => {
    expect(priceResponse("azure", usage(272_000), { pricing: luna }).usd).toBeCloseTo(per(232_000, 0.10) + per(40_000, 0.01) + per(1_000, 0.50), 12);
    expect(priceResponse("azure", usage(272_001), { pricing: luna }).usd).toBeCloseTo(per(232_001, 0.20) + per(40_000, 0.02) + per(1_000, 0.75), 12);
  });
  test("cache writes at the table's one write rate, with or without a lifetime breakdown", () => {
    const total = priceResponse("azure", usage(100_000, { cache_write_tokens: 50_000 }), { pricing: luna });
    const expected = per(10_000, 0.10) + per(40_000, 0.01) + per(50_000, 0.125) + per(1_000, 0.50);
    expect(total).toMatchObject({ complete: true, notes: ["azure-table"] });
    expect(total.usd).toBeCloseTo(expected, 12);
    const split = { cache_write_tokens_details: { ttl_30m_tokens: 20_000, ttl_12h_tokens: 30_000 } };
    expect(priceResponse("azure", usage(100_000, { cache_write_tokens: 50_000, ...split }), { pricing: luna }).usd).toBeCloseTo(expected, 12);
    expect(priceResponse("azure", usage(100_000, split), { pricing: luna }).usd).toBeCloseTo(expected, 12);
    expect(priceResponse("azure", usage(100_000, { cache_write_tokens: 70_000 }), { pricing: luna }).reasons).toEqual(["no-usage"]);
    expect(priceResponse("azure", usage(100_000, { cache_write_tokens_details: { ttl_30m_tokens: 1 } }), { pricing: luna }).reasons).toEqual(["no-usage"]);
  });
  test("no table write rate (gpt-5.5, gpt-5.4): writes are unknown, no writes are priced", () => {
    for (const model of ["gpt-5.5", "gpt-5.4"]) {
      expect(priceResponse("azure", usage(100_000, { cache_write_tokens: 1 }), { pricing: { model, type: "global" } })).toEqual({ estimated: true, complete: false, reasons: ["no-write-rate"] });
    }
    expect(priceResponse("azure", usage(100_000, { cache_write_tokens: 0 }), { pricing: { model: "gpt-5.5", type: "global" } }).usd).toBeCloseTo(per(60_000, 5) + per(40_000, 0.5) + per(1_000, 30), 12);
  });
  test("Data Zone has its own rates; gpt-5.4 there has no long rates; Regional isn't in the table", () => {
    expect(priceResponse("azure", usage(100_000), { pricing: { model: "gpt-6-luna", type: "dataZone" } }).usd).toBeCloseTo(per(60_000, 0.11) + per(40_000, 0.011) + per(1_000, 0.55), 12);
    expect(priceResponse("azure", usage(100_000), { pricing: { model: "gpt-5.4", type: "dataZone" } }).usd).toBeCloseTo(per(60_000, 2.75) + per(40_000, 0.28) + per(1_000, 16.5), 12);
    expect(priceResponse("azure", usage(300_000), { pricing: { model: "gpt-5.4", type: "dataZone" } })).toEqual({ estimated: true, complete: false, reasons: ["long-context"] });
    expect(priceResponse("azure", usage(300_000), { pricing: { model: "gpt-5.4", type: "global" } }).complete).toBe(true);
    expect(priceResponse("azure", usage(100_000), { pricing: { model: "gpt-6-luna", type: "regional" } })).toEqual({ estimated: true, complete: false, reasons: ["type:regional"] });
  });
  test("models: lowercased exact ids, a dated version suffix, and nothing else", () => {
    expect(priceResponse("azure", usage(100_000), { pricing: { model: "GPT-6-Luna", type: "global" } }).complete).toBe(true);
    expect(priceResponse("azure", usage(100_000), { pricing: { model: "gpt-5.4-2026-03-05", type: "global" } }).complete).toBe(true);
    for (const [model, reason] of [["DeepSeek-V4", "model:deepseek-v4"], ["gpt-6-luna-mini", "model:gpt-6-luna-mini"], ["gpt-6-luna-0315", "model:gpt-6-luna-0315"], ["", "model:none"], [undefined, "model:none"]] as const) {
      expect(priceResponse("azure", usage(100_000), { pricing: { model, type: "global" } })).toEqual({ estimated: true, complete: false, reasons: [reason] });
    }
    // A request to another deployment gets no pricing at all.
    expect(priceResponse("azure", usage(100_000))).toEqual({ estimated: true, complete: false, reasons: ["model:none"] });
  });
  test("Override: the owner's rates, short only, writes only with a write rate", () => {
    const rates = { input: 3, output: 7, cached: 1 };
    const cost = priceResponse("azure", usage(100_000, { cache_write_tokens: 0 }), { pricing: { model: "DeepSeek-V4", type: "regional", rates } });
    expect(cost).toEqual({ usd: per(60_000, 3) + per(40_000, 1) + per(1_000, 7), estimated: true, complete: true });
    expect(priceResponse("azure", usage(100_000, { cache_write_tokens: 10_000 }), { pricing: { ...luna, rates } })).toEqual({ estimated: true, complete: false, reasons: ["no-write-rate"] });
    expect(priceResponse("azure", usage(100_000, { cache_write_tokens: 10_000 }), { pricing: { ...luna, rates: { ...rates, cacheWrite: 4 } } }).usd).toBeCloseTo(per(50_000, 3) + per(40_000, 1) + per(10_000, 4) + per(1_000, 7), 12);
    expect(priceResponse("azure", usage(272_001), { pricing: { ...luna, rates } })).toEqual({ estimated: true, complete: false, reasons: ["long-context"] });
  });
  test("tiers: default, standard, auto or none price; Priority, Flex, Batch and the rest don't", () => {
    for (const service_tier of [undefined, null, "", "default", "standard", "auto"]) expect(priceResponse("azure", usage(100_000, {}, { service_tier }), { pricing: luna }).complete).toBe(true);
    for (const service_tier of ["priority", "flex", "batch", "scale"]) expect(priceResponse("azure", usage(100_000, {}, { service_tier }), { pricing: luna })).toEqual({ estimated: true, complete: false, reasons: [`tier:${service_tier}`] });
    expect(priceResponse("azure", usage(100_000, {}, { service_tier: "priority" }), { pricing: { ...luna, rates: { input: 1, output: 1, cached: 1 } } }).reasons).toEqual(["tier:priority"]);
  });
  test("a partial total is never complete: hosted tool fees keep the subtotal", () => {
    const cost = priceResponse("azure", usage(100_000, {}, { output: [{ type: "web_search_call" }] }), { pricing: luna });
    expect(cost.usd).toBeGreaterThan(0);
    expect(cost).toMatchObject({ complete: false, reasons: ["tool-fee"], notes: ["azure-table"] });
    const ledger = new CostLedger();
    ledger.begin("s", true);
    ledger.report("s", "a", priceResponse("azure", usage(100_000), { pricing: luna }));
    ledger.report("s", "b", priceResponse("azure", usage(100_000, { cache_write_tokens: 5 }), { pricing: { model: "gpt-5.5", type: "global" } }));
    expect(ledger.get("s")).toMatchObject({ complete: false, reasons: ["no-write-rate"], notes: ["azure-table"] });
  });
});

describe("reasons and carrying", () => {
  test("reasons persist with a report, reach the session, and what isn't a code is dropped", () => {
    const path = file(), ledger = new CostLedger(path);
    ledger.begin("s", true);
    ledger.report("s", "a", { usd: 0.02, estimated: true, complete: true });
    ledger.report("s", "b", { estimated: true, complete: false, reasons: ["tier:scale", "sk-secret text", "model:bad value"] });
    expect(new CostLedger(path).get("s")).toEqual({ usd: 0.02, estimated: true, complete: false, reasons: ["tier:scale"] });
    expect(readFileSync(path, "utf8")).not.toContain("secret");
  });
  test("what a priced report assumed never reads as something missing", () => {
    const ledger = new CostLedger();
    ledger.begin("s", true);
    ledger.report("s", "a", { usd: 0.02, estimated: true, complete: true, notes: ["no-cache-ttl", "tier:missing", "not a code"] });
    expect(ledger.get("s")).toEqual({ usd: 0.02, estimated: true, complete: true, notes: ["no-cache-ttl", "tier:missing"] });
    ledger.report("s", "b", { estimated: true, complete: false, reasons: ["tool-fee"] });
    expect(ledger.get("s")).toMatchObject({ complete: false, reasons: ["tool-fee"], notes: ["no-cache-ttl", "tier:missing"] });
  });
  test("a file from before reasons reads with a code for every gap", () => {
    const path = file();
    writeFileSync(path, JSON.stringify({ version: 1, sessions: {
      s: { complete: true, reports: { r: { estimated: true, complete: false } } },
      // The prod shape: coverage begun partial on a switch, one whole report, no reasons anywhere.
      switched: { complete: false, reports: { p: { usd: 2.28, estimated: true, complete: true } } },
    } }));
    const ledger = new CostLedger(path);
    expect(ledger.get("s")).toEqual({ estimated: true, complete: false, reasons: ["no-usage"] });
    expect(ledger.get("switched")).toEqual({ usd: 2.28, estimated: true, complete: false, reasons: ["earlier-usage"] });
    // Read, not rewritten: the file keeps its shape until something reports.
    expect(JSON.parse(readFileSync(path, "utf8")).sessions.switched).toEqual({ complete: false, reports: { p: { usd: 2.28, estimated: true, complete: true } } });
  });
  test("why coverage isn't whole is kept with the entry, saved, and never makes it whole again", () => {
    const path = file(), ledger = new CostLedger(path);
    expect(ledger.begin("resumed", false)).toEqual({ estimated: false, complete: false, reasons: ["earlier-usage"] });
    ledger.report("resumed", "p", { usd: 0.4, estimated: true, complete: true });
    expect(new CostLedger(path).get("resumed")).toEqual({ usd: 0.4, estimated: true, complete: false, reasons: ["earlier-usage"] });
    ledger.markUnknown("resumed");
    expect(new CostLedger(path).get("resumed").reasons).toEqual(["earlier-usage", "terminal"]);
    expect(ledger.begin("resumed", true).complete).toBe(false);
    ledger.begin("whole", true);
    expect(ledger.markUnknown("whole", "earlier-usage")).toEqual({ estimated: false, complete: false, reasons: ["earlier-usage"] });
    writeFileSync(path, JSON.stringify({ version: 1, sessions: { x: { complete: false, reasons: ["Bearer sk-x", "terminal"], reports: {} } } }));
    expect(new CostLedger(path).get("x").reasons).toEqual(["terminal"]);
  });
  test("an unreadable ledger begins nothing whole, and says why", () => {
    const path = file(); writeFileSync(path, "{broken", { mode: 0o600 });
    expect(new CostLedger(path).begin("new", true)).toMatchObject({ complete: false, reasons: ["earlier-usage"] });
  });
  test("a takeover carries the total once, there and back, and a plan brings nothing", () => {
    const ledger = new CostLedger();
    ledger.begin("key", true);
    ledger.report("key", "r", { usd: 1, estimated: true, complete: true });
    ledger.begin("next", true);
    ledger.report("next", "r2", { usd: 0.5, estimated: true, complete: true });
    expect(ledger.carry("key", "next")).toEqual({ usd: 1.5, estimated: true, complete: true });
    expect(ledger.carry("key", "next")).toEqual({ usd: 1.5, estimated: true, complete: true }); // a replay
    expect(ledger.carry("next", "plan")).toEqual({ usd: 1.5, estimated: true, complete: true }); // kept out of sight
    ledger.begin("back", true);
    ledger.report("back", "r3", { usd: 0.25, estimated: true, complete: true });
    expect(ledger.carry("plan", "back")).toEqual({ usd: 1.75, estimated: true, complete: true });
    expect(ledger.carry("never-metered", "other")).toBeUndefined();
  });
  test("a fallback chain going back and forth counts each spend once", () => {
    const ledger = new CostLedger();
    // one (a plan) -> paid -> one -> paid2 -> one -> paid
    expect(ledger.carry("one", "paid")).toBeUndefined();
    ledger.begin("paid", true);
    ledger.report("paid", "r", { usd: 1, estimated: true, complete: true });
    expect(ledger.carry("paid", "one")?.usd).toBe(1);
    expect(ledger.carry("one", "paid2")?.usd).toBe(1);
    ledger.report("paid2", "r", { usd: 0.5, estimated: true, complete: true });
    expect(ledger.carry("paid2", "one")?.usd).toBe(1.5);
    expect(ledger.carry("one", "paid")?.usd).toBe(1.5);
    ledger.report("paid", "r", { usd: 2, estimated: true, complete: true }); // its cumulative report, grown
    expect(ledger.carry("paid", "one")?.usd).toBe(2.5);
    expect(ledger.carry("one", "paid3")?.usd).toBe(2.5);
  });
  test("what was partial stays partial after a takeover, with its reason", () => {
    const ledger = new CostLedger();
    ledger.begin("a", true);
    ledger.report("a", "r", { usd: 1, estimated: true, complete: true });
    ledger.report("a", "q", { estimated: true, complete: false, reasons: ["long-context"] });
    ledger.begin("b", true);
    expect(ledger.carry("a", "b")).toEqual({ usd: 1, estimated: true, complete: false, reasons: ["long-context"] });
  });
});

test("side queries (generated text on a key) add up in one report of the session's; an unknown spend leaves it partial", () => {
  const ledger = new CostLedger();
  ledger.begin("s", true);
  let side = addSideCost(ledger.reportOf("s", "side-queries"), { usd: 0.002, estimated: true, complete: true });
  ledger.report("s", "side-queries", side);
  ledger.report("s", "turns", { usd: 1, estimated: false, complete: true });
  side = addSideCost(ledger.reportOf("s", "side-queries"), { usd: 0.003, estimated: true, complete: true });
  ledger.report("s", "side-queries", side);
  expect(ledger.get("s")).toMatchObject({ complete: true });
  expect(ledger.get("s").usd).toBeCloseTo(1.005, 6);
  side = addSideCost(ledger.reportOf("s", "side-queries"), { estimated: true, complete: false, reasons: ["no-usage"] });
  ledger.report("s", "side-queries", side);
  expect(ledger.get("s")).toMatchObject({ complete: false });
  expect(ledger.get("s").usd).toBeCloseTo(1.005, 6);
  expect(addSideCost(side, { usd: 0.001, estimated: true, complete: true }).complete).toBe(false);
});

test("a Chat Completions answer is priced as its Azure deployment", async () => {
  const { priceChatCompletion } = await import("./costs");
  const rates = { input: 1, cached: 0.1, output: 2 };
  expect(priceChatCompletion({ prompt_tokens: 1000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 200 } }, { type: "global", rates })).toMatchObject({ usd: (800 * 1 + 200 * 0.1 + 500 * 2) / 1e6, complete: true });
  expect(priceChatCompletion({ prompt_tokens: 10, completion_tokens: 5 }, { type: "global", rates })).toMatchObject({ usd: (10 + 10) / 1e6 });
  expect(priceChatCompletion(undefined, { type: "global", rates })).toMatchObject({ complete: false, reasons: ["no-usage"] });
  expect(priceChatCompletion({ prompt_tokens: 1, completion_tokens: 1 }, { model: "DeepSeek-V4", type: "global" })).toMatchObject({ complete: false, reasons: ["model:deepseek-v4"] });
});

test("claimReport: one session ends up holding a report id, whoever held it before", async () => {
  const { CostLedger } = await import("./costs");
  const l = new CostLedger();
  for (const s of ["a", "b", "c"]) l.begin(s, true);
  l.report("a", "terminal:t#l", { usd: 1, estimated: true, complete: true });
  l.report("b", "terminal:t#l", { usd: 2, estimated: true, complete: true });
  expect(l.claimReport("c", "terminal:t#l")).toBe(true);
  expect([l.reportOf("a", "terminal:t#l"), l.reportOf("b", "terminal:t#l")]).toEqual([undefined, undefined]);
  expect(l.reportOf("c", "terminal:t#l")).toBeDefined();
  expect(l.claimReport("c", "terminal:t#l")).toBe(false);
});

test("claimReport keeps the copy with the higher whole total", async () => {
  const { CostLedger } = await import("./costs");
  const l = new CostLedger();
  for (const s of ["a", "b"]) l.begin(s, true);
  l.report("a", "terminal:t#l", { usd: 5, estimated: true, complete: true });
  l.report("b", "terminal:t#l", { usd: 2, estimated: true, complete: true });
  l.claimReport("b", "terminal:t#l");
  expect(l.reportOf("b", "terminal:t#l")?.usd).toBe(5);
});
