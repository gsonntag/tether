// Claude Code always asks for thinking, at whatever effort the person picked; a Responses deployment
// may not reason at all, not take that effort, or not give summaries. Azure's 400 says which
// (`error.param`, `error.code`): the request goes again with just that changed, and the deployment's
// limit is remembered for later requests (per runner process, by endpoint and deployment).

export interface ReasoningLimit { none?: boolean; noSummary?: boolean; maxEffort?: string }
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];
const limits = new Map<string, ReasoningLimit>();

/** Applies what's known of the deployment to a request before it goes. */
export function applyReasoningLimit(key: string, body: any) {
  const limit = limits.get(key);
  if (!limit || !body.reasoning) return;
  if (limit.none) { delete body.reasoning; return; }
  if (limit.noSummary) delete body.reasoning.summary;
  if (limit.maxEffort && EFFORTS.indexOf(body.reasoning.effort) > EFFORTS.indexOf(limit.maxEffort)) body.reasoning.effort = limit.maxEffort;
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
    // "Supported values are: 'low', 'medium' and 'high'." The highest at or below what was asked.
    const asked = EFFORTS.indexOf(body.reasoning.effort);
    const supported = [...message.matchAll(/'([a-z]+)'/g)].map((m) => m[1]!).filter((e) => EFFORTS.includes(e) && EFFORTS.indexOf(e) < asked);
    const next = supported.sort((a, b) => EFFORTS.indexOf(b) - EFFORTS.indexOf(a))[0] ?? EFFORTS[asked - 1];
    if (!next || asked <= 0) return false;
    body.reasoning.effort = next;
    limits.set(key, { ...limit, maxEffort: next });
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
