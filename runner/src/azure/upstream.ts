// Where an Azure deployment's requests go, for every harness: its endpoint (its own, else the
// resource's) plus its wire API's path, with the key in `api-key`. Settings' Test goes the same way.
import type { AzureWireApi } from "../../../shared/credentials";
import type { CredentialSnapshot } from "../credentials";
import { upstreamHeaders, upstreamUrl } from "../adapters/codex/upstream";
import { answerBlocked, answerModel } from "./guard";

/** The path under the endpoint a deployment's inference requests use. */
export const azurePath = (api?: AzureWireApi) => api === "chat" ? "/chat/completions" : "/responses";

const CODE = /^[A-Za-z0-9._:-]{1,64}$/;
const TEST_MS = 30_000;
/**
 * One tiny request to a saved deployment: a few tokens of real Azure usage, run only when asked.
 * The answer is a few words: OK with the model Azure says runs it, or what went wrong. No response
 * text, header or key leaves here. While the block is on, an answer naming an Anthropic model fails.
 */
export async function testAzure(c?: CredentialSnapshot): Promise<{ ok: boolean; text: string }> {
  if (!c?.key || !c.endpoint || !c.deployment) return { ok: false, text: !c ? "Save it, with the key, first" : "Not saved" };
  const chat = c.api === "chat";
  let res: Response;
  const post = (body: object) => fetch(upstreamUrl(c.endpoint!, azurePath(c.api)), {
    method: "POST",
    headers: upstreamHeaders("azure", c.key!, { "content-type": "application/json" }),
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(TEST_MS),
  });
  try {
    const chatBody = { model: c.deployment, messages: [{ role: "user", content: "Reply OK." }], max_tokens: 16, stream: false };
    res = await post(chat ? chatBody : { model: c.deployment, input: "Reply OK.", max_output_tokens: 16, stream: false, store: false });
    // gpt-5 and o-series Chat deployments take max_completion_tokens instead: once more with it.
    if (chat && res.status === 400) {
      const text = await res.text();
      if (/max_completion_tokens/.test(text)) res = await post({ ...chatBody, max_tokens: undefined, max_completion_tokens: 16 });
      else res = new Response(text, { status: 400 });
    }
  } catch (e) {
    return { ok: false, text: (e as Error)?.name === "TimeoutError" ? "No answer in 30 s" : "Can't reach the endpoint" };
  }
  let json: any;
  try { json = await res.json(); } catch {}
  const clean = (v: unknown) => (typeof v === "string" && CODE.test(v) && !v.includes(c.key!) ? v : undefined);
  if (res.ok) {
    const blocked = c.blockAnthropic !== false && answerBlocked(answerModel(json));
    if (blocked) return { ok: false, text: blocked };
    const model = clean(answerModel(json));
    return { ok: true, text: model ? `OK · ${model}` : "OK" };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, text: "Key rejected" };
  if (res.status === 404) return { ok: false, text: "Deployment not found" };
  if (res.status === 429) return { ok: false, text: "Rate limited" };
  const code = clean(json?.error?.code);
  return { ok: false, text: `HTTP ${res.status}${code ? ` · ${code}` : ""}` };
}
