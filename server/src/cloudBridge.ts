// The desktop app's cloud bridge (local mode only; docs/notes/foliation-signin.md §4.1 (i)): the Mac
// window shows the computers its person reaches through the web app on Foliation beside its own.
//
// It is on only while TETHER_LOCAL_CLOUD names a valid sign-in file, which the desktop app's main
// process writes and rewrites (an app user token lasts an hour at most):
//   {"url": "https://<web app>", "token": "fol_uat_…", "expiresAt": <ms or ISO date>, "macRunnerId"?: "runner-mac-…"}
// mode 600, read again whenever it changes; a file anyone else may read is refused, as the token file is.
//
// For each window socket (the cookie owner) and the app client's (the desktop app's main process: hosts
// reached through the web app, their notifications) the bridge opens one
// socket to the web app, `wss://<app>/api/ws?notices=1` with `Authorization: Bearer fol_uat_…`, and
// keeps it signed in through the web app's /api/ws-ticket with the same token (as app-client.cjs does).
// It is a client of the web app, never a verifier: who may use this server is still local.ts's alone,
// and the web app's relay does all access control for what goes through.
//
// Window → server: an rpc or presence for a runner only the web app has goes to the web app; everything
// else (and renew, ping) to the local relay. Browser rpc ids are unique per socket and each rpc goes to
// exactly one side, so nothing is renumbered; attach ids are the web app's own UUIDs.
// Server → window: the local relay's `runners` frames are merged with the web app's last list (each
// entry marked `via: "cloud"`); a runner on both shows once, from here (SSH first). The web app's
// results, events, summaries, terminal output and notifications pass through (a runner on both sides is
// marked `alsoVia: "cloud"`); its hello is checked
// (another protocol version: its runners are hidden and the window says why) and never forwarded.
// A runner that changes sides is listed offline in one frame and online in the next, so the window
// subscribes again; terminals on the old side end.

import { statSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { CLOSE_TOKEN_REVOKED, CLOSE_TOO_SLOW, PROTOCOL_VERSION, type BrowserToServer, type CloudLinkState, type RunnerInfo, type ServerToBrowser } from "../../shared/protocol";
import { MAC_RUNNER_ID } from "../../shared/peerLink";
import { parseCloudRunners } from "../../shared/wire";
import type { Socket } from "./relay";

/** The sign-in file, checked. `url` is the web app's origin. */
export interface CloudFile {
  url: string;
  host: string;
  token: string;
  /** ms since the epoch */
  expiresAt: number;
  /** This Mac's own id on the web app (its runner's cloud upstream): never listed twice */
  macRunnerId?: string;
}

/** An app user token (Foliation contracts/app-user-tokens.md): never a login or service token. */
const USER_TOKEN = /^fol_uat_[A-Za-z0-9_-]{16,256}$/;
/** The Mac's id on the web app (plan §3: `runner-mac-<slug>`; any runner-* id is accepted). */
const CLOUD_RUNNER_ID = /^runner-[a-z0-9-]{1,40}$/;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The sign-in file's contents, or why they can't be used (never quoting the token). */
export function parseCloudFile(text: string): CloudFile | { error: string } {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { error: "isn't valid JSON" };
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { error: "isn't a JSON object" };
  const o = v as Record<string, unknown>;
  let url: URL;
  try {
    url = new URL(String(o.url ?? ""));
  } catch {
    return { error: "has no valid url" };
  }
  // https only; plain http only to this computer (a fake Foliation in tests and checks).
  if (!(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)))) return { error: "has a url that isn't https" };
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) return { error: "has a url that isn't just the web app's address" };
  if (typeof o.token !== "string" || !USER_TOKEN.test(o.token)) return { error: "has no app user token (fol_uat_…)" };
  const expiresAt = typeof o.expiresAt === "number" ? o.expiresAt : typeof o.expiresAt === "string" ? Date.parse(o.expiresAt) : NaN;
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return { error: "has no valid expiresAt" };
  if (o.macRunnerId !== undefined && (typeof o.macRunnerId !== "string" || !CLOUD_RUNNER_ID.test(o.macRunnerId))) return { error: "has an invalid macRunnerId" };
  return { url: url.origin, host: url.host, token: o.token, expiresAt, ...(o.macRunnerId ? { macRunnerId: o.macRunnerId as string } : {}) };
}

export interface CloudBridgeOptions {
  /** the sign-in file (TETHER_LOCAL_CLOUD) */
  file: string;
  log?: (line: string) => void;
  /** how often the file is looked at (2 s) */
  checkMs?: number;
  /** how often each web app socket fetches a fresh ticket (2 min; the web app closes it after 5 without) */
  renewMs?: number;
  /** reconnect backoff after a network failure: from this (1 s), doubling, up to retryMaxMs (60 s) */
  retryMinMs?: number;
  retryMaxMs?: number;
  /** after Foliation refused the token (401/403): try the same token again after this (5 min) */
  authRetryMs?: number;
  /** after a protocol mismatch: look again after this (10 min), or when the file changes */
  mismatchRetryMs?: number;
  /** a dial that hasn't opened by then is given up (15 s) */
  dialMs?: number;
  /** failed tries in a row before the state says `unreachable` (3) */
  unreachableAfter?: number;
  /** the protocol the web app must speak (this build's) */
  protocol?: number;
  now?: () => number;
  fetch?: typeof fetch;
}

type Side = "local" | "cloud";
/** A link up this long counts as working: its next drop retries from the shortest wait. */
const STABLE_MS = 60_000;
type Blocked = { token: string; state: "revoked" | "signedOut" | "forbidden"; until: number };

const tokenId = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 32);
const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const key = (runnerId: string, sessionId: string) => `${runnerId}\u0000${sessionId}`;
/** Bun's client WebSocket, which takes request headers (the DOM type doesn't say so). */
const BunWebSocket = WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => WebSocket;

export class CloudBridge {
  private cfg: CloudFile | null = null;
  private stamp = "";
  private complained = "";
  private readonly pairs = new Set<CloudPairing>();
  /** other token sockets: they hear the link's state, nothing else (the app client is paired, app.ts) */
  private readonly watchers = new Map<Socket, { last?: string }>();
  private blocked?: Blocked;
  /** the protocol the web app said it speaks, when that isn't ours */
  private mismatch?: number;
  private lastState = "";
  private readonly timer: ReturnType<typeof setInterval>;
  readonly protocol: number;
  readonly log: (line: string) => void;
  readonly now: () => number;
  readonly fetch: typeof fetch;

  constructor(readonly o: CloudBridgeOptions) {
    this.protocol = o.protocol ?? PROTOCOL_VERSION;
    this.log = o.log ?? (() => {});
    this.now = o.now ?? Date.now;
    this.fetch = o.fetch ?? globalThis.fetch;
    this.read();
    this.timer = setInterval(() => this.check(), o.checkMs ?? 2_000);
    (this.timer as { unref?: () => void }).unref?.();
  }

  get renewMs() {
    return this.o.renewMs ?? 120_000;
  }
  get retryMinMs() {
    return this.o.retryMinMs ?? 1_000;
  }
  get retryMaxMs() {
    return this.o.retryMaxMs ?? 60_000;
  }
  get authRetryMs() {
    return this.o.authRetryMs ?? 300_000;
  }
  get mismatchRetryMs() {
    return this.o.mismatchRetryMs ?? 600_000;
  }
  get dialMs() {
    return this.o.dialMs ?? 15_000;
  }

  /** The sign-in file as it is now, when it's valid. */
  config(): CloudFile | null {
    return this.cfg;
  }

  /** The sign-in to connect with now: none without a file, with an expired token, or one Foliation refused. */
  usable(): CloudFile | null {
    const c = this.cfg;
    if (!c || c.expiresAt <= this.now() || this.blockedNow()) return null;
    return c;
  }

  /** Ids never shown from the web app: This Mac (here it is runner-local) under either of its names. */
  hidden(id: string): boolean {
    return id === MAC_RUNNER_ID || id === this.cfg?.macRunnerId;
  }

  /** Pairs a window socket with a web app socket. `signedIn`: the local relay still counts it signed in. */
  attach(window: Socket, signedIn: (relaySock: Socket) => boolean): CloudPairing {
    const p = new CloudPairing(this, window, signedIn);
    this.pairs.add(p);
    void p.connect();
    // After the relay's hello (app.ts adds the socket to the relay next): a new socket starts with no notice.
    queueMicrotask(() => this.publish());
    return p;
  }

  /** A token socket that isn't paired: it is told the link's state. Returns the stop. */
  watch(sock: Socket): () => void {
    this.watchers.set(sock, {});
    queueMicrotask(() => this.publish());
    return () => this.watchers.delete(sock);
  }

  /** @internal a pairing whose window closed */
  forget(p: CloudPairing) {
    this.pairs.delete(p);
    this.publish();
  }

  stop() {
    clearInterval(this.timer);
    for (const p of [...this.pairs]) p.close();
  }

  /** A fresh ticket from the web app: proof the token still works, and what keeps a socket signed in. */
  async ticket(c: CloudFile): Promise<{ status: number; ticket?: string }> {
    try {
      const res = await this.fetch(`${c.url}/api/ws-ticket`, { headers: { Authorization: `Bearer ${c.token}` }, redirect: "error", signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return { status: res.status };
      const body = (await res.json()) as { ticket?: unknown };
      const t = body?.ticket;
      return typeof t === "string" && t.length > 0 && t.length <= 1000 ? { status: res.status, ticket: t } : { status: 0 };
    } catch {
      return { status: 0 };
    }
  }

  /** Foliation refused this token: no socket uses it again (revoked: until the file has another one). */
  refused(token: string, state: Blocked["state"]) {
    this.blocked = { token: tokenId(token), state, until: state === "revoked" ? Infinity : this.now() + this.authRetryMs };
    // Every socket with that token goes now (Foliation would close the rest within a minute, the web
    // app within its ticket's 5 minutes): nothing more is routed with a token Foliation refused.
    const why = state === "revoked" ? "Your Foliation sign-in was revoked." : "Foliation no longer accepts this Mac's sign-in.";
    for (const p of this.pairs) if (p.usesToken(token)) p.reset(why);
    this.publish();
  }

  sawProtocol(protocol: number) {
    const was = this.mismatch;
    this.mismatch = protocol === this.protocol ? undefined : protocol;
    if (was !== this.mismatch) this.publish();
  }

  /** How long until a lapsing refusal of the current token ends (never for a revoked one). */
  unblockIn(): number | undefined {
    if (!this.blockedNow() || this.blocked!.until === Infinity) return undefined;
    return Math.max(0, this.blocked!.until - this.now()) + 10;
  }

  private blockedNow(): Blocked["state"] | undefined {
    const b = this.blocked;
    if (!b || !this.cfg || b.token !== tokenId(this.cfg.token) || this.now() >= b.until) return undefined;
    return b.state;
  }

  /** Reads the file when it changed (inode, size, mtime, mode). */
  private read() {
    let st;
    try {
      st = statSync(this.o.file);
    } catch {
      this.stamp = "";
      return this.fail("missing", null);
    }
    const stamp = `${st.ino}:${st.size}:${st.mtimeMs}:${st.mode}`;
    if (stamp === this.stamp) return;
    this.stamp = stamp;
    if (!st.isFile()) return this.fail("kind", `the Foliation sign-in file ${this.o.file} isn't a file: the web app's computers stay hidden`);
    if (process.platform !== "win32" && st.mode & 0o077) return this.fail("mode", `the Foliation sign-in file ${this.o.file} may be read by other users (mode ${(st.mode & 0o777).toString(8)}): ignoring it until it is mode 600`);
    let text: string;
    try {
      text = readFileSync(this.o.file, "utf8");
    } catch {
      return this.fail("read", `the Foliation sign-in file ${this.o.file} can't be read: the web app's computers stay hidden`);
    }
    const c = parseCloudFile(text);
    if ("error" in c) return this.fail(`bad:${c.error}`, `the Foliation sign-in file ${this.o.file} ${c.error}: ignoring it`);
    this.cfg = c;
    this.complained = "";
  }

  private fail(why: string, line: string | null) {
    this.cfg = null;
    if (this.complained === why) return;
    this.complained = why;
    if (line) this.log(line);
  }

  /** Every checkMs: the file changed? Connect, reconnect or disconnect. Also notices an expiry. */
  private check() {
    const before = this.cfg;
    this.read();
    const after = this.cfg;
    if (before?.url !== after?.url) {
      // Signed in, signed out, or another web app: start over.
      this.blocked = undefined;
      this.mismatch = undefined;
      for (const p of this.pairs) p.reset(after ? "Tether on this Mac switched to another web app." : "Tether on this Mac signed out of the web app.");
    } else if (after && before && after.token !== before.token) {
      // A fresh token (the app re-mints before expiry, and after a 4401): sockets down try again now.
      for (const p of this.pairs) p.wake();
    } else if (after?.macRunnerId !== before?.macRunnerId) {
      for (const p of this.pairs) p.emit();
    }
    // The token ran out and the app wrote no fresh one: nothing goes on with it (Foliation would let an
    // open socket be, but the file is what says this Mac is signed in).
    if (after && after.expiresAt <= this.now()) for (const p of this.pairs) if (p.usesToken(after.token)) p.reset("This Mac's Foliation sign-in ran out.");
    this.publish();
  }

  state(): CloudLinkState {
    const c = this.cfg;
    if (!c) return "off";
    const b = this.blockedNow();
    if (b) return b;
    if (c.expiresAt <= this.now()) return "expired";
    if (this.mismatch !== undefined) return "mismatch";
    const pairs = [...this.pairs];
    if (pairs.some((p) => p.connected)) return "connected";
    if (!pairs.length) return "idle";
    if (pairs.some((p) => p.failures >= (this.o.unreachableAfter ?? 3))) return "unreachable";
    return "connecting";
  }

  /** What the window says about the link, when there is something to say. */
  private notice(state: CloudLinkState, host: string): string | undefined {
    const hidden = "so the computers you reach through it are hidden here.";
    switch (state) {
      case "mismatch": {
        const theirs = this.mismatch!;
        const fix = theirs > this.protocol ? "Update Tether on this Mac, or rebuild it from the latest main." : "The web app is older than this Mac's Tether: it catches up when it is next deployed.";
        return `The web app at ${host} runs a different version of Tether (protocol ${theirs}; this Mac speaks ${this.protocol}), ${hidden} ${fix}`;
      }
      case "revoked":
        return `Your Foliation sign-in for ${host} was revoked, ${hidden} Sign in again from Settings.`;
      case "signedOut":
        return `Foliation no longer accepts this Mac's sign-in for ${host}, ${hidden} Sign in again from Settings.`;
      case "forbidden":
        return `Your Foliation account can't open the web app at ${host}, ${hidden}`;
    }
    return undefined;
  }

  /** Tells every window and app client the link's state when it changed. Nothing while there never was a file. */
  publish() {
    const state = this.state();
    const host = this.cfg?.host;
    const notice = host ? this.notice(state, host) : undefined;
    const frame = JSON.stringify({ t: "cloud", state, ...(host ? { host } : {}), ...(notice ? { notice } : {}) } satisfies ServerToBrowser);
    const line = `${state}${host ? ` ${host}` : ""}`;
    if (line !== this.lastState) {
      if (this.lastState || state !== "off") this.log(`cloud link: ${line}`);
      this.lastState = line;
    }
    const send = (sock: Socket, sent: { last?: string }) => {
      if (sent.last === frame || (sent.last === undefined && state === "off")) return;
      sent.last = frame;
      if (sock.send(frame) === 0) sock.close(CLOSE_TOO_SLOW, "too slow");
    };
    for (const p of this.pairs) send(p.window, p.status);
    for (const [s, sent] of this.watchers) send(s, sent);
  }
}

/** One window socket and its web app socket. */
export class CloudPairing {
  /** what the local relay sends to: the window, with `runners` frames merged */
  readonly relaySock: Socket;
  /** the last `cloud` frame the window got */
  readonly status: { last?: string } = {};
  failures = 0;
  private local: RunnerInfo[] | null = null;
  private cloud: RunnerInfo[] = [];
  /** which side each runner the window was last shown is on */
  private shown = new Map<string, Side>();
  private lastFrame = "";
  private ws?: WebSocket;
  private open = false;
  private helloOk = false;
  /** when the current socket's hello came: a link that drops soon after keeps backing off */
  private helloAt = 0;
  private mismatched = false;
  private connToken = "";
  private dialing = false;
  private gen = 0;
  private done = false;
  private backoff: number;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private renewTimer?: ReturnType<typeof setInterval>;
  private dialTimer?: ReturnType<typeof setTimeout>;
  private renewLogged = false;
  /** the window's subscriptions on the web app (runner\0session) */
  private cloudSubs = new Set<string>();
  /** the window's terminals on the web app: attach id → runner id */
  private cloudAttaches = new Map<string, string>();
  /** the window's rpcs waiting on the web app: rpc id → what for */
  private cloudPending = new Map<string, { runnerId: string; op: string }>();
  /** the bridge's own rpcs (unsubscribe, closeTerminal after a switch): their answers go nowhere */
  private own = new Set<string>();
  /** openTerminals the window gave up on in a switch (rpc id → runner): a terminal they open after all is closed */
  private abandoned = new Map<string, string>();
  private presence?: { deviceId: string; runnerId?: string; sessionId?: string };
  private cloudPresence?: string;

  constructor(
    private readonly bridge: CloudBridge,
    readonly window: Socket,
    private readonly signedIn: (relaySock: Socket) => boolean,
  ) {
    this.backoff = bridge.retryMinMs;
    this.relaySock = {
      send: (data: string) => this.fromRelay(data),
      close: (code?: number, reason?: string) => window.close(code, reason),
    };
  }

  /** Its web app socket (up or dialling) was opened with this token. */
  usesToken(token: string) {
    return !!this.ws && this.connToken === token;
  }

  /** Its web app socket is up and speaks our protocol. */
  get connected() {
    return this.helloOk;
  }

  private get live() {
    return this.open && this.helloOk && !!this.ws;
  }

  /** The window closed. */
  close() {
    if (this.done) return;
    this.done = true;
    this.hangUp();
    this.bridge.forget(this);
  }

  /** The file changed under it (signed out, another web app, a revoked token): drop the web app socket, then connect again if it may. */
  reset(reason: string) {
    if (this.done) return;
    this.hangUp(reason);
    this.failures = 0;
    this.backoff = this.bridge.retryMinMs;
    this.emit();
    void this.connect();
  }

  /** A fresh token: a socket that is down tries now. */
  wake() {
    if (this.done || this.ws || this.dialing) return;
    clearTimeout(this.retryTimer);
    this.backoff = this.bridge.retryMinMs;
    this.connect();
  }

  // ---------------- window → server ----------------

  /** A frame from the window: what the local relay should get, or null when it went to the web app only. */
  route(m: BrowserToServer): BrowserToServer | null {
    // Past its local sign-in nothing goes anywhere but the relay, which closes it.
    if (!this.signedIn(this.relaySock)) return m;
    if (m.t === "presence") {
      this.presence = { ...m };
      this.sendCloudPresence();
      // Looking at a session on the web app's runner is looking at nothing here.
      return m.runnerId !== undefined && this.shown.get(m.runnerId) === "cloud" ? { t: "presence", deviceId: m.deviceId } : m;
    }
    if (m.t !== "rpc" || this.shown.get(m.runnerId) !== "cloud") return m;
    if (!this.live) {
      this.toWindow(JSON.stringify({ t: "result", id: m.id, ok: false, error: "That runner is offline." } satisfies ServerToBrowser));
      return null;
    }
    const args = (m.args ?? {}) as Record<string, unknown>;
    if (m.op === "subscribe" && typeof args.sessionId === "string") this.cloudSubs.add(key(m.runnerId, args.sessionId));
    if (m.op === "unsubscribe" && typeof args.sessionId === "string") this.cloudSubs.delete(key(m.runnerId, args.sessionId));
    if (m.op === "closeTerminal" && typeof args.attachId === "string") this.cloudAttaches.delete(args.attachId);
    this.cloudPending.set(m.id, { runnerId: m.runnerId, op: m.op });
    this.toCloud(JSON.stringify(m));
    return null;
  }

  // ---------------- server → window ----------------

  /** A frame from the local relay: `runners` is merged with the web app's; the rest goes as it is. */
  private fromRelay(data: string): number | void {
    if (!data.startsWith('{"t":"runners"')) return this.window.send(data);
    let m: { runners?: unknown };
    try {
      m = JSON.parse(data);
    } catch {
      return this.window.send(data);
    }
    this.local = Array.isArray(m.runners) ? (m.runners as RunnerInfo[]) : [];
    return this.emit(data);
  }

  /**
   * Sends the window the merged list. `localRaw`: the local relay's own frame, sent unchanged when
   * nothing comes from the web app (no sign-in: no change at all). A runner that changed sides is
   * first listed offline, so the window subscribes again.
   */
  emit(localRaw?: string): number | void {
    if (!this.local) return;
    const localIds = new Set(this.local.map((r) => r.id));
    const cloudAll = this.helloOk ? this.cloud.filter((r) => !this.bridge.hidden(r.id)) : [];
    const cloud = cloudAll.filter((r) => !localIds.has(r.id));
    // A runner on both is shown from here, marked as reachable through the web app too: the desktop
    // app goes back from its SSH fallback once the web app has had it for a while (hosts.cjs).
    const both = new Set(cloudAll.filter((r) => localIds.has(r.id)).map((r) => r.id));
    const local = both.size ? this.local.map((r) => (both.has(r.id) ? { ...r, alsoVia: "cloud" as const } : r)) : this.local;
    const next = new Map<string, Side>([...this.local.map((r) => [r.id, "local"] as const), ...cloud.map((r) => [r.id, "cloud"] as const)]);
    for (const [id, side] of this.shown) if (side === "cloud" && next.get(id) !== "cloud") this.dropCloudRoutes(id);
    const flipped = new Set([...next].filter(([id, side]) => this.shown.has(id) && this.shown.get(id) !== side).map(([id]) => id));
    const merged = [...local, ...cloud];
    if (flipped.size) this.toWindow(JSON.stringify({ t: "runners", runners: merged.filter((r) => !flipped.has(r.id)) } satisfies ServerToBrowser));
    this.shown = next;
    // What the window looks at may be on the web app's side only now (its list just came, or a switch).
    this.sendCloudPresence();
    const frame = localRaw && !cloud.length && !both.size && !flipped.size ? localRaw : JSON.stringify({ t: "runners", runners: merged } satisfies ServerToBrowser);
    // The web app's lists repeat what the window has whenever its other runners change: only changes go.
    if (!localRaw && frame === this.lastFrame) return;
    this.lastFrame = frame;
    return localRaw ? this.window.send(frame) : this.toWindow(frame);
  }

  /** The window may no longer reach this runner through the web app: its subscriptions, terminals and presence there go. */
  private dropCloudRoutes(runnerId: string) {
    const live = this.live;
    // Its rpcs still waiting on the web app fail now, as the relay does for a runner that reconnected.
    for (const [id, p] of [...this.cloudPending]) {
      if (p.runnerId !== runnerId) continue;
      this.cloudPending.delete(id);
      if (p.op === "openTerminal") this.abandoned.set(id, runnerId);
      this.toWindow(JSON.stringify({ t: "result", id, ok: false, error: "This computer is now reached another way. Try again." } satisfies ServerToBrowser));
    }
    for (const k of [...this.cloudSubs]) {
      if (!k.startsWith(`${runnerId}\u0000`)) continue;
      this.cloudSubs.delete(k);
      if (live) this.ownRpc(runnerId, "unsubscribe", { sessionId: k.slice(runnerId.length + 1) });
    }
    for (const [a, r] of [...this.cloudAttaches]) {
      if (r !== runnerId) continue;
      this.cloudAttaches.delete(a);
      if (live) this.ownRpc(runnerId, "closeTerminal", { attachId: a });
      this.toWindow(JSON.stringify({ t: "termEnd", attachId: a, reason: "This computer is now reached another way." } satisfies ServerToBrowser));
    }
    if (this.presence?.runnerId === runnerId) {
      // shown changes right after; presence on the web app becomes "nothing" now.
      this.toCloudPresence({ t: "presence", deviceId: this.presence.deviceId });
    }
  }

  private ownRpc(runnerId: string, op: string, args: Record<string, unknown>) {
    const id = `cloudbridge:${crypto.randomUUID()}`;
    this.own.add(id);
    this.toCloud(JSON.stringify({ t: "rpc", id, runnerId, op, args }));
  }

  private sendCloudPresence() {
    const p = this.presence;
    if (!p || !this.live) return;
    const mine = p.runnerId !== undefined && this.shown.get(p.runnerId) === "cloud";
    this.toCloudPresence(mine ? { t: "presence", deviceId: p.deviceId, runnerId: p.runnerId, sessionId: p.sessionId } : { t: "presence", deviceId: p.deviceId });
  }

  private toCloudPresence(m: BrowserToServer) {
    const s = JSON.stringify(m);
    if (s === this.cloudPresence || !this.live) return;
    this.cloudPresence = s;
    this.toCloud(s);
  }

  /** The slow-socket rule (relay.ts raw): a window that can't keep up is closed, never fed partially. */
  private toWindow(data: string): number | void {
    const n = this.window.send(data);
    if (n === 0) this.window.close(CLOSE_TOO_SLOW, "too slow");
    return n;
  }

  private toCloud(data: string) {
    try {
      this.ws?.send(data);
    } catch {}
  }

  // ---------------- the web app socket ----------------

  /** Connects when there is a usable sign-in and no socket yet: a ticket first (it checks the token), then the socket. */
  async connect(): Promise<void> {
    if (this.done || this.ws || this.dialing) return;
    const c = this.bridge.usable();
    if (!c) {
      // A refusal that lapses (401/403): try then. Otherwise the file changing calls again.
      const wait = this.bridge.unblockIn();
      if (wait !== undefined) this.retry(wait);
      return;
    }
    clearTimeout(this.retryTimer);
    this.dialing = true;
    const gen = ++this.gen;
    const t = await this.bridge.ticket(c);
    this.dialing = false;
    if (this.done || gen !== this.gen) return;
    // The file changed while the ticket was on its way (another web app, a fresh token), or the token was
    // refused or ran out meanwhile: start over with what may be used now.
    const now = this.bridge.usable();
    if (now?.url !== c.url || now.token !== c.token) return this.connect();
    if (t.status === 401 || t.status === 403) {
      this.failures++;
      this.bridge.refused(c.token, t.status === 401 ? "signedOut" : "forbidden");
      return this.retry(this.bridge.authRetryMs);
    }
    if (!t.ticket) return this.failed();
    let ws: WebSocket;
    try {
      // Bun's WebSocket takes headers and sends no Origin: not a page, which the web app allows.
      ws = new BunWebSocket(`${c.url.replace(/^http/, "ws")}/api/ws?notices=1`, { headers: { Authorization: `Bearer ${c.token}` } });
    } catch {
      return this.failed();
    }
    this.ws = ws;
    this.connToken = c.token;
    this.mismatched = false;
    this.dialTimer = setTimeout(() => {
      if (this.ws === ws && !this.open) ws.close();
    }, this.bridge.dialMs);
    (this.dialTimer as { unref?: () => void }).unref?.();
    ws.onopen = () => {
      if (this.ws !== ws) return;
      clearTimeout(this.dialTimer);
      this.open = true;
      ws.send(JSON.stringify({ t: "renew", ticket: t.ticket! } satisfies BrowserToServer));
      this.renewTimer = setInterval(() => void this.renew(ws), this.bridge.renewMs);
      (this.renewTimer as { unref?: () => void }).unref?.();
    };
    ws.onmessage = (e) => {
      if (this.ws === ws) this.fromCloud(String(e.data));
    };
    ws.onerror = () => {};
    ws.onclose = (e) => {
      if (this.ws === ws) this.closedByCloud(e.code);
    };
  }

  private async renew(ws: WebSocket) {
    const c = this.bridge.config();
    if (this.ws !== ws || !this.open || !c || c.url !== this.bridge.config()?.url || c.expiresAt <= this.bridge.now()) return;
    const t = await this.bridge.ticket(c);
    if (this.ws !== ws || !this.open) return;
    if (t.ticket) {
      this.renewLogged = false;
      ws.send(JSON.stringify({ t: "renew", ticket: t.ticket } satisfies BrowserToServer));
    } else if (!this.renewLogged) {
      // The web app closes the socket when its last ticket runs out; the reconnect then says why.
      this.renewLogged = true;
      this.bridge.log(`cloud link: couldn't renew with ${c.host} (${t.status || "no answer"})`);
    }
  }

  private fromCloud(raw: string) {
    let m: unknown;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isObj(m)) return;
    if (m.t === "hello") {
      const protocol = typeof m.protocol === "number" && Number.isSafeInteger(m.protocol) ? m.protocol : 0;
      this.bridge.sawProtocol(protocol);
      if (protocol !== this.bridge.protocol) {
        this.mismatched = true;
        this.ws?.close(1000, "protocol mismatch");
        return;
      }
      this.helloOk = true;
      this.helloAt = this.bridge.now();
      this.failures = 0;
      this.sendCloudPresence();
      this.bridge.publish();
      return;
    }
    // Nothing counts before a hello in our protocol.
    if (!this.helloOk) return;
    switch (m.t) {
      case "runners":
        this.cloud = parseCloudRunners(m.runners);
        this.emit();
        return;
      case "result": {
        if (typeof m.id !== "string" || this.own.delete(m.id)) return;
        const gaveUp = this.abandoned.get(m.id);
        if (gaveUp !== undefined) {
          this.abandoned.delete(m.id);
          if (m.ok && isObj(m.data) && typeof m.data.attachId === "string") this.ownRpc(gaveUp, "closeTerminal", { attachId: m.data.attachId });
          return;
        }
        const p = this.cloudPending.get(m.id);
        if (!p) return;
        this.cloudPending.delete(m.id);
        const attachId = isObj(m.data) && typeof m.data.attachId === "string" ? m.data.attachId : undefined;
        if (p.op === "openTerminal" && m.ok && attachId) {
          // A terminal opened as its runner switched sides: closed at once, the window told.
          if (this.shown.get(p.runnerId) === "cloud") this.cloudAttaches.set(attachId, p.runnerId);
          else {
            this.ownRpc(p.runnerId, "closeTerminal", { attachId });
            this.toWindow(JSON.stringify({ t: "result", id: m.id, ok: false, error: "This computer is now reached another way. Open the terminal again." } satisfies ServerToBrowser));
            return;
          }
        }
        this.toWindow(raw);
        return;
      }
      case "event":
      case "summary":
      case "notify":
        // Only for runners the window has from the web app: a local one's come from here.
        if (typeof m.runnerId === "string" && this.shown.get(m.runnerId) === "cloud") this.toWindow(raw);
        return;
      case "term":
        if (typeof m.attachId === "string" && this.cloudAttaches.has(m.attachId)) this.toWindow(raw);
        return;
      case "termEnd":
        if (typeof m.attachId === "string" && this.cloudAttaches.delete(m.attachId)) this.toWindow(raw);
        return;
    }
  }

  private closedByCloud(code: number) {
    const token = this.connToken;
    const mismatched = this.mismatched;
    const hadHello = this.helloOk;
    this.hangUp("The connection to the web app dropped.");
    this.emit();
    if (this.done) return;
    if (code === CLOSE_TOKEN_REVOKED) {
      // Foliation revoked the app user token: wait for the app to write a fresh one.
      this.bridge.log("cloud link: the web app closed the link: the Foliation sign-in was revoked (4401)");
      this.bridge.refused(token, "revoked");
      return;
    }
    if (mismatched) {
      this.bridge.publish();
      return this.retry(this.bridge.mismatchRetryMs);
    }
    if (hadHello && this.bridge.now() - this.helloAt >= STABLE_MS) {
      // It was working for a while: try again soon (the web app redeployed, a network blip). One that
      // drops right after its hello, again and again, keeps backing off.
      this.failures = 0;
      this.backoff = this.bridge.retryMinMs;
    }
    this.failed();
  }

  private failed() {
    this.failures++;
    this.retry(this.backoff);
    this.backoff = Math.min(this.backoff * 2, this.bridge.retryMaxMs);
    this.bridge.publish();
  }

  private retry(ms: number) {
    if (this.done) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => void this.connect(), ms);
    (this.retryTimer as { unref?: () => void }).unref?.();
  }

  /** Drops the web app socket and everything the window had through it; with a reason, the window hears what ended. */
  private hangUp(reason?: string) {
    const ws = this.ws;
    this.ws = undefined;
    this.gen++;
    this.dialing = false;
    this.open = false;
    this.helloOk = false;
    this.cloud = [];
    clearTimeout(this.retryTimer);
    clearTimeout(this.dialTimer);
    clearInterval(this.renewTimer);
    try {
      ws?.close(1000);
    } catch {}
    if (reason) {
      for (const a of this.cloudAttaches.keys()) this.toWindow(JSON.stringify({ t: "termEnd", attachId: a, reason } satisfies ServerToBrowser));
      for (const id of this.cloudPending.keys()) this.toWindow(JSON.stringify({ t: "result", id, ok: false, error: reason } satisfies ServerToBrowser));
    }
    this.cloudAttaches.clear();
    this.cloudPending.clear();
    this.cloudSubs.clear();
    this.own.clear();
    this.abandoned.clear();
    this.cloudPresence = undefined;
  }
}
