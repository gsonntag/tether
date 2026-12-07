// "Block Anthropic models through Azure" (Settings, Azure): on unless the owner turns it off. One
// check, used by the settings save, Test, a session's start and every gateway's requests and answers.

/** What a refused save, start or request says. */
export const AZURE_ANTHROPIC_BLOCKED = "Anthropic models through Azure are blocked (Settings → Azure).";
/** What a refused answer says: Azure named an Anthropic model for the deployment. */
export const AZURE_ANTHROPIC_ANSWER = "Blocked: Anthropic model on Azure";

/** Claude's family names, alone or with a version: `sonnet`, `opus-4.5`, `haiku_4`. */
const ALIAS = /^(?:opus|sonnet|haiku|fable)(?:[-_.]?\d[\w.-]*)?(?:\[1m\])?$/i;

/**
 * Whether a deployment name or model id names an Anthropic model: `claude…` or `anthropic…` as any
 * part of it (`claude-sonnet-4-5`, `us.anthropic.claude-opus`, `anthropic/claude`, `my-claude`), or a
 * family alias on its own (`opus`, `sonnet-4.5`). Case doesn't matter.
 */
export function isAnthropicModelId(value?: string): boolean {
  if (typeof value !== "string") return false;
  const id = value.trim().toLowerCase();
  if (!id) return false;
  if (id.split(/[^a-z0-9]+/).some((part) => part.startsWith("claude") || part.startsWith("anthropic"))) return true;
  const last = id.split(/[/:]/).at(-1) ?? id;
  return ALIAS.test(id) || ALIAS.test(last);
}

/** Whether an endpoint is a Foundry resource's Anthropic API (`…/anthropic`, `…/anthropic/v1`). */
export function isAnthropicEndpoint(endpoint?: string): boolean {
  if (typeof endpoint !== "string" || !endpoint.trim()) return false;
  let path: string;
  let host = "";
  try { const url = new URL(endpoint.trim()); path = url.pathname; host = url.hostname; } catch { path = endpoint; }
  let decoded = path;
  try { decoded = decodeURIComponent(path); } catch {}
  return decoded.toLowerCase().split("/").some((part) => part === "anthropic" || part.startsWith("anthropic.")) || host.toLowerCase().split(".").includes("anthropic");
}

/**
 * Why a request (or its answer) may not go through Azure while the block is on, if it may not:
 * the endpoint is an Anthropic one, or the deployment, its configured model or the model Azure says
 * answered is Anthropic's.
 */
export function azureBlockReason(input: { endpoint?: string; deployment?: string; model?: string; responseModel?: string }): string | undefined {
  if (isAnthropicModelId(input.responseModel)) return AZURE_ANTHROPIC_ANSWER;
  if (isAnthropicEndpoint(input.endpoint) || isAnthropicModelId(input.deployment) || isAnthropicModelId(input.model)) return AZURE_ANTHROPIC_BLOCKED;
  return undefined;
}

/** The setting as saved: anything but an explicit `false` is on. */
export const azureBlocksAnthropic = (setting?: { blockAnthropic?: boolean }) => setting?.blockAnthropic !== false;
