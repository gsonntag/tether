// The way a key session's requests reach its provider: the private host's gateway uses these, and
// so does Settings' Test, so a test goes where a session's request would.
import type { ApiSource } from "./sources";

/** `/responses` under the endpoint, as Codex's provider asks for it (base URL + path). */
export const upstreamUrl = (endpoint: string, path: string) => endpoint.replace(/\/$/, "") + path;

/** The provider's own auth header and nothing of the caller's. */
export function upstreamHeaders(source: ApiSource, key: string, from?: HeadersInit): Headers {
  const headers = new Headers(from);
  for (const h of ["host", "authorization", "api-key", "content-length", "connection"]) headers.delete(h);
  if (source === "azure") headers.set("api-key", key);
  else headers.set("authorization", `Bearer ${key}`);
  return headers;
}

/** What a refused request says. Never the provider's body: it can repeat part of a key. */
export function upstreamFailure(source: ApiSource, status: number): string {
  const name = source === "azure" ? "Azure" : "OpenAI API key";
  return status === 401 || status === 403 ? `${name} rejected the credential. Check ${source === "azure" ? "Settings, Azure" : "Credentials"}.` : status === 429 ? `${name} quota or rate limit reached. The session stopped.` : `${name} request failed (HTTP ${status}). Check the configured source and connection.`;
}

export { testAzure } from "../../azure/upstream";
