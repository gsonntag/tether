import type { OcSource } from "./gateway";

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

export function azureEfforts(model: string, api?: "responses" | "chat"): string[] {
  const id = model.toLowerCase();
  if (api === "chat") {
    if (/^deepseek-v4/.test(id)) return ["high", "max"];
    if (/^grok-4\.7/.test(id)) return ["low", "medium", "high"];
    if (/^kimi-k3\.1/.test(id)) return ["none", "high"];
  } else if (/^gpt-6(?:\.2-sol|-luna)(?:-|$)/.test(id)) return ["low", "medium", "high", "xhigh"];
  return [];
}

/** A custom provider id doesn't inherit the real model's capabilities or effort variants. */
export function modelCapabilities(source: OcSource, model: string, api?: "responses" | "chat") {
  const id = model.toLowerCase();
  const gpt = /^gpt-(?:[56](?:[.-]|$)|4[.o])/.test(id);
  const image = source === "azure" ? gpt || /^(?:grok-4\.7|kimi-k3\.1-pro)(?:-|$)/.test(id)
    : source === "bedrock" && /(?:^|\.)anthropic\.claude-(?:3|haiku-4|sonnet-4|opus-4)/.test(id);
  const efforts = source === "azure" ? azureEfforts(id, api) : [];
  return {
    ...(image ? { attachment: true, modalities: { input: ["text", "image"], output: ["text"] } } : {}),
    // OpenCode merges configured variants over ones it guesses from the model name.
    ...(efforts.length ? { reasoning: true, variants: Object.fromEntries(EFFORTS.map((e) => [e, efforts.includes(e) ? { reasoningEffort: e } : { disabled: true }])) } : {}),
  };
}
