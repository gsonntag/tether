// The HTTP and WebSocket front of the server: authenticates browsers (owners and shared people, same-origin)
// and runners (an app service token), then hands every parsed frame to the relay.

import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { CLOSE_REAUTH, PROTOCOL_VERSION, type PushKeys, type RunnerBuild } from "../../shared/protocol";
import { malformedId, parseBrowserMessage, parseRunnerMessage } from "../../shared/wire";
import { browserUser, DEV, isOwner, isRunner, isSharedPerson, viewerFrom, type Viewer } from "./identity";
import { Relay } from "./relay";
import { listedTenant, type RunnerOwners } from "./tenancy";
import { localCsp, localHostOk, localOriginOk, serveStatic } from "./local";
import { chmodSync, existsSync, lstatSync, unlinkSync } from "node:fs";

type Conn = { kind: "browser" | "runner"; viewer: Viewer };

export interface AppOptions {
  port: number;
  hostname: string;
  relay?: Relay;
  /** extra origins allowed to open the browser socket, e.g. a dev UI on another port */
  allowedOrigins?: string[];
  log?: (line: string) => void;
  /** dev mode (no Foliation identity); defaults to identity.ts's DEV */
  dev?: boolean;
  /** the app's VAPID keys (push.ts); push is off without them */
  push?: PushKeys;
  /** the server's own build stamp (deploys from main) */
  build?: RunnerBuild;
  /** who is calling; identity.ts's viewerFrom unless a test stands in for the edge */
  identify?: (req: Request) => Promise<Viewer | null>;
  /** how often browser sockets past their sign-in deadline are closed (relay.sweep) */
  sweepMs?: number;
  /** several tenants on this app (tenancy.ts, TETHER_RUNNER_OWNERS); absent: one tenant */
  owners?: RunnerOwners | null;
  /**
   * Local mode (TETHER_LOCAL=1, the desktop app; local.ts): never dev mode, `identify` required,
   * exact loopback Host and Origin on every request, 401 when signed out, the web build served.
   */
  local?: LocalOptions;
}

export interface LocalOptions {
  /** the web build (web/dist) to serve, with an SPA fallback to index.html */
  staticDir?: string;
  /**
   * The token file (local.ts TokenFile): sockets opened with a token it no longer has (removed or
   * rotated) are closed when it changes, looked at every `tokenCheckMs` (2 s).
   */
  tokens?: { tokenValid(key: string): boolean; watch(ms: number, changed: () => void): () => void };
  tokenCheckMs?: number;
  /** also listen on this Unix socket, for runners only (SSH tunnels); no Host check there */
  socket?: string;
}

/**
 * Dev mode treats every browser as the owner, so it must only answer requests addressed to a
 * loopback name. Otherwise a page on evil.example that rebinds its DNS to 127.0.0.1 would pass
 * the same-origin check (its Origin and Host would both be evil.example) and become the owner.
 */
export function loopbackHost(req: Request): boolean {
  const host = req.headers.get("host") ?? "";
  let name: string;
  try {
    name = new URL(`http://${host}`).hostname;
  } catch {
    return false;
  }
  return name === "localhost" || name === "127.0.0.1" || name === "[::1]";
}

/**
 * A send buffer this full means the other side can't keep up: Bun closes it (protocol.ts, slow
 * sockets). Bytes. Three times the largest frame a runner may send (shared/limits.ts
 * FRAME_BYTES_MAX), so a single big snapshot never closes a socket that is merely slow.
 */
export const BACKPRESSURE_LIMIT = 12 * 1024 * 1024;

/**
 * A browser socket must come from a page on this app's own host: without the check, any site the
 * owner visits could open one with their cookies (cross-site WebSocket hijacking). A request with
 * no Origin isn't from a browser page, so it can't be that attack; it still needs an owner identity.
 */
export function originAllowed(req: Request, extra: string[] = []): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    return false;
  }
  // Foliation's edge keeps the public Host header; vite's dev proxy keeps the page's host too.
  if (host === req.headers.get("host")) return true;
  return extra.includes(origin);
}

/** `stop` stops the server and the sweep. */
export function startApp(opts: AppOptions): { server: Server<Conn>; socketServer?: Server<Conn>; relay: Relay; stop: () => void } {
  const log = opts.log ?? ((l: string) => console.log(l));
  const local = opts.local;
  // Local mode can never fall through to dev mode (every browser the owner) or to Foliation's identity.
  if (local && !opts.identify) throw new Error("local mode needs its own identify (local.ts)");
  // Local mode is the desktop app's own server: loopback only, whatever a caller passes.
  if (local && opts.hostname !== "127.0.0.1") throw new Error("local mode listens on 127.0.0.1 only");
  const dev = local ? false : (opts.dev ?? DEV);
  const identify = opts.identify ?? viewerFrom;
  const owners = opts.owners ?? null;
  // In the desktop app every runner is the person's (This Mac and its SSH hosts): their sessions may reach each other (shared/peerLink.ts).
  const relay = opts.relay ?? new Relay({ log, push: opts.push, owners, build: opts.build, peerLinks: !!local, appNotices: !!local, cloud: !local && !dev });
  /**
   * Who may open the app: its owners, people it is shared with (editors and viewers, who see only
   * the runners shared with them: shared/access.ts), and with an owner map, anyone it lists
   * (whatever their app role). Never a service token, and never an anonymous visitor.
   */
  const allowed = (v: Viewer | null): v is Viewer =>
    isOwner(v) || isSharedPerson(v) || (!!v && !v.service && !v.guest && !v.id.startsWith("anon:") && listedTenant(owners, v));

  const guard = (what: string, fn: () => void) => {
    try {
      fn();
    } catch (e) {
      // One bad frame must never take the relay down: log it and carry on.
      // A malformed RPC may contain a credential. Never print frame data or exception text.
      log(`dropped a ${what} frame`);
    }
  };

  /** Local mode: open sockets authenticated with a token from the token file (runners, the app client). */
  const tokenSockets = new Set<ServerWebSocket<Conn>>();
  const websocket: WebSocketHandler<Conn> = {
    idleTimeout: 120,
    sendPings: true,
    backpressureLimit: BACKPRESSURE_LIMIT,
    closeOnBackpressureLimit: true,
    maxPayloadLength: 16 * 1024 * 1024,
    open(ws) {
      if (local && ws.data.viewer.tokenKey) tokenSockets.add(ws);
      if (ws.data.kind === "browser") guard("browser open", () => relay.addBrowser(ws, browserUser(ws.data.viewer), PROTOCOL_VERSION, ws.data.viewer.id, ws.data.viewer.role));
      // Its token's name limits which runner ids its hellos may claim (runnerIds.ts).
      else guard("runner open", () => relay.addRunner(ws, ws.data.viewer.name));
    },
    message(ws: ServerWebSocket<Conn>, raw) {
      if (ws.data.kind === "runner") {
        const m = parseRunnerMessage(raw);
        const bad = m ? null : malformedId(raw, "result");
        if (m) guard("runner", () => relay.onRunnerMessage(ws, m));
        else if (bad) guard("runner", () => relay.malformedResult(ws, bad));
      } else {
        const m = parseBrowserMessage(raw);
        const bad = m ? null : malformedId(raw, "rpc");
        if (m) guard("browser", () => relay.onBrowserMessage(ws, m));
        else if (bad) guard("browser", () => relay.malformedRpc(ws, bad));
      }
    },
    close(ws) {
      tokenSockets.delete(ws);
      guard("close", () => (ws.data.kind === "runner" ? relay.removeRunner(ws) : relay.removeBrowser(ws)));
    },
  };

  /** Every HTTP answer, before local mode adds its content security policy. */
  const route = async (req: Request, srv: Server<Conn>): Promise<Response | undefined> => {
    const url = new URL(req.url);
    if (local) {
      // Every request, the health check and WebSocket upgrades included (local.ts: DNS rebinding,
      // other pages on other local ports).
      if (!localHostOk(req, srv.port!)) return new Response("this server answers only 127.0.0.1 and localhost on its own port", { status: 403 });
      if (!localOriginOk(req, srv.port!)) return new Response("cross-origin request refused", { status: 403 });
    }
    if (url.pathname === "/api/health") return Response.json({ ok: true });
    if (dev && !loopbackHost(req)) return new Response("dev mode answers only localhost", { status: 403 });

    const viewer = await identify(req);
    if (url.pathname === "/api/me") {
      if (!viewer) return Response.json({ error: "unauthenticated" }, { status: 401 });
      return Response.json({ ...browserUser(viewer), allowed: allowed(viewer), dev, ...(local ? { local: true } : {}) });
    }
    if (url.pathname === "/api/ws-ticket") {
      // Same checks as opening the socket: the ticket keeps a socket open (tickets.ts).
      const noStore = { "Cache-Control": "no-store" };
      if (req.method !== "GET") return new Response("GET only", { status: 405, headers: noStore });
      if (!local && !originAllowed(req, opts.allowedOrigins)) return new Response("cross-origin request refused", { status: 403, headers: noStore });
      if (!viewer) return Response.json({ error: "unauthenticated" }, { status: 401, headers: noStore });
      if (!allowed(viewer)) return new Response("owners only", { status: 403, headers: noStore });
      return Response.json({ ticket: relay.tickets.issue(viewer.id, viewer.role) }, { headers: noStore });
    }
    if (url.pathname === "/api/ws") {
      // Local mode checked the exact Origin for every request above.
      if (!local && !originAllowed(req, opts.allowedOrigins)) return new Response("cross-origin socket refused", { status: 403 });
      // Local mode: signed out (no key) is 401, so the page shows that rather than reconnecting.
      if (local && !viewer) return new Response("unauthenticated", { status: 401 });
      if (!allowed(viewer)) return new Response("owners only", { status: 403 });
      if (srv.upgrade(req, { data: { kind: "browser", viewer: viewer! } })) return;
      return new Response("expected a WebSocket", { status: 426 });
    }
    if (url.pathname === "/api/runner") {
      if (!isRunner(viewer)) return new Response("runner service token required", { status: 403 });
      if (srv.upgrade(req, { data: { kind: "runner", viewer: viewer! } })) return;
      return new Response("expected a WebSocket", { status: 426 });
    }
    if (local?.staticDir && !url.pathname.startsWith("/api/")) {
      const res = await serveStatic(local.staticDir, req);
      if (res) return res;
    }
    return new Response("not found", { status: 404 });
  };
  const server = Bun.serve<Conn>({
    port: opts.port,
    hostname: opts.hostname,
    idleTimeout: 120,
    async fetch(req, srv) {
      const res = await route(req, srv);
      // Local mode: the desktop window's content security policy on every answer (local.ts localCsp).
      if (res && local) res.headers.set("Content-Security-Policy", localCsp(srv.port!));
      return res;
    },
    websocket,
  });
  /**
   * Local mode's Unix socket (TETHER_LOCAL_SOCKET): SSH hosts' runners arrive here through
   * `ssh -R`. Runners only. No Host check: Bun's `ws+unix` dial sends `Host: localhost` with no port,
   * and nothing on a socket in a private folder is a browser page. Still a runner token.
   */
  let socketServer: Server<Conn> | undefined;
  if (local?.socket) {
    const path = local.socket;
    // A socket left by an earlier run (never another kind of file) is replaced.
    if (existsSync(path) && lstatSync(path).isSocket()) unlinkSync(path);
    socketServer = Bun.serve<Conn>({
      unix: path,
      async fetch(req, srv) {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname !== "/api/runner") return new Response("only runners connect here", { status: 404 });
        if (req.headers.get("origin") !== null) return new Response("cross-origin socket refused", { status: 403 });
        const viewer = await identify(req);
        if (!isRunner(viewer)) return new Response("runner service token required", { status: 403 });
        if (srv.upgrade(req, { data: { kind: "runner", viewer: viewer! } })) return;
        return new Response("expected a WebSocket", { status: 426 });
      },
      websocket,
    });
    chmodSync(path, 0o600);
  }
  // Local mode: a token removed from the file (or rotated) ends the sockets opened with it at once.
  const stopTokenWatch = local?.tokens?.watch(local.tokenCheckMs ?? 2_000, () => {
    for (const ws of [...tokenSockets]) {
      if (local.tokens!.tokenValid(ws.data.viewer.tokenKey!)) continue;
      tokenSockets.delete(ws);
      log(`closed a ${ws.data.kind === "runner" ? "runner" : "app client"} socket: its token was removed or changed`);
      ws.close(CLOSE_REAUTH, "token revoked");
    }
  });
  // Closes browser sockets whose sign-in ran out; unref'd so it never keeps the process alive.
  const sweep = setInterval(() => {
    try {
      relay.sweep();
    } catch {
      log("the sign-in sweep failed");
    }
  }, opts.sweepMs ?? 10_000);
  (sweep as { unref?: () => void }).unref?.();
  const stop = () => {
    clearInterval(sweep);
    stopTokenWatch?.();
    server.stop(true);
    if (socketServer) {
      socketServer.stop(true);
      try {
        unlinkSync(local!.socket!);
      } catch {}
    }
  };
  return { server, socketServer, relay, stop };
}
