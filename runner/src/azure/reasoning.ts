// Claude Code always asks for thinking, at whatever effort the person picked; a Responses deployment
// may not reason at all, not take that effort, or not give summaries. Azure's 400 says which
// (`error.param`, `error.code`): the request goes again with just that changed, and the deployment's
// limit is remembered for later requests (per runner process, by endpoint and deployment).

/** `efforts`: the efforts the deployment said it takes (only ever from its own list). */
export interface ReasoningLimit { none?: boolean; noSummary?: boolean; efforts?: string[] }
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];
const limits = new Map<string, ReasoningLimit>();
const order = (e: string) => EFFORTS.indexOf(e);
/** Of the efforts a deployment takes, the highest at or below the one asked for, else the lowest above it. */
function nearest(efforts: string[], asked: string): string | undefined {
  const below = efforts.filter((e) => order(e) <= order(asked)).sort((a, b) => order(b) - order(a))[0];
  return below ?? efforts.filter((e) => order(e) > order(asked)).sort((a, b) => order(a) - order(b))[0];
}

const completionTokens = new Set<string>();
/** Chat deployments that take max_completion_tokens, not max_tokens (gpt-5, o-series): applied before a request goes. */
export function applyChatTokenLimit(key: string, body: any) {
  if (!completionTokens.has(key) || body.max_tokens === undefined) return;
  body.max_completion_tokens = body.max_tokens;
  delete body.max_tokens;
}
/** A Chat refusal asking for max_completion_tokens: the request changed, and the deployment remembered. */
export function relaxChatTokens(key: string, body: any, errorText: string): boolean {
  if (body.max_tokens === undefined || !/max_completion_tokens/.test(errorText)) return false;
  completionTokens.add(key);
  applyChatTokenLimit(key, body);
  return true;
}

/** Applies what's known of the deployment to a request before it goes. */
export function applyReasoningLimit(key: string, body: any) {
  const limit = limits.get(key);
  if (!limit || !body.reasoning) return;
  if (limit.none) { delete body.reasoning; return; }
  if (limit.noSummary) delete body.reasoning.summary;
  if (limit.efforts && typeof body.reasoning.effort === "string") body.reasoning.effort = nearest(limit.efforts, body.reasoning.effort) ?? body.reasoning.effort;
}

/**
 * Whether Azure's refusal was about the reasoning setting, and if so the request is changed (one step)
 * and the limit remembered. Anything else: false, and the refusal stands.
 */
export function relaxReasoning(key: string, body: any, errorText: string): boolean {
  if (!body.reasoning) return false;
  let error: any;
  try { error = JSON.parse(errorText)?.error; } catch { return false; }
  const param = typeof error?.param === "string" ? error.param : "";
  const code = typeof error?.code === "string" ? error.code : "";
  const message = typeof error?.message === "string" ? error.message : "";
  const limit = limits.get(key) ?? {};
  if (param === "reasoning.summary" || /reasoning\.summary/.test(message)) {
    if (!body.reasoning.summary) return false;
    delete body.reasoning.summary;
    limits.set(key, { ...limit, noSummary: true });
    return true;
  }
  if ((param === "reasoning.effort" || /reasoning\.effort/.test(message)) && code === "unsupported_value") {
    const asked = EFFORTS.indexOf(body.reasoning.effort);
    // "Supported values are: 'low', 'medium' and 'high'.": the highest listed at or below what was
    // asked, else the lowest above it, and that's the deployment's (gpt-5-pro takes only 'high').
    const listed = /supported values/i.test(message) ? [...message.slice(message.search(/supported values/i)).matchAll(/'([a-z]+)'/g)].map((m) => m[1]!).filter((e) => EFFORTS.includes(e)) : [];
    if (listed.length) {
      const next = nearest(listed, body.reasoning.effort);
      if (!next || next === body.reasoning.effort) return false;
      body.reasoning.effort = next;
      limits.set(key, { ...limit, efforts: listed });
      return true;
    }
    // No list: one step down for this request only; a guess isn't remembered.
    if (asked <= 0) return false;
    body.reasoning.effort = EFFORTS[asked - 1];
    return true;
  }
  if ((param === "reasoning" || param === "reasoning.effort") && code === "unsupported_parameter"
    || /reasoning(?:\.effort)?'? is not supported|does not support reasoning/i.test(message)) {
    delete body.reasoning;
    limits.set(key, { ...limit, none: true });
    return true;
  }
  return false;
}
