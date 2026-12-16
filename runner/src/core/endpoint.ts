// Where the runner dials, and with which token. Either fixed (TETHER_URL and TETHER_TOKEN, as on
// Foliation) or read from a file before every dial (TETHER_URL_FILE), so the desktop app can move
// its local server or rotate the token while the runner keeps running (docs/notes/desktop-plan.md):
//
//   {"url": "http://127.0.0.1:<port>", "token": "…"}       a base URL, as TETHER_URL is
//   {"socket": "/abs/path/app.sock", "token": "…"}          a Unix socket (an SSH host's tunnel)
//
// An optional "appUrl" is where links to the app point (texts, push); it defaults to `url`.
// Errors never quote the token.

import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { registerSecret } from "../credentials";

export type Endpoint = ({ url: string } | { socket: string }) & { token: string; appUrl?: string };

/** The endpoint a URL file names now; throws (with a message safe to log) when it can't be used. */
export function readUrlFile(path: string): Endpoint {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e: any) {
    throw new Error(`can't read ${path} (${e?.code ?? "unreadable"})`);
  }
  return parseUrlFile(text, path);
}

/** An endpoint file's text as an endpoint; throws (with a message safe to log, naming `path`) when it can't be used. */
export function parseUrlFile(text: string, path: string): Endpoint {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error(`${path} isn't valid JSON`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${path} isn't a JSON object`);
  const o = v as Record<string, unknown>;
  if (typeof o.token !== "string" || !o.token) throw new Error(`${path} has no "token"`);
  const appUrl = typeof o.appUrl === "string" && /^https?:\/\//.test(o.appUrl) ? { appUrl: o.appUrl } : {};
  if (typeof o.url === "string" && typeof o.socket === "string") throw new Error(`${path} has both "url" and "socket": give one`);
  if (typeof o.url === "string") {
    if (!/^https?:\/\/[^/]/.test(o.url)) throw new Error(`${path}: "url" must be an http(s) base URL`);
    return { url: o.url, token: o.token, ...appUrl };
  }
  if (typeof o.socket === "string") {
    if (!isAbsolute(o.socket)) throw new Error(`${path}: "socket" must be an absolute path`);
    return { socket: o.socket, token: o.token, ...appUrl };
  }
  throw new Error(`${path} has neither "url" nor "socket"`);
}

/** The runner WebSocket to dial: ws(s)://…/api/runner, or Bun's ws+unix://<socket>:/api/runner. */
export function dialTarget(ep: Endpoint): string {
  if ("socket" in ep) return `ws+unix://${ep.socket}:/api/runner`;
  return ep.url.replace(/^http/, "ws").replace(/\/$/, "") + "/api/runner";
}

/** How the endpoint is named in the log. */
export function describeEndpoint(ep: Endpoint): string {
  return "socket" in ep ? `unix:${ep.socket}` : ep.url;
}

/** Where links to the app point. A socket has no URL of its own: the desktop app's server on this side of the tunnel. */
export function appUrlOf(ep: Endpoint): string {
  return ep.appUrl ?? ("url" in ep ? ep.url : "http://127.0.0.1");
}

/**
 * TETHER_URL_FILE as an endpoint function for the connection: read on every call, and every token
 * it reads is redacted from then on (logs, answers, shell output), as TETHER_TOKEN is.
 */
export function fileEndpoint(path: string, onRead: (ep: Endpoint) => void = () => {}): () => Endpoint {
  return () => {
    const ep = readUrlFile(path);
    registerSecret(ep.token);
    onRead(ep);
    return ep;
  };
}
