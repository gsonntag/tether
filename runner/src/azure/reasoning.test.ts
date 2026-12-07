import { expect, test } from "bun:test";
import { applyReasoningLimit, relaxReasoning } from "./reasoning";

const refusal = (param: string, code: string, message: string) => JSON.stringify({ error: { param, code, message, type: "invalid_request_error" } });

test("an unsupported effort is clamped to the highest the deployment lists, reasoning kept, and remembered", () => {
  const body: any = { reasoning: { effort: "xhigh", summary: "auto" } };
  expect(relaxReasoning("e|a", body, refusal("reasoning.effort", "unsupported_value", "Unsupported value: 'xhigh' is not supported with this model. Supported values are: 'low', 'medium' and 'high'."))).toBe(true);
  expect(body.reasoning).toEqual({ effort: "high", summary: "auto" });
  const later: any = { reasoning: { effort: "xhigh", summary: "auto" } };
  applyReasoningLimit("e|a", later);
  expect(later.reasoning).toEqual({ effort: "high", summary: "auto" });
  const lower: any = { reasoning: { effort: "low", summary: "auto" } };
  applyReasoningLimit("e|a", lower);
  expect(lower.reasoning.effort).toBe("low");
  // No list in the message: one step down for that request, and nothing remembered.
  const b2: any = { reasoning: { effort: "high" } };
  expect(relaxReasoning("e|b", b2, refusal("reasoning.effort", "unsupported_value", "Unsupported value."))).toBe(true);
  expect(b2.reasoning.effort).toBe("medium");
  const b3: any = { reasoning: { effort: "high" } };
  applyReasoningLimit("e|b", b3);
  expect(b3.reasoning.effort).toBe("high");
});

test("a deployment taking only a higher effort (gpt-5-pro: 'high') is raised to it, and later requests go there at once", () => {
  const body: any = { reasoning: { effort: "medium", summary: "auto" } };
  expect(relaxReasoning("e|pro", body, refusal("reasoning.effort", "unsupported_value", "Unsupported value: 'medium' is not supported with this model. Supported values are: 'high'."))).toBe(true);
  expect(body.reasoning.effort).toBe("high");
  for (const asked of ["minimal", "low", "medium", "high", "xhigh"]) {
    const later: any = { reasoning: { effort: asked } };
    applyReasoningLimit("e|pro", later);
    expect(later.reasoning.effort).toBe("high");
  }
  // Already at what it lists: nothing more to try.
  expect(relaxReasoning("e|pro", { reasoning: { effort: "high" } }, refusal("reasoning.effort", "unsupported_value", "Supported values are: 'high'."))).toBe(false);
});

test("an unsupported summary drops only the summary", () => {
  const body: any = { reasoning: { effort: "medium", summary: "auto" } };
  expect(relaxReasoning("e|s", body, refusal("reasoning.summary", "unsupported_parameter", "Unsupported parameter: 'reasoning.summary'."))).toBe(true);
  expect(body.reasoning).toEqual({ effort: "medium" });
  const later: any = { reasoning: { effort: "high", summary: "auto" } };
  applyReasoningLimit("e|s", later);
  expect(later.reasoning).toEqual({ effort: "high" });
});

test("reasoning not supported drops it all and is remembered; other 400s aren't reasoning's", () => {
  const body: any = { reasoning: { effort: "medium", summary: "auto" } };
  expect(relaxReasoning("e|n", body, refusal("reasoning.effort", "unsupported_parameter", "Unsupported parameter: 'reasoning.effort' is not supported with this model."))).toBe(true);
  expect(body.reasoning).toBeUndefined();
  const later: any = { reasoning: { effort: "low" } };
  applyReasoningLimit("e|n", later);
  expect(later.reasoning).toBeUndefined();
  for (const text of [refusal("messages", "context_length_exceeded", "too long, reasoning aside"), "not json", refusal("", "invalid_prompt", "summary of the problem")]) {
    expect(relaxReasoning("e|o", { reasoning: { effort: "medium", summary: "auto" } }, text)).toBe(false);
  }
});
