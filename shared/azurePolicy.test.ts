import { expect, test } from "bun:test";
import { AZURE_ANTHROPIC_ANSWER, AZURE_ANTHROPIC_BLOCKED, azureBlockReason, azureBlocksAnthropic, isAnthropicEndpoint, isAnthropicModelId } from "./azurePolicy";

test("Anthropic model ids and deployment names are recognised in any case or wrapping", () => {
  for (const id of ["claude", "Claude-Sonnet-4-5", "claude-opus-4-1-20250805", "us.anthropic.claude-sonnet-4-5-v1:0", "anthropic/claude-3.7", "Anthropic", "anthropic.claude-v2",
    "my-claude-deploy", "CLAUDE3", "myclaude", "prodclaude45", "xanthropicx", "opus", "Sonnet", "haiku-4.5", "sonnet-4-5", "opus[1m]", "fable", "azureml://registries/anthropic/models/x", "foundry/sonnet"]) {
    expect([id, isAnthropicModelId(id)]).toEqual([id, true]);
  }
  for (const id of [undefined, "", "  ", "gpt-6-luna", "DeepSeek-V4", "Kimi-K2-Thinking", "grok-4", "Llama-4-Maverick", "mistral-large", "gpt-5.4-2026-03-05", "opusculum-1", "sonnetry", "phi-4", "o4-mini"]) {
    expect([id, isAnthropicModelId(id)]).toEqual([id, false]);
  }
});

test("Foundry's Anthropic endpoints are recognised", () => {
  expect(isAnthropicEndpoint("https://r.services.ai.azure.com/anthropic")).toBe(true);
  expect(isAnthropicEndpoint("https://r.services.ai.azure.com/anthropic/v1")).toBe(true);
  expect(isAnthropicEndpoint("https://r.services.ai.azure.com/%61nthropic/v1")).toBe(true);
  expect(isAnthropicEndpoint("https://r.openai.azure.com/openai/v1")).toBe(false);
  expect(isAnthropicEndpoint("https://r.services.ai.azure.com/models")).toBe(false);
  expect(isAnthropicEndpoint(undefined)).toBe(false);
});

test("one reason for every layer, the answer's model first", () => {
  expect(azureBlockReason({ endpoint: "https://r.openai.azure.com/openai/v1", deployment: "d", model: "DeepSeek-V4" })).toBeUndefined();
  expect(azureBlockReason({ deployment: "claude-sonnet" })).toBe(AZURE_ANTHROPIC_BLOCKED);
  expect(azureBlockReason({ deployment: "d", model: "claude-opus-4-5" })).toBe(AZURE_ANTHROPIC_BLOCKED);
  expect(azureBlockReason({ endpoint: "https://r.services.ai.azure.com/anthropic" })).toBe(AZURE_ANTHROPIC_BLOCKED);
  expect(azureBlockReason({ deployment: "d", responseModel: "claude-sonnet-4-5-20250929" })).toBe(AZURE_ANTHROPIC_ANSWER);
});

test("the setting fails closed: only an explicit false turns it off", () => {
  expect(azureBlocksAnthropic(undefined)).toBe(true);
  expect(azureBlocksAnthropic({})).toBe(true);
  expect(azureBlocksAnthropic({ blockAnthropic: true })).toBe(true);
  expect(azureBlocksAnthropic({ blockAnthropic: false })).toBe(false);
});
