import { HARNESS_LOGIN_OPS } from "../../shared/harnessLogin";
// The relay between browsers and runners. It holds no session state: runners own sessions, so
// restarting or redeploying the server never interrupts an agent. What it does keep is routing:
// which runners are connected, which browser subscribed to which session, which browser owns
// which terminal attach, and which rpc is waiting for which answer. All of it is rebuilt by
// reconnecting clients.
//
// Sockets are abstract (send/close) so the routing is tested without a network.

import { CLOSE_PROTOCOL, CLOSE_REAUTH, CLOSE_REPLACED, CLOSE_RUNNER_ID, CLOSE_TOO_SLOW, PROTOCOL_VERSION, TERMINAL_OPS, type AzureCopyAction, type BrowserToServer, type PushKeys, type OpName, type ResultMsg, type RunnerBuild, type RunnerInfo, type RunnerToServer, type ServerToBrowser, type ServerToRunner, type User } from "../../shared/protocol";
import { LONG_OPS } from "../../shared/gitActions";
import { fitCloseReason, runnerIdAllowed, runnerIdRefusal } from "./runnerIds";
import { accessAllows, grantedAccess, type RunnerAccess } from "../../shared/access";
import { mayUseRunner, type RunnerOwners } from "./tenancy";
import { Tickets } from "./tickets";

export interface Socket {
  /** Bun's convention: bytes sent, -1 queued under backpressure, 0 dropped */
  send(data: string): number | void;
  close(code?: number, reason?: string): void;
}

export interface RelayOptions {
  rpcTimeoutMs?: number;
  /** ops that may take longer than rpcTimeoutMs (git actions), and how long */
  longOps?: Readonly<Record<string, number>>;
  /** the protocol version runners must speak */
  protocol?: number;
  log?: (line: string) => void;
  now?: () => number;
  /** the app's VAPID keys (push.ts): the public one to browsers, the pair to runners */
  push?: PushKeys;
  /** the server's own build stamp, sent in hello to browsers */
  build?: RunnerBuild;
  /** how long a browser socket stays signed in without a renew ticket (tickets.ts) */
  reauthMs?: number;
  /** issues and checks renew tickets; by default its own, on this relay's clock */
  tickets?: Tickets;
  /** several tenants on one app (tenancy.ts): who may use which runner token's runners; absent: everyone */
  owners?: RunnerOwners | null;
  /**
   * Sessions on one runner may reach sessions on the person's other runners (shared/peerLink.ts):
   * peer frames are forwarded between runners of one person. On in the desktop app's local mode.
   */
  peerLinks?: boolean;
  /** runners' notifications go to the browsers that see them (the desktop app shows them). On in local mode. */
  appNotices?: boolean;
  /**
   * Runner ids never linked as peers: neither listed to others nor able to send or receive peer
   * frames. The web app passes MAC_RUNNER_ID: only the Mac's own server guarantees which token holds
   * that id, and runners trust it to start sessions without asking (shared/peerLink.ts).
   */
  unlinkedPeerIds?: readonly string[];
  /**
   * A cloud app's server, not the desktop app's local one: said in `welcome`, so a runner knows its
   * runners' ids are owner-minted service token names (shared/peerLink.ts isMacPeer). Off in local
   * and dev mode.
   */
  cloud?: boolean;
}

/** A browser socket's sign-in lasts this long from connecting, then as long as its latest ticket. */
export const REAUTH_MS = 5 * 60_000;

interface RunnerConn {
  sock: Socket;
  info: RunnerInfo;
  /** the service token it connected with: with an owner map, it says whose runner this is */
  token: string;
}

/**
 * One browser's subscription to one session. A new object each time the route is made, so an
 * answer can tell whether the route it was sent for still exists.
 */
interface Route {
  /** a subscribe for it has succeeded: failures from then on (a refresh) never remove it */
  confirmed: boolean;
  /** subscribes for it still waiting for the runner */
  inFlight: number;
}

interface BrowserConn {
  /** who signed in on this socket: a renew ticket must be for them */
  viewerId: string;
  /** their email, for the owner map (tenancy.ts) and runners' share lists (shared/access.ts) */
  email: string;
  /** their Foliation role on the app (owner, editor, viewer); renew tickets keep it current */
  role: string;
  /** past this (the relay's clock), the socket is closed with CLOSE_REAUTH */
  deadline: number;
  /** a bad renew was already logged for this socket */
  badRenewLogged?: boolean;
  /** session key -> its route (see Route) */
  subs: Map<string, Route>;
  attaches: Set<string>;
  /** what this device looks at (presence) */
  presence?: { deviceId: string; runnerId?: string; sessionId?: string };
  /** it asked for runners' notifications (`/api/ws?notices=1`: the desktop app's cloud bridge) */
  notices?: boolean;
}

interface Pending {
  browser: Socket;
  browserRpcId: string;
  runnerId: string;
  op: OpName;
  /** the session a subscribe is for, or the attach an openTerminal opens */
  key?: string;
  /** a subscribe: the route it was sent for */
  route?: Route;
  /** A credential transfer also ends if its destination disconnects before export finishes. */
  destinationId?: string;
  /** Internal stage of an operation. Its answer must not go directly to the browser. */
  onResult?: (r: RpcResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

type RpcResult = Pick<ResultMsg, "ok" | "data" | "error">;

/**
 * A runner-supplied value (id, name, hostname, version) made safe for a log line: quoted, capped,
 * and with control characters escaped, so a runner can't forge or garble log lines.
 */
export const logValue = (v: string, max = 80) =>
  JSON.stringify(v.length > max ? `${v.slice(0, max)}…` : v).replace(/[\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

const subKey = (runnerId: string, sessionId: string) => `${runnerId}\u0000${sessionId}`;
const isTerminalOp = (op: string): op is (typeof TERMINAL_OPS)[number] => (TERMINAL_OPS as readonly string[]).includes(op);

/**
 * The web app's TETHER_PEER_LINKS: sessions on one person's runners reach each other through the web
 * app only when it is "1" (opt in; unset or "0": off). Anything else throws (the server refuses to start).
 */
export function peerLinksFrom(env: Record<string, string | undefined>): boolean {
  const v = env.TETHER_PEER_LINKS;
  if (v === undefined || v === "" || v === "0") return false;
  if (v === "1") return true;
  throw new Error(`TETHER_PEER_LINKS must be "1" (on) or "0" (off; unset is off). Refusing to start.`);
}

export class Relay {
  private runners = new Map<string, RunnerConn>();
  private runnerOf = new Map<Socket, string>();
  /** each runner connection's service token name, which limits the ids it may claim (runnerIds.ts) */
  private runnerToken = new WeakMap<Socket, string>();
  private browsers = new Map<Socket, BrowserConn>();
  private subscribers = new Map<string, Set<Socket>>();
  private attaches = new Map<string, { browser: Socket; runnerId: string }>();
  private pending = new Map<string, Pending>();
  private seq = 0;
  private readonly rpcTimeoutMs: number;
  private readonly longOps: Readonly<Record<string, number>>;
  private readonly protocol: number;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly push?: PushKeys;
  private readonly build?: RunnerBuild;
  private readonly reauthMs: number;
  readonly tickets: Tickets;
  /** the viewers frame last sent to each runner, so only changes go out */
  private viewersSent = new Map<string, string>();
  private readonly owners: RunnerOwners | null;

  constructor(opts: RelayOptions = {}) {
    this.push = opts.push;
    this.build = opts.build;
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? 120_000;
    this.longOps = opts.longOps ?? LONG_OPS;
    this.protocol = opts.protocol ?? PROTOCOL_VERSION;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.reauthMs = opts.reauthMs ?? REAUTH_MS;
    this.tickets = opts.tickets ?? new Tickets({ now: this.now });
    this.owners = opts.owners ?? null;
    this.peerLinks = !!opts.peerLinks;
    this.appNotices = !!opts.appNotices;
    this.unlinked = new Set(opts.unlinkedPeerIds ?? []);
    this.cloud = !!opts.cloud;
  }

  private readonly unlinked: ReadonlySet<string>;

  private readonly peerLinks: boolean;
  private readonly appNotices: boolean;
  private readonly cloud: boolean;
  /** the peerRunners frame last sent to each runner, so only changes go out */
  private peersSent = new Map<string, string>();

  /** Tells each runner which of the person's other runners it can reach sessions on, when that changed. */
  private sendPeerRunners() {
    if (!this.peerLinks) return;
    for (const [id, r] of this.runners) {
      if (this.unlinked.has(id)) continue;
      const others = [...this.runners.values()].filter((o) => o.info.id !== id && !this.unlinked.has(o.info.id) && this.sameTenant(r, o)).map((o) => ({ id: o.info.id, name: o.info.name }));
      const frame = JSON.stringify({ t: "peerRunners", runners: others } satisfies ServerToRunner);
      if (this.peersSent.get(id) === frame) continue;
      this.peersSent.set(id, frame);
      this.raw(r.sock, frame);
    }
  }

  /** Every runner, or with a browser, the ones it may see, as that person sees them. */
  runnerList(b?: BrowserConn): RunnerInfo[] {
    if (!b) return [...this.runners.values()].map((r) => r.info);
    const out: RunnerInfo[] = [];
    for (const r of this.runners.values()) {
      const a = this.access(b, r);
      if (!a) continue;
      // Only its owners learn who else it's shared with, which other servers it serves, and the
      // starts agents on other computers asked for (only they may answer those: answerPeerStart).
      const { shared: _, upstreams: __, peerStarts: ___, ...info } = r.info;
      out.push(a === "manage" ? r.info : { ...info, access: a });
    }
    return out;
  }

  /**
   * What this browser's person may do on this runner (shared/access.ts). Its owners manage it: with
   * an owner map, the people listed for its token (tenancy.ts); without one, the app's owners.
   * Anyone else gets what the runner's share list grants them, or nothing.
   */
  private access(b: BrowserConn, r: RunnerConn): RunnerAccess | null {
    const who = { id: b.viewerId, email: b.email };
    if (this.owners ? mayUseRunner(this.owners, r.token, who) : b.role === "owner") return "manage";
    return grantedAccess(r.info.shared, b.email, b.role);
  }

  /** Whether this browser's person may see this runner at all. */
  private mayUse(b: BrowserConn, r: RunnerConn): boolean {
    return this.access(b, r) !== null;
  }

  /** The runner with this id, if this browser may use it; otherwise it is as good as offline. */
  private runnerFor(b: BrowserConn, runnerId: string | undefined): RunnerConn | undefined {
    const r = runnerId === undefined ? undefined : this.runners.get(runnerId);
    return r && this.mayUse(b, r) ? r : undefined;
  }

  /**
   * After a runner's share list or a person's role changed: drops what this browser may no longer
   * have on it. No access: its subscriptions and terminals. View only: its terminals and presence.
   */
  private reconcile(sock: Socket, b: BrowserConn, r: RunnerConn) {
    const a = this.access(b, r);
    const id = r.info.id;
    if (!a) {
      const gone = [...b.subs.keys()].filter((k) => k.startsWith(`${id}\u0000`) && this.unsubscribe(sock, b, k));
      this.tellUnwatched(gone);
    }
    if (a === "drive" || a === "manage") return;
    const detach: string[] = [];
    for (const at of [...b.attaches]) {
      if (this.attaches.get(at)?.runnerId !== id) continue;
      this.dropAttach(at);
      detach.push(at);
      this.out(sock, { t: "termEnd", attachId: at, reason: "You no longer have access to drive this computer." });
    }
    if (detach.length) this.out(r.sock, { t: "detach", attachIds: detach });
    // Requests it may no longer make fail now, so no answer (a subscribe's snapshot included) reaches
    // someone who lost the runner; ones it still may (a viewer's reads) carry on. A failed subscribe
    // whose route is gone tells the runner `unwatched` (settleSubscribe).
    for (const [pid, p] of this.pending)
      if (p.browser === sock && p.runnerId === id && (!a || (p.op !== "subscribe" && !accessAllows(a, p.op)))) this.settle(pid, { ok: false, error: "Your access to this computer changed." });
    if (b.presence?.runnerId === id) {
      b.presence = { deviceId: b.presence.deviceId };
      this.sendViewers(id);
    }
  }

  // ---------------- browsers ----------------

  /**
   * `viewerId`: the signed-in person's id (the identity token's sub), which renew tickets must match.
   * `role`: their Foliation role on the app; app owners manage every runner (without an owner map).
   * `notices`: runners' notifications go to this socket even where appNotices is off (app.ts decides who may ask).
   */
  addBrowser(sock: Socket, user: User, protocol: number, viewerId = "", role = "owner", opts: { notices?: boolean } = {}) {
    const b: BrowserConn = { viewerId, email: user.email, role, deadline: this.now() + this.reauthMs, subs: new Map(), attaches: new Set(), ...(opts.notices ? { notices: true } : {}) };
    this.browsers.set(sock, b);
    this.out(sock, { t: "hello", user, protocol, ...(this.push ? { push: { publicKey: this.push.publicKey } } : {}), ...(this.build ? { build: this.build } : {}) });
    this.out(sock, { t: "runners", runners: this.runnerList(b) });
  }

  removeBrowser(sock: Socket) {
    const b = this.browsers.get(sock);
    if (!b) return;
    this.browsers.delete(sock);
    if (b.presence?.runnerId) this.sendViewers(b.presence.runnerId);
    this.tellUnwatched([...b.subs.keys()].filter((k) => this.unsubscribe(sock, b, k)));
    // Its PTYs have no one to draw for: the runners close them.
    const byRunner = new Map<string, string[]>();
    for (const a of b.attaches) {
      const at = this.attaches.get(a);
      this.attaches.delete(a);
      if (at) byRunner.set(at.runnerId, [...(byRunner.get(at.runnerId) ?? []), a]);
    }
    for (const [runnerId, attachIds] of byRunner) {
      const r = this.runners.get(runnerId);
      if (r) this.out(r.sock, { t: "detach", attachIds });
    }
    // Its rpcs are answered to nobody, except subscribes: their answer still has to reach
    // settleSubscribe, which tells the runner `unwatched` if it started watching for nobody.
    for (const [id, p] of this.pending) if (p.browser === sock && p.op !== "subscribe") (clearTimeout(p.timer), this.pending.delete(id));
  }

  onBrowserMessage(sock: Socket, msg: BrowserToServer) {
    const b = this.browsers.get(sock);
    if (!b) return;
    // A valid ticket is fresh proof of sign-in, so it counts even just past the deadline (before
    // the sweep got there). Anything else past the deadline closes the socket.
    if (msg.t === "renew") {
      if (!this.renew(sock, b, msg.ticket) && this.now() >= b.deadline) this.expire(sock);
      return;
    }
    if (this.now() >= b.deadline) return this.expire(sock);
    if (msg.t === "ping") return this.out(sock, { t: "pong" });
    if (msg.t === "presence") {
      const was = b.presence?.runnerId;
      // Presence on someone else's runner counts as looking at nothing, and so does a viewer's:
      // looking on must not hold back the owner's notifications.
      const r = msg.runnerId ? this.runnerFor(b, msg.runnerId) : undefined;
      const mine = !!r && this.access(b, r) !== "view";
      b.presence = { deviceId: msg.deviceId, ...(mine && msg.sessionId ? { runnerId: msg.runnerId, sessionId: msg.sessionId } : {}) };
      if (was && was !== msg.runnerId) this.sendViewers(was);
      if (mine) this.sendViewers(msg.runnerId!);
      return;
    }
    const m = msg;

    const reply = (r: Omit<ResultMsg, "t" | "id">) => this.out(sock, { t: "result", id: m.id, ...r });
    // Someone else's runner answers exactly like an offline one, so its id can't be probed.
    const runner = this.runnerFor(b, m.runnerId);
    if (!runner) return reply({ ok: false, error: "That runner is offline." });
    const level = this.access(b, runner)!;
    if (!accessAllows(level, m.op))
      return reply({ ok: false, error: level === "view" ? "You can view this computer's sessions, not change them." : "Only this computer's owner can do that." });
    const args = { ...(m.args as Record<string, unknown>) };
    let key: string | undefined;
    let route: Route | undefined;

    if ((m.op === "subscribe" || m.op === "unsubscribe") && (typeof args.sessionId !== "string" || !args.sessionId))
      return reply({ ok: false, error: "sessionId is required." });

    switch (m.op) {
      case "copyAzure":
        return this.copyAzure(sock, b, m.id, runner, args);
      case "unsubscribe": {
        const k = subKey(m.runnerId, args.sessionId as string);
        if (this.unsubscribe(sock, b, k)) this.tellUnwatched([k]);
        return reply({ ok: true, data: null });
      }
      case "subscribe": {
        // Registered before the runner answers, so no event between its snapshot and the answer is lost.
        const k = subKey(m.runnerId, args.sessionId as string);
        // Subscribing again (a fresh snapshot) reuses the route (see settle for when it goes).
        key = k;
        route = b.subs.get(k);
        if (!route) b.subs.set(k, (route = { confirmed: false, inFlight: 0 }));
        route.inFlight++;
        let set = this.subscribers.get(k);
        if (!set) this.subscribers.set(k, (set = new Set()));
        set.add(sock);
        break;
      }
      case "openTerminal": {
        // The server names the attach, so output can be routed before the runner even answers.
        key = `a${crypto.randomUUID()}`;
        this.attaches.set(key, { browser: sock, runnerId: m.runnerId });
        b.attaches.add(key);
        args.attachId = key;
        break;
      }
      default:
        if (isTerminalOp(m.op)) {
          const at = this.attaches.get(String(args.attachId));
          if (!at || at.browser !== sock || at.runnerId !== m.runnerId) return reply({ ok: false, error: "That terminal isn't attached here." });
          if (m.op === "closeTerminal") this.dropAttach(String(args.attachId));
        }
    }

    const id = `s${++this.seq}`;
    const timer = setTimeout(() => this.settle(id, { ok: false, error: "The runner didn't answer in time." }), Object.hasOwn(this.longOps, m.op) ? Math.max(this.rpcTimeoutMs, this.longOps[m.op]!) : this.rpcTimeoutMs);
    this.pending.set(id, { browser: sock, browserRpcId: m.id, runnerId: m.runnerId, op: m.op, key, route, timer });
    // This field is set only on an authorized flow RPC. Older relays omit it.
    const loginOwner = level === "manage" && HARNESS_LOGIN_OPS.has(m.op) ? b.viewerId || b.email : undefined;
    this.out(runner.sock, { t: "rpc", id, op: m.op, args, ...(loginOwner ? { loginOwner } : {}) });
  }

  private copyAzure(sock: Socket, b: BrowserConn, browserRpcId: string, source: RunnerConn, args: Record<string, unknown>) {
    const reply = (r: RpcResult) => this.out(sock, { t: "result", id: browserRpcId, ...r });
    const targetId = args.targetRunnerId;
    if (typeof targetId !== "string" || !targetId || targetId === source.info.id)
      return reply({ ok: false, error: "Choose another runner." });
    const target = this.runnerFor(b, targetId);
    if (!target) return reply({ ok: false, error: "The destination runner is offline." });
    if (this.access(b, target) !== "manage")
      return reply({ ok: false, error: "You need manage access to the destination runner." });
    const targetKey = target.info.azureCopyKey;
    if (!source.info.azureCopyKey || !targetKey)
      return reply({ ok: false, error: "Update and restart both runners to copy Azure credentials." });
    const replace = args.replace === true;
    this.azureCopyStage(sock, browserRpcId, source, { action: "export", targetKey }, (r) => {
      if (this.now() >= b.deadline) return this.expire(sock);
      if (!r.ok) return reply({ ok: false, error: r.error ?? "Couldn't read Azure credentials on the source runner." });
      const currentTarget = this.runnerFor(b, targetId);
      const currentSource = this.runnerFor(b, source.info.id);
      if (currentTarget?.sock !== target.sock || currentTarget.info.azureCopyKey !== targetKey || currentSource?.sock !== source.sock)
        return reply({ ok: false, error: "A runner disconnected or changed during the copy. Try again." });
      if (this.access(b, currentSource) !== "manage" || this.access(b, currentTarget) !== "manage")
        return reply({ ok: false, error: "You need manage access to both runners." });
      if (typeof r.data !== "string" || r.data.length > 128_000 || !/^[A-Za-z0-9_-]{59}\.[A-Za-z0-9_-]+$/.test(r.data))
        return reply({ ok: false, error: "The source runner sent an invalid Azure transfer." });
      this.azureCopyStage(sock, browserRpcId, currentTarget, { action: "import", sealed: r.data, replace }, (result) => {
        if (this.now() >= b.deadline) return this.expire(sock);
        if (result.ok) reply({ ok: true, data: null });
        else reply({ ok: false, error: result.error ?? "Couldn't save Azure credentials on the destination runner." });
      });
    }, targetId);
  }

  private azureCopyStage(
    browser: Socket, browserRpcId: string, runner: RunnerConn, action: AzureCopyAction,
    onResult: (r: RpcResult) => void, destinationId?: string,
  ) {
    const id = `s${++this.seq}`;
    const timer = setTimeout(() => this.settle(id, { ok: false, error: "The runner didn't answer in time." }), Math.min(this.rpcTimeoutMs, 15_000));
    this.pending.set(id, { browser, browserRpcId, runnerId: runner.info.id, op: "copyAzure", timer, onResult, destinationId });
    this.out(runner.sock, { t: "azureCopy", id, ...action });
  }

  /**
   * A valid ticket for this socket's own viewer keeps it signed in until the ticket runs out, with
   * the role it was issued for: a share changed on Foliation applies here at the next renew.
   */
  private renew(sock: Socket, b: BrowserConn, ticket: string): boolean {
    const t = this.tickets.verify(ticket);
    if (t && b.viewerId && t.sub === b.viewerId) {
      b.deadline = Math.max(b.deadline, t.exp);
      if (t.role !== undefined && t.role !== b.role) {
        b.role = t.role;
        for (const r of [...this.runners.values()]) this.reconcile(sock, b, r);
        this.out(sock, { t: "runners", runners: this.runnerList(b) });
      }
      return true;
    }
    // Never log the ticket itself.
    if (!b.badRenewLogged) this.log(`ignored a renew ticket that was ${t ? "for someone else" : "invalid or expired"}`);
    b.badRenewLogged = true;
    return false;
  }

  /** Whether this browser socket is connected and its sign-in hasn't run out (the cloud bridge asks before forwarding). */
  signedIn(sock: Socket): boolean {
    const b = this.browsers.get(sock);
    return !!b && this.now() < b.deadline;
  }

  /** Closes every browser socket whose sign-in wasn't renewed in time (app.ts calls this often). */
  sweep() {
    const now = this.now();
    for (const [sock, b] of [...this.browsers]) if (now >= b.deadline) this.expire(sock);
  }

  private expire(sock: Socket) {
    // Its routes go now, so nothing more reaches it while the close is under way.
    this.removeBrowser(sock);
    this.log("closed a browser socket whose sign-in wasn't renewed");
    sock.close(CLOSE_REAUTH, "sign-in needs refreshing");
  }

  // ---------------- runners ----------------

  /** A runner connection opened with this service token (by name); its hellos are checked against it. */
  addRunner(sock: Socket, tokenName: string) {
    this.runnerToken.set(sock, tokenName);
  }

  onRunnerMessage(sock: Socket, m: RunnerToServer) {
    if (m.t === "hello") return this.hello(sock, m.runner);
    if (m.t === "ping") return this.out(sock, { t: "pong" });
    const runnerId = this.runnerOf.get(sock);
    // Nothing counts before hello, and nothing from a connection a newer one replaced.
    if (!runnerId || this.runners.get(runnerId)?.sock !== sock) return;
    switch (m.t) {
      case "result": {
        const p = this.pending.get(m.id);
        if (p && p.runnerId === runnerId) this.settle(m.id, m);
        return;
      }
      case "event": {
        const subs = this.subscribers.get(subKey(runnerId, m.sessionId));
        if (!subs?.size) return;
        const s = JSON.stringify({ t: "event", runnerId, sessionId: m.sessionId, seq: m.seq, event: m.event } satisfies ServerToBrowser);
        for (const b of [...subs]) this.raw(b, s);
        return;
      }
      case "summary": {
        const s = JSON.stringify({ t: "summary", runnerId, summary: m.summary } satisfies ServerToBrowser);
        for (const b of this.browsersOf(runnerId)) this.raw(b, s);
        return;
      }
      case "term": {
        const at = this.attaches.get(m.attachId);
        if (at && at.runnerId === runnerId) this.out(at.browser, { t: "term", attachId: m.attachId, data: m.data });
        // Output for an attach nobody owns: tell the runner to close it.
        else this.out(sock, { t: "detach", attachIds: [m.attachId] });
        return;
      }
      case "termEnd": {
        const at = this.attaches.get(m.attachId);
        if (!at || at.runnerId !== runnerId) return;
        this.dropAttach(m.attachId);
        this.out(at.browser, { t: "termEnd", attachId: m.attachId, reason: m.reason });
        return;
      }
      case "notify": {
        const r = this.runners.get(runnerId)!;
        const frame = JSON.stringify({ t: "notify", runnerId, n: m.n } satisfies ServerToBrowser);
        // Local mode: every browser that sees the runner. Otherwise only sockets that asked (?notices=1).
        for (const [s, b] of [...this.browsers]) if ((this.appNotices || b.notices) && this.access(b, r)) this.raw(s, frame);
        return;
      }
      case "peer": {
        // Only between runners of one person, and only where peer links are on; anything else answers like an offline runner.
        const from = this.runners.get(runnerId)!;
        const to = this.runners.get(m.to);
        const linked = this.peerLinks && !this.unlinked.has(runnerId) && !this.unlinked.has(m.to);
        if (linked && to && to !== from && this.sameTenant(from, to)) return this.out(to.sock, { t: "peer", from: runnerId, m: m.m });
        if (m.m.k === "req") this.out(sock, { t: "peer", from: m.to, m: { k: "res", rid: m.m.rid, ok: false, error: this.peerLinks ? "That computer isn't connected." : "Sessions on other computers can be reached only through Tether on your Mac, or through the web app once its owner turns peer links on (TETHER_PEER_LINKS=1)." } });
        return;
      }
    }
  }

  /** Whether two runners are one person's: the same token's, or (with an owner map) tokens with the same people. */
  private sameTenant(a: RunnerConn, b: RunnerConn): boolean {
    if (!this.owners || a.token === b.token) return true;
    const x = this.owners.get(a.token);
    const y = this.owners.get(b.token);
    return !!x && !!y && x.size === y.size && [...x].every((p) => y.has(p));
  }

  /** A result frame from this runner that didn't parse: its rpc fails now rather than timing out. */
  malformedResult(sock: Socket, id: string) {
    const runnerId = this.runnerOf.get(sock);
    const p = this.pending.get(id);
    if (runnerId && p?.runnerId === runnerId && this.runners.get(runnerId)?.sock === sock) this.settle(id, { ok: false, error: "The runner sent an answer Tether couldn't read." });
  }

  /** An rpc frame from this browser that didn't parse: answered with an error. */
  malformedRpc(sock: Socket, id: string) {
    if (this.browsers.has(sock)) this.out(sock, { t: "result", id, ok: false, error: "Malformed request." });
  }

  removeRunner(sock: Socket) {
    const id = this.runnerOf.get(sock);
    this.runnerOf.delete(sock);
    if (!id || this.runners.get(id)?.sock !== sock) return;
    this.runners.delete(id);
    this.viewersSent.delete(id);
    this.peersSent.delete(id);
    this.forgetRunner(id, "The runner disconnected.");
    this.log(`runner ${logValue(id)} disconnected`);
    this.broadcastRunners();
    this.sendPeerRunners();
  }

  private hello(sock: Socket, info: Omit<RunnerInfo, "connectedAt">) {
    if (info.protocol !== this.protocol) {
      // A runner from another protocol version would misread frames: refuse it, and say which side to update.
      const newer = info.protocol > this.protocol ? "the app" : "the runner";
      this.log(`refused runner ${logValue(info.id)} (${logValue(info.name)}): protocol ${info.protocol}, expected ${this.protocol}`);
      if (this.runnerOf.get(sock) === info.id) this.removeRunner(sock);
      sock.close(CLOSE_PROTOCOL, `protocol mismatch: the app speaks ${this.protocol}, the runner ${info.protocol}; update ${newer}`);
      return;
    }
    const token = this.runnerToken.get(sock) ?? "";
    if (!runnerIdAllowed(token, info.id)) {
      // Checked before anything changes, so a refused claim never disturbs the runner holding the id.
      const reason = runnerIdRefusal(token, info.id);
      this.log(`refused runner ${logValue(info.id)} (${logValue(info.name)}) from ${logValue(info.hostname)}: token ${logValue(token)} may not use that id`);
      // A repeated hello on this connection asking for a forbidden id: its earlier id goes too.
      if (this.runnerOf.has(sock)) this.removeRunner(sock);
      sock.close(CLOSE_RUNNER_ID, reason);
      return;
    }
    if (this.owners && !this.owners.has(token)) {
      // Several tenants on this app, and nobody owns this token: nobody could use it, so refuse.
      this.log(`refused runner ${logValue(info.id)} (${logValue(info.name)}): token ${logValue(token)} isn't in TETHER_RUNNER_OWNERS`);
      if (this.runnerOf.has(sock)) this.removeRunner(sock);
      sock.close(CLOSE_RUNNER_ID, fitCloseReason(`token "${token}" has no owner in TETHER_RUNNER_OWNERS on the server`));
      return;
    }
    const id = info.id;
    const prev = this.runners.get(id);
    if (prev && prev.sock !== sock) {
      // The same runner again (a restart, or it noticed a dead connection before we did): the
      // newer connection wins. Its old routes are gone; browsers re-subscribe from the runners update.
      this.runnerOf.delete(prev.sock);
      prev.sock.close(CLOSE_REPLACED, "replaced by a newer connection with the same runner id");
      this.forgetRunner(id, "The runner reconnected.");
    }
    const was = this.runnerOf.get(sock);
    if (was && was !== id && this.runners.get(was)?.sock === sock) {
      this.runners.delete(was);
      this.peersSent.delete(was);
      this.forgetRunner(was, "The runner changed its id.");
    }
    this.runnerOf.set(sock, id);
    // A repeated hello on the same connection (harnesses changed) is the same connection: keeping
    // connectedAt tells browsers there's nothing to subscribe to again.
    const connectedAt = prev?.sock === sock ? prev.info.connectedAt : this.now();
    this.runners.set(id, { sock, info: { ...info, connectedAt }, token });
    // Its share list may have changed: whoever lost access loses its routes now.
    const now = this.runners.get(id)!;
    for (const [s, b] of [...this.browsers]) this.reconcile(s, b, now);
    this.out(sock, { t: "welcome", ...(this.push ? { push: this.push } : {}), ...(this.cloud ? { cloud: true as const } : {}) });
    // A new connection starts with no viewers and no peers: tell it all of them.
    if (prev?.sock !== sock) (this.viewersSent.delete(id), this.peersSent.delete(id));
    this.sendViewers(id);
    this.sendPeerRunners();
    if (prev?.sock !== sock)
      this.log(`runner ${logValue(id)} (${logValue(info.name)}) connected from ${logValue(info.hostname)}; ${info.harnesses.map((h) => `${h.id} ${logValue(h.version, 40)}`).join(", ") || "no harnesses"}`);
    this.broadcastRunners();
  }

  /** Drops every route through a runner that is gone or replaced. */
  private forgetRunner(runnerId: string, why: string) {
    for (const [k, socks] of this.subscribers) {
      if (!k.startsWith(`${runnerId}\u0000`)) continue;
      for (const s of socks) this.browsers.get(s)?.subs.delete(k);
      this.subscribers.delete(k);
    }
    for (const [a, at] of this.attaches) {
      if (at.runnerId !== runnerId) continue;
      this.dropAttach(a);
      this.out(at.browser, { t: "termEnd", attachId: a, reason: why });
    }
    for (const [id, p] of this.pending) if (p.runnerId === runnerId || p.destinationId === runnerId) this.settle(id, { ok: false, error: why });
  }

  // ---------------- helpers ----------------

  private settle(id: string, r: RpcResult) {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    const b = this.browsers.get(p.browser);
    if (p.onResult) {
      if (b) p.onResult(r);
      return;
    }
    if (p.op === "subscribe" && p.key && p.route) this.settleSubscribe(p.browser, b, p.key, p.route, r.ok);
    // A failed attach leaves no route behind.
    if (!r.ok && p.key && p.op === "openTerminal") this.dropAttach(p.key);
    if (b) this.out(p.browser, { t: "result", id: p.browserRpcId, ok: r.ok, data: r.data, error: r.error });
  }

  /**
   * A subscribe's answer, for its route:
   * - success: the route is confirmed. If the route is gone meanwhile (unsubscribed, the browser
   *   left) and nobody else watches the session, the runner just started watching for nobody:
   *   tell it `unwatched` again.
   * - failure: the route goes only if no subscribe for it ever succeeded and none is still in
   *   flight, so a failed refresh never cuts off a working (or about to work) subscription.
   */
  private settleSubscribe(sock: Socket, b: BrowserConn | undefined, key: string, route: Route, ok: boolean) {
    route.inFlight--;
    const current = b?.subs.get(key) === route;
    if (ok) {
      if (current) route.confirmed = true;
      else if (!this.subscribers.get(key)?.size) this.tellUnwatched([key]);
      return;
    }
    if (current && !route.confirmed && route.inFlight === 0 && this.unsubscribe(sock, b!, key)) this.tellUnwatched([key]);
  }

  /** True when this was the session's last subscriber. */
  private unsubscribe(sock: Socket, b: BrowserConn, key: string): boolean {
    b.subs.delete(key);
    const set = this.subscribers.get(key);
    if (!set?.delete(sock) || set.size > 0) return false;
    this.subscribers.delete(key);
    return true;
  }

  /** Tells each runner which of its sessions nobody watches any more. */
  private tellUnwatched(keys: string[]) {
    const byRunner = new Map<string, string[]>();
    for (const k of keys) {
      const [runnerId, sessionId] = k.split("\u0000") as [string, string];
      byRunner.set(runnerId, [...(byRunner.get(runnerId) ?? []), sessionId]);
    }
    for (const [runnerId, sessionIds] of byRunner) {
      const r = this.runners.get(runnerId);
      if (r) this.out(r.sock, { t: "unwatched", sessionIds });
    }
  }

  /** Which devices look at which of a runner's sessions: sent to it when that changed. */
  private sendViewers(runnerId: string) {
    const r = this.runners.get(runnerId);
    if (!r) return;
    const sessions: Record<string, string[]> = {};
    for (const b of this.browsers.values()) {
      const p = b.presence;
      if (p?.runnerId !== runnerId || !p.sessionId) continue;
      const list = (sessions[p.sessionId] ??= []);
      if (!list.includes(p.deviceId)) list.push(p.deviceId);
    }
    const frame = JSON.stringify({ t: "viewers", sessions } satisfies ServerToRunner);
    if (this.viewersSent.get(runnerId) === frame) return;
    this.viewersSent.set(runnerId, frame);
    this.raw(r.sock, frame);
  }

  private dropAttach(attachId: string) {
    const at = this.attaches.get(attachId);
    if (!at) return;
    this.attaches.delete(attachId);
    this.browsers.get(at.browser)?.attaches.delete(attachId);
  }

  /** The browser sockets that may see this runner. */
  private browsersOf(runnerId: string): Socket[] {
    const r = this.runners.get(runnerId);
    if (!r) return [];
    return [...this.browsers].filter(([, b]) => this.mayUse(b, r)).map(([s]) => s);
  }

  private broadcastRunners() {
    // Each person gets their own list.
    for (const [sock, b] of [...this.browsers]) this.out(sock, { t: "runners", runners: this.runnerList(b) });
  }

  private out(sock: Socket, m: ServerToBrowser | ServerToRunner) {
    this.raw(sock, JSON.stringify(m));
  }

  /**
   * Never drops a frame silently: a socket whose buffer is full is closed instead (the protocol's
   * slow-socket policy). Its close handler then clears its routes like any disconnect.
   */
  private raw(sock: Socket, data: string) {
    if (sock.send(data) !== 0) return;
    this.log("closing a socket that can't keep up");
    sock.close(CLOSE_TOO_SLOW, "too slow");
  }

  /** For tests and diagnostics. */
  stats() {
    return { runners: this.runners.size, browsers: this.browsers.size, subscriptions: this.subscribers.size, attaches: this.attaches.size, pending: this.pending.size };
  }
}

