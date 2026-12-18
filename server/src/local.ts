// Local mode (TETHER_LOCAL=1): the server runs inside the desktop app on the user's own computer,
// with no Foliation in front of it (docs/notes/desktop-plan.md, PR 1). Who is calling is decided
// here, never by dev mode's "every browser is the owner":
//
// - The app's window: a random per-launch key (TETHER_LOCAL_KEY) in an HttpOnly, SameSite=Strict
//   cookie the app sets before loading the page. It is the owner.
// - The app's main process: the "app" token in the token file, as `Authorization: Bearer`. Also the
//   owner, over the same browser protocol (it renews through /api/ws-ticket like the page).
// - Runners: any other token in the token file, named after a runner id (`runner-<name>` for a runner
//   the app installed, or an existing runner's own id, e.g. `instance-20260403-0633`, when the app
//   joins a runner already on a host: docs/notes/one-runner.md). Its name limits the ids it may
//   claim, as on Foliation (runnerIds.ts): the name itself or `<name>:<anything>`. The names `app`
//   and `runner` are never runner tokens here: `runner` would get Foliation's owner-token wildcard.
//
// The token file (TETHER_LOCAL_TOKENS, `runner-tokens.json`) maps a name to its token:
//   {"app": "<token>", "runner-mac": "<token>", "runner-devbox": "<token>"}
// The app writes it with mode 600 and may rewrite it at any time; it is read again when it changes.
// A file anyone but its owner may read is refused (no tokens at all), and said so once.
//
// Cookies are not port-scoped, so the cookie alone would let any page on another local port in.
// The exact Host and Origin checks (localHostOk, localOriginOk) are what keep them out, and keep a
// hostile hostname that resolves to 127.0.0.1 (DNS rebinding) out too.

import { statSync, readFileSync } from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import { userInfo } from "node:os";
import { join, normalize, sep } from "node:path";
import type { Viewer } from "./identity";
import { OWNER_RUNNER_TOKEN } from "./runnerIds";

/** The cookie the desktop app sets for its window. */
export const LOCAL_KEY_COOKIE = "tether_local_key";
/** The token file's name for the app's main process. */
export const APP_TOKEN_NAME = "app";
/** The app client's viewer id (the desktop app's main process, token "app"). */
export const LOCAL_APP_ID = "local:app";
/**
 * A runner token's name in local mode: a runner id, no ":" (runnerIds.ts), starting with a letter or
 * digit (never ".", "..", a leading dot or dash); never `app` or `runner`.
 */
const RUNNER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const RESERVED_NAMES = new Set([APP_TOKEN_NAME, OWNER_RUNNER_TOKEN]);
/** Whether a token file entry's name may be a runner token in local mode. */
export const localRunnerName = (name: string) => RUNNER_NAME.test(name) && !RESERVED_NAMES.has(name);
/** Shorter keys and tokens than this are refused: they could be guessed. */
export const MIN_SECRET_LENGTH = 24;

const sameSecret = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The value of one cookie in a Cookie header, or undefined. */
export function cookieValue(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/**
 * The token file, read again whenever it changes (its size, mtime or inode). Unreadable, malformed,
 * or readable by others: no tokens, so every runner and the app client are refused until it's fixed.
 */
// Names in the file that aren't runner tokens (today only "app") must be in RESERVED_NAMES above, or
// localRunnerName would take them as a runner token named after that runner id.
export class TokenFile {
  private stamp = "";
  private tokens = new Map<string, string>();
  private complained = "";

  constructor(
    readonly path: string,
    private readonly log: (line: string) => void = () => {},
  ) {}

  /** name → token, as the file says now */
  current(): ReadonlyMap<string, string> {
    let st;
    try {
      st = statSync(this.path);
    } catch {
      return this.fail("missing", `the token file ${this.path} isn't there: no runner or app client can connect`);
    }
    const stamp = `${st.ino}:${st.size}:${st.mtimeMs}:${st.mode}`;
    if (stamp === this.stamp) return this.tokens;
    this.stamp = stamp;
    if (process.platform !== "win32" && st.mode & 0o077) return this.fail("mode", `the token file ${this.path} may be read by other users (mode ${(st.mode & 0o777).toString(8)}): refusing its tokens until it is mode 600`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      return this.fail("json", `the token file ${this.path} isn't valid JSON: no runner or app client can connect`);
    }
    const next = new Map<string, string>();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [name, token] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof token !== "string" || token.length < MIN_SECRET_LENGTH) continue;
        if (name !== APP_TOKEN_NAME && !localRunnerName(name)) continue;
        next.set(name, token);
      }
    }
    this.tokens = next;
    this.complained = "";
    return next;
  }

  private fail(why: string, line: string): ReadonlyMap<string, string> {
    // A bad file keeps its stamp, so it isn't read again until it changes; a missing one has none.
    this.tokens = new Map();
    if (why === "missing") this.stamp = "";
    if (this.complained !== why) {
      this.complained = why;
      this.log(line);
    }
    return this.tokens;
  }

  /** A token's key: its name and a hash of it (never the token), for tokenValid. */
  static keyOf(name: string, token: string): string {
    return `${name}:${createHash("sha256").update(token).digest("hex").slice(0, 32)}`;
  }

  /** Whether the file still has this token (by keyOf): a socket opened with one it lost is closed. */
  tokenValid(key: string): boolean {
    const name = key.slice(0, key.lastIndexOf(":"));
    const token = this.current().get(name);
    return token !== undefined && TokenFile.keyOf(name, token) === key;
  }

  /**
   * Looks at the file every `ms` and calls `changed` when what it says changed (tokens added,
   * removed or rotated), so open sockets can be checked against it. Returns the stop.
   */
  watch(ms: number, changed: () => void): () => void {
    let last = this.fingerprint();
    const t = setInterval(() => {
      const now = this.fingerprint();
      if (now === last) return;
      last = now;
      changed();
    }, ms);
    (t as { unref?: () => void }).unref?.();
    return () => clearInterval(t);
  }

  private fingerprint(): string {
    return [...this.current()].map(([n, t]) => TokenFile.keyOf(n, t)).sort().join(",");
  }

  /** The name of the token presented, or undefined when it matches none. */
  nameOf(token: string): string | undefined {
    let found: string | undefined;
    // Every entry is compared, so the time taken doesn't say which name came close.
    for (const [name, t] of this.current()) if (sameSecret(t, token)) found = name;
    return found;
  }
}

export interface LocalAuth {
  /** the per-launch browser key (TETHER_LOCAL_KEY) */
  browserKey: string;
  tokens: TokenFile;
  /** the owner's display name; the OS user name by default */
  ownerName?: string;
}

/** The owner as local mode presents them (no Foliation identity, no email). */
export function localOwner(name?: string): Viewer {
  let user = name;
  if (!user) {
    try {
      user = userInfo().username;
    } catch {}
  }
  return { id: "local:owner", email: "", name: user || "You", role: "owner", service: false, picture: "" };
}

/**
 * Who is calling in local mode. A Bearer token decides alone (the app client or a runner; any other
 * token, `Bearer dev` included, is nobody). Without one, the browser key cookie makes the owner.
 */
export function localIdentify(auth: LocalAuth): (req: Request) => Promise<Viewer | null> {
  const owner = localOwner(auth.ownerName);
  return async (req) => {
    const header = req.headers.get("authorization");
    if (header !== null) {
      const m = /^Bearer (\S+)$/.exec(header);
      const name = m ? auth.tokens.nameOf(m[1]!) : undefined;
      if (!name) return null;
      const tokenKey = TokenFile.keyOf(name, m![1]!);
      if (name === APP_TOKEN_NAME) return { ...owner, id: LOCAL_APP_ID, name: "Tether app", tokenKey };
      return { id: `svc:local:${name}`, email: "", name, role: "editor", service: true, picture: "", tokenKey, localRunner: true };
    }
    const key = cookieValue(req.headers.get("cookie"), LOCAL_KEY_COOKIE);
    return key && sameSecret(key, auth.browserKey) ? owner : null;
  };
}

/** Local mode answers only requests addressed to exactly 127.0.0.1:<port> or localhost:<port>. */
export function localHostOk(req: Request, port: number): boolean {
  const host = req.headers.get("host");
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

/** A request from a browser page must come from this server's own origin, exactly. No Origin: not a page. */
export function localOriginOk(req: Request, port: number): boolean {
  const origin = req.headers.get("origin");
  if (origin === null) return true;
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

/** Never cached, so a new build is picked up at once: the page, the build stamp and the service worker. */
const NO_CACHE = new Set(["/index.html", "/build.json", "/sw.js", "/swLogic.js", "/manifest.webmanifest"]);

/**
 * A file from the web build (web/dist), with an SPA fallback to index.html for app routes. Never a
 * path outside the folder, never a dotfile. Undefined when there is nothing to serve (no build).
 */
export async function serveStatic(dir: string, req: Request): Promise<Response | undefined> {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("GET only", { status: 405 });
  const url = new URL(req.url);
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return new Response("bad path", { status: 400 });
  }
  if (path.includes("\0") || path.split("/").some((p) => p.startsWith("."))) return new Response("not found", { status: 404 });
  const root = normalize(dir + sep);
  const want = path === "/" ? "/index.html" : path;
  const full = normalize(join(root, want));
  if (!full.startsWith(root)) return new Response("not found", { status: 404 });
  let file = Bun.file(full);
  let served = want;
  if (!(await isFile(full))) {
    // An app route (/s/<id>, /settings): the page. A missing asset (has an extension) or API path: 404.
    if (path.startsWith("/api/") || /\.[A-Za-z0-9]+$/.test(path)) return new Response("not found", { status: 404 });
    const index = join(root, "index.html");
    if (!(await isFile(index))) return undefined;
    file = Bun.file(index);
    served = "/index.html";
  }
  const headers: Record<string, string> = { "X-Content-Type-Options": "nosniff" };
  if (NO_CACHE.has(served)) headers["Cache-Control"] = "no-cache";
  else if (served.startsWith("/assets/")) headers["Cache-Control"] = "public, max-age=31536000, immutable";
  if (served === "/sw.js") headers["Service-Worker-Allowed"] = "/";
  return new Response(req.method === "HEAD" ? null : file, { headers: { "Content-Type": file.type, ...headers } });
}

async function isFile(path: string): Promise<boolean> {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export interface LocalConfig {
  port: number;
  browserKey: string;
  tokensFile: string;
  socket?: string;
  staticDir: string;
  /** the Foliation sign-in file for the cloud bridge (cloudBridge.ts); absent, no bridge */
  cloudFile?: string;
}

/**
 * Local mode's settings from the environment the desktop app starts the server with, or an error
 * that stops it from starting (never a fallback to dev mode):
 * TETHER_LOCAL=1, PORT (fixed: the page's localStorage is per origin), TETHER_LOCAL_KEY (the
 * per-launch browser key), TETHER_LOCAL_TOKENS (runner-tokens.json), optional TETHER_LOCAL_SOCKET
 * and TETHER_WEB_DIR (the web build; web/dist beside the server by default), and optional
 * TETHER_LOCAL_CLOUD (an absolute path: the Foliation sign-in file the cloud bridge reads; the bridge
 * is a client of the web app and never changes who may use this server).
 */
export function localConfigFrom(env: Record<string, string | undefined>, serverDir: string): LocalConfig | { error: string } {
  if (env.FOLIATION_ISSUER) return { error: "TETHER_LOCAL=1 and FOLIATION_ISSUER are both set: local mode never uses Foliation. Unset one." };
  const port = Number(env.PORT);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return { error: "Local mode needs a fixed PORT (the desktop app chooses it once)." };
  const browserKey = env.TETHER_LOCAL_KEY ?? "";
  if (browserKey.length < MIN_SECRET_LENGTH || !/^[\x21-\x7e]+$/.test(browserKey) || browserKey.includes(";")) return { error: `Local mode needs TETHER_LOCAL_KEY: a random key of at least ${MIN_SECRET_LENGTH} printable characters (no ";").` };
  const tokensFile = env.TETHER_LOCAL_TOKENS ?? "";
  if (!tokensFile) return { error: "Local mode needs TETHER_LOCAL_TOKENS: the path of runner-tokens.json." };
  const cloudFile = env.TETHER_LOCAL_CLOUD;
  if (cloudFile !== undefined && !cloudFile.startsWith("/")) return { error: "TETHER_LOCAL_CLOUD must be an absolute path (the Foliation sign-in file), or unset." };
  return {
    port,
    browserKey,
    tokensFile,
    ...(env.TETHER_LOCAL_SOCKET ? { socket: env.TETHER_LOCAL_SOCKET } : {}),
    staticDir: env.TETHER_WEB_DIR || join(serverDir, "..", "web", "dist"),
    ...(cloudFile ? { cloudFile } : {}),
  };
}

/**
 * The desktop window's content security policy (docs/notes/desktop-plan.md, PR 3), sent with every
 * answer in local mode only. xterm adds <style> elements and sets style attributes; messages show
 * `data:` images, the composer `blob:` previews, and remote images come over https. The page talks
 * only to this server: its own origin and its WebSocket on the same port.
 */
export function localCsp(port: number): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src-elem 'self' 'unsafe-inline'",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    `connect-src 'self' ws://127.0.0.1:${port}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}
