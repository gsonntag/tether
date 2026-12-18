// The servers this runner serves ("upstreams", docs: one runner per host). Every runner has its
// primary upstream: TETHER_URL and TETHER_TOKEN, or TETHER_URL_FILE (`primary`). Opt-in, it serves
// more: one endpoint file each in TETHER_UPSTREAMS_DIR, in TETHER_URL_FILE's format (endpoint.ts),
// e.g. the desktop app of a Mac that joined this runner through an SSH tunnel:
//
//   upstreams.d/desktop-e206….json   {"socket": "/home/me/.tether/run/e206….sock", "token": "…",
//                                     "kind": "desktop", "label": "Tether on my-mac"}
//
// Each upstream is its own Connection with its own backoff, so one refused or gone never touches the
// others. What the runner sends to everyone (summaries, hellos) goes to every connected upstream;
// what belongs to one (a session's events for whoever subscribed, a terminal's output, an rpc's
// answer) goes to that one only. The runner trusts each upstream as it trusts its primary: access
// control is each server's own (its relay), so anyone who can write this folder (this Unix user)
// can give a server owner rights here, which they could anyway by editing runner.json.
//
// The folder is read every few seconds (fs.watch is unreliable on some filesystems):
// - it is made with mode 0700 when missing, and made 0700 when it is this user's and open to others;
//   a link, someone else's, or one that can't be closed is refused (no extra upstreams), said once;
// - `<name>.json`, name [a-z0-9-]{1,64} (`primary` and `internal` are taken); other names are
//   ignored, and files that aren't .json (a writer's temp file) silently;
// - a file that is a link, isn't this user's, isn't mode 600 or isn't a valid endpoint is ignored,
//   said once; tokens read are redacted from then on (logs, answers, shell output); so is one for
//   the same server as the primary or an earlier file (they would replace each other there);
// - a new file connects, a removed (or now refused) one disconnects; a changed one is read again
//   before its next dial. A connection already up stays up after its token changes: the server
//   closes it if the token was revoked;
// - at most TETHER_UPSTREAMS_MAX (8) besides the primary; more are refused, said once.
//
// A cloud upstream (`kind: "cloud"` with a `url`) may carry its own `runnerId` and `name`: what that
// server calls this runner (a Mac's runner is `runner-local` at home and `runner-mac-<slug>` on the
// web app, foliation-signin §3). The id must match RUNNER_ID (and is never MAC_RUNNER_ID, #250's
// anchor); a file with a bad one is refused (a connected one disconnects). Its hello, ping and push use them; everything else
// (peers, the runner's own files) keeps the runner's id. On other files the fields are ignored, said
// once. A change of the id reconnects that upstream. Without the fields nothing changes.
//
// When a server closes an upstream with CLOSE_TOKEN_REVOKED (Foliation: `service_token_invalid`),
// it is retried only every few minutes (connection.ts), the others' hellos say
// `upstreams[].error = "token_revoked"`, and a new token in its file is dialed at the next scan.

import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { registerSecret } from "../credentials";
import { cleanRunnerName } from "../config";
import { MAC_CLOUD_ID, MAC_RUNNER_ID } from "../../../shared/peerLink";
import type { PeerLinkFrame, PeerRunner } from "../../../shared/peerLink";
import type { AzureCopyRequest, PushKeys, ResultMsg, RunnerInfo, RunnerToServer, RunnerUpstream } from "../../../shared/protocol";
import { Connection, type ConnectionOptions } from "./connection";
import { appUrlOf, parseUrlFile, type Endpoint } from "./endpoint";

/** The runner's own upstream (TETHER_URL or TETHER_URL_FILE). */
export const PRIMARY = "primary";
/** Not a server: a module calling another's op (ops.ts `call`). */
export const INTERNAL = "internal";
export const UPSTREAMS_MAX = 8;
export const SCAN_MS = 5_000;
const NAME = /^[a-z0-9-]{1,64}$/;
const RESERVED = new Set([PRIMARY, INTERNAL]);
/** An endpoint file is a few hundred bytes; anything this big is a mistake. */
const MAX_FILE_BYTES = 64 * 1024;

export type UpstreamKind = RunnerUpstream["kind"];
export interface UpstreamMeta {
  kind: UpstreamKind;
  label: string;
  /** a cloud upstream's own id for this runner (its file's `runnerId`); absent: the runner's */
  runnerId?: string;
  /** a cloud upstream's own name for this runner (its file's `name`); absent: the runner's */
  name?: string;
  /** with `runnerId`: where that server's links point (its file's `appUrl`, else its `url`) */
  appUrl?: string;
}

/** A per-upstream runner id: what a Foliation service token for a runner may be named (runner-mac-<slug>). */
export const RUNNER_ID = /^runner-[a-z0-9-]{1,40}$/;

type RpcAnswer = { ok: true; data: unknown } | { ok: false; error: string };

/** What the upstreams hear, each tagged with the upstream it came from. */
export interface UpstreamEvents {
  onRpc(u: string, op: string, args: unknown, loginOwner?: string): Promise<RpcAnswer>;
  onState(u: string, connected: boolean, push?: PushKeys): void;
  onUnwatched(u: string, sessionIds: string[]): void;
  onViewers(u: string, sessions: Record<string, string[]>): void;
  onDetach(u: string, attachIds: string[]): void;
  onPeerRunners(u: string, list: PeerRunner[]): void;
  onPeer(u: string, from: string, m: PeerLinkFrame): void;
  onAzureCopy?(u: string, r: AzureCopyRequest): Pick<ResultMsg, "ok" | "data" | "error">;
}

export interface UpstreamsOptions {
  /** the runner's own: a fixed url and token, or an endpoint read before every dial */
  primary: { url?: string; token?: string; endpoint?: () => Endpoint; meta: UpstreamMeta };
  /** TETHER_UPSTREAMS_DIR; absent: the primary only, as runners always were */
  dir?: string;
  /** the most extra upstreams (TETHER_UPSTREAMS_MAX) */
  max?: number;
  /** how often the folder is read again */
  scanMs?: number;
  /** what to say in hello to upstream `u` */
  hello: (u: string) => Promise<Omit<RunnerInfo, "connectedAt">>;
  events: UpstreamEvents;
  log: (line: string) => void;
  /** connection tuning, for tests */
  connection?: Partial<ConnectionOptions>;
  /** the uid files must belong to (tests); this process's by default */
  uid?: number;
  /** the runner's own id: a cloud file may not make a runner other than the Mac app's `runner-mac-*` (readUpstreamFile) */
  runnerId?: string;
}

interface Up {
  id: string;
  conn: Connection;
  meta: UpstreamMeta;
}

/** A file that isn't safe to read (a link, someone else's, readable by others): never kept. */
class Refused extends Error {
  readonly refused = true;
}

/**
 * An endpoint file of TETHER_UPSTREAMS_DIR, read without following a link, and only when it is this
 * user's regular file with mode 600. Throws, with a message safe to log, when it can't be used.
 */
export function readUpstreamFile(path: string, uid: number | undefined = process.getuid?.(), self?: string): { ep: Endpoint; meta: Partial<UpstreamMeta>; ignored?: string } {
  const r = readUpstreamFields(path, uid);
  // `runner-mac-*` on a cloud app is the person's Mac, which starts sessions on hosts without asking
  // (shared/peerLink.ts isMacPeer): only the desktop app's own runner (runner-local) may be known by
  // one there, and only by its file's runnerId. A host given one by mistake (an old desktop host id
  // like runner-mac-mini, kept on a move to the web app) is refused, not passed off as the Mac.
  const there = r.meta.runnerId ?? self;
  if (self !== undefined && r.meta.kind === "cloud" && there && MAC_CLOUD_ID.test(there) && self !== MAC_RUNNER_ID)
    throw new Refused(`${path}: ${there} is a name for the Mac app's own runner on the web app; this runner (${self}) needs another runnerId: refused`);
  return r;
}

function readUpstreamFields(path: string, uid: number | undefined): { ep: Endpoint; meta: Partial<UpstreamMeta>; ignored?: string } {
  let fd: number;
  try {
    // O_NONBLOCK: a FIFO planted here must not hang the scan.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e: any) {
    if (e?.code === "ELOOP" || e?.code === "EMLINK") throw new Refused(`${path} is a link: refused`);
    throw new Error(`can't read ${path} (${e?.code ?? "unreadable"})`);
  }
  let text: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Refused(`${path} isn't a regular file: refused`);
    if (uid !== undefined && st.uid !== uid) throw new Refused(`${path} isn't owned by this user: refused`);
    if ((st.mode & 0o777) !== 0o600) throw new Refused(`${path} has mode ${(st.mode & 0o777).toString(8)}; it must be 600: refused`);
    if (st.size > MAX_FILE_BYTES) throw new Refused(`${path} is too large: refused`);
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  const ep = parseUrlFile(text, path);
  registerSecret(ep.token);
  const o = JSON.parse(text) as Record<string, unknown>;
  const meta: Partial<UpstreamMeta> = {};
  if (o.kind === "cloud" || o.kind === "desktop") meta.kind = o.kind;
  const label = cleanLabel(o.label);
  if (label) meta.label = label;
  const fields = (["runnerId", "name"] as const).filter((k) => o[k] !== undefined);
  if (!fields.length) return { ep, meta };
  // Only a server on the web (a Foliation app) knows this runner by another id and name.
  if (o.kind !== "cloud" || !("url" in ep)) return { ep, meta, ignored: `${fields.join(" and ")} ignored: only a "cloud" upstream with a url may carry them` };
  if (o.runnerId !== undefined) {
    // Refused, not "unreadable": a connected upstream with it goes now, never kept under another id.
    if (typeof o.runnerId !== "string" || !RUNNER_ID.test(o.runnerId) || o.runnerId === MAC_RUNNER_ID) throw new Refused(`${path}: runnerId must be runner- followed by 1 to 40 of a-z, 0-9 and - (not ${MAC_RUNNER_ID}): refused`);
    meta.runnerId = o.runnerId;
    meta.appUrl = appUrlOf(ep);
  }
  const name = cleanRunnerName(o.name);
  if (name) meta.name = name;
  return { ep, meta };
}

/** A label as the UIs show it: printable, one line, at most 80 characters. */
export function cleanLabel(v: unknown): string {
  if (typeof v !== "string") return "";
  // Control and format characters (bidi overrides, zero-width) out; cut by code points, never inside one.
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim();
  return [...s].slice(0, 80).join("").trim();
}

/** Which server an endpoint dials, to tell two upstreams for the same one apart: its socket, or its URL without a trailing slash. */
export function endpointKey(ep: { url?: string; socket?: string }): string | undefined {
  if (typeof ep.socket === "string") return `socket:${ep.socket}`;
  if (typeof ep.url === "string") {
    try {
      const u = new URL(ep.url);
      return `url:${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
    } catch {
      return `url:${ep.url.replace(/\/+$/, "")}`;
    }
  }
  return undefined;
}

export class Upstreams {
  private ups = new Map<string, Up>();
  private timer?: ReturnType<typeof setInterval>;
  /** the last problem said about each file (or the folder, ""), so a scan doesn't repeat it */
  private said = new Map<string, string>();
  private running = false;
  private readonly uid: number | undefined;

  constructor(private o: UpstreamsOptions) {
    this.uid = o.uid ?? process.getuid?.();
    const p = o.primary;
    this.ups.set(PRIMARY, { id: PRIMARY, meta: p.meta, conn: this.connection(PRIMARY, p.endpoint ? { endpoint: p.endpoint } : { url: p.url, token: p.token }, false) });
  }

  /** Whether extra upstreams are on (TETHER_UPSTREAMS_DIR). */
  get multiHome(): boolean {
    return !!this.o.dir;
  }

  start() {
    this.running = true;
    for (const u of this.ups.values()) u.conn.start();
    if (!this.o.dir) return;
    this.scan();
    this.timer = setInterval(() => this.scan(), this.o.scanMs ?? SCAN_MS);
    this.timer.unref?.();
  }

  stop() {
    this.running = false;
    clearInterval(this.timer);
    for (const u of this.ups.values()) u.conn.stop();
  }

  /** Sends to every connected upstream; true when at least one took it. */
  sendAll(m: RunnerToServer): boolean {
    let any = false;
    for (const u of this.ups.values()) if (u.conn.send(m)) any = true;
    return any;
  }

  /** Sends to one upstream; false (nothing sent) when it isn't connected or is gone. */
  sendTo(id: string, m: RunnerToServer): boolean {
    return this.ups.get(id)?.conn.send(m) ?? false;
  }

  /** Bytes waiting in that upstream's send buffer. */
  buffered(id: string): number {
    return this.ups.get(id)?.conn.buffered() ?? 0;
  }

  /** Whether that upstream is connected; without one, whether any is. */
  connected(id?: string): boolean {
    if (id !== undefined) return this.ups.get(id)?.conn.connected ?? false;
    return [...this.ups.values()].some((u) => u.conn.connected);
  }

  ids(): string[] {
    return [...this.ups.keys()];
  }

  /** Every upstream but `except`, as hello's `upstreams` says them. */
  list(except?: string): RunnerUpstream[] {
    return [...this.ups.values()].filter((u) => u.id !== except).map((u) => ({ kind: u.meta.kind, label: u.meta.label, connected: u.conn.connected, ...(u.conn.revoked ? { error: "token_revoked" as const } : {}) }));
  }

  /** What upstream `id` is (its kind, label, and a cloud one's own runner id, name and app URL). */
  meta(id: string): UpstreamMeta | undefined {
    return this.ups.get(id)?.meta;
  }

  /**
   * Whether upstream `id` is a cloud app's server: `kind: "cloud"` here (its file, or a TETHER_URL
   * primary), and connected to a server that said so in its welcome. Both, because the kind alone is
   * this runner's guess (a TETHER_URL primary is "cloud" whatever it points at) and a server's word
   * covers only the connection it was said on (shared/peerLink.ts isMacPeer).
   */
  cloudApp(id: string): boolean {
    const u = this.ups.get(id);
    return !!u && u.meta.kind === "cloud" && u.conn.cloudApp;
  }

  /** Whether that upstream's server said its token was revoked (and no new one was read since). */
  revoked(id: string): boolean {
    return this.ups.get(id)?.conn.revoked ?? false;
  }

  /** How the startup line names them. */
  describe(): string {
    return [...this.ups.values()].map((u) => `${u.id === PRIMARY ? u.meta.kind : `${u.meta.kind} ${u.id}`} (${u.meta.label})`).join(", ");
  }

  /** Reads the folder now: connects new files, disconnects gone or refused ones. */
  scan() {
    const dir = this.o.dir;
    if (!dir) return;
    const found = new Map<string, { meta: UpstreamMeta; token?: string }>();
    /** connected ones whose file can't be read now (kept: their next dial reads it again) */
    const broken = new Set<string>();
    const problem = this.dirProblem(dir);
    this.say("", problem);
    if (!problem) {
      let names: string[] = [];
      try {
        names = readdirSync(dir).sort();
      } catch (e: any) {
        this.say("", `can't read ${dir} (${e?.code ?? e}): no extra upstreams`);
      }
      const present = new Set<string>();
      /** the server each upstream so far dials (the primary first), and which upstream that is */
      const dialed = new Map<string, string>();
      const own = this.primaryKey();
      if (own) dialed.set(own, PRIMARY);
      for (const f of names) {
        if (!f.endsWith(".json")) continue;
        present.add(f);
        const name = f.slice(0, -".json".length);
        if (!NAME.test(name) || RESERVED.has(name)) {
          this.say(f, `ignored ${join(dir, f)}: an upstream file is named <name>.json, the name of a-z, 0-9 and -, not primary or internal`);
          continue;
        }
        const path = join(dir, f);
        // The checks readUpstreamFile makes, before it opens anything (a link isn't even opened).
        const st = lstatSync(path, { throwIfNoEntry: false });
        if (!st) continue;
        let meta: Partial<UpstreamMeta>;
        let ep: Endpoint;
        let ignored: string | undefined;
        try {
          if (st.isSymbolicLink()) throw new Refused(`${path} is a link: refused`);
          ({ meta, ep, ignored } = readUpstreamFile(path, this.uid, this.o.runnerId));
        } catch (e: any) {
          const why = String(e?.message ?? e);
          // Unsafe now (a link, someone else's, readable by others): it goes. Unreadable or broken
          // JSON while connected: it stays, and its next dial reads the file again (and backs off).
          const unsafe = e instanceof Refused;
          this.say(f, `upstream ${name}: ${why}${unsafe || !this.ups.has(name) ? "" : "; kept until it reconnects"}`);
          if (!unsafe && this.ups.has(name)) found.set(name, { meta: this.ups.get(name)!.meta }), broken.add(name);
          continue;
        }
        // Two upstreams for one server would replace each other there (CLOSE_REPLACED) forever.
        const k = endpointKey(ep as { url?: string; socket?: string });
        const dup = k ? dialed.get(k) : undefined;
        if (dup) {
          this.say(f, `upstream ${name}: refused, it is the same server as ${dup === PRIMARY ? "the runner's own (TETHER_URL)" : `upstream ${dup}`}`);
          continue;
        }
        if (k) dialed.set(k, name);
        this.say(`${f}#fields`, ignored && `upstream ${name}: ${ignored}`);
        found.set(name, { meta: { kind: meta.kind ?? "desktop", label: meta.label ?? name, ...(meta.runnerId ? { runnerId: meta.runnerId, appUrl: meta.appUrl } : {}), ...(meta.name ? { name: meta.name } : {}) }, token: ep.token });
      }
      // A file gone forgets what was said about it, so the next one by that name is said again.
      for (const f of [...this.said.keys()]) if (f && !present.has(f.split("#")[0]!)) this.said.delete(f);
    }
    let changed = false;
    for (const id of [...this.ups.keys()]) {
      if (id === PRIMARY || found.has(id)) continue;
      this.o.log(`upstream ${id}: its file is gone or refused; disconnecting`);
      this.remove(id);
      changed = true;
    }
    const max = this.o.max ?? UPSTREAMS_MAX;
    for (const [id, { meta, token }] of found) {
      const had = this.ups.get(id);
      if (had) {
        const before = had.meta;
        if (before.kind !== meta.kind || before.label !== meta.label || before.runnerId !== meta.runnerId || before.name !== meta.name || before.appUrl !== meta.appUrl) (had.meta = meta), (changed = true);
        if (before.runnerId !== meta.runnerId && this.running) {
          // That server knows this runner by the id of its first hello: a new id is a new connection.
          this.o.log(`upstream ${id}: its runner id is now ${meta.runnerId ?? "the runner's own"}; reconnecting`);
          had.conn.stop();
          had.conn.start();
        }
        // A new token where the old one was revoked: dialed now, not after the long backoff.
        if (token !== undefined) had.conn.tokenRead(token);
      } else if (this.ups.size - 1 >= max) {
        this.say(`${id}.json`, `upstream ${id}: refused, there are already ${max} extra upstreams (TETHER_UPSTREAMS_MAX)`);
        continue;
      } else {
        this.add(id, join(dir, `${id}.json`), meta);
        changed = true;
      }
      // In use and readable: a later problem with it is said again.
      if (!broken.has(id)) this.say(`${id}.json`, undefined);
    }
    if (changed) this.helloOthers();
  }

  /** Which server the primary dials (its TETHER_URL_FILE read now), or undefined. */
  private primaryKey(): string | undefined {
    const p = this.o.primary;
    try {
      return endpointKey(p.endpoint ? (p.endpoint() as { url?: string; socket?: string }) : { url: p.url });
    } catch {
      return undefined;
    }
  }

  private add(id: string, path: string, meta: UpstreamMeta) {
    const conn = this.connection(id, { endpoint: () => readUpstreamFile(path, this.uid, this.o.runnerId).ep }, true);
    this.ups.set(id, { id, conn, meta });
    this.o.log(`upstream ${id}: ${meta.kind} (${meta.label}), from ${path}`);
    if (this.running) conn.start();
  }

  /** Stops dialing it; if it was connected, that counts as its disconnect. */
  private remove(id: string) {
    const u = this.ups.get(id);
    if (!u || id === PRIMARY) return;
    this.ups.delete(id);
    // Its state is cleaned up through onState(false), which stop() calls when it was connected.
    u.conn.stop();
  }

  private connection(id: string, where: Pick<ConnectionOptions, "url" | "token" | "endpoint">, labelled: boolean): Connection {
    const ev = this.o.events;
    return new Connection({
      ...this.o.connection,
      ...where,
      ...(labelled ? { id: `upstream ${id}` } : {}),
      log: this.o.log,
      hello: () => this.o.hello(id),
      onRpc: (op, args, loginOwner) => ev.onRpc(id, op, args, loginOwner),
      ...(ev.onAzureCopy ? { onAzureCopy: (r: AzureCopyRequest) => ev.onAzureCopy!(id, r) } : {}),
      onDetach: (ids) => ev.onDetach(id, ids),
      onUnwatched: (ids) => ev.onUnwatched(id, ids),
      onState: (connected, push) => {
        ev.onState(id, connected, push);
        // The others' UIs say who else uses this runner, and whether it's connected. On a connect,
        // this one too: its hello went out before its welcome, and may have missed another's change.
        this.helloOthers(connected ? undefined : id);
      },
      onViewers: (sessions) => ev.onViewers(id, sessions),
      onPeerRunners: (list) => ev.onPeerRunners(id, list),
      onPeer: (from, m) => ev.onPeer(id, from, m),
      // Refused before a welcome, or a new token read: no onState says it.
      onRevoked: () => this.helloOthers(id),
    });
  }

  /** With extra upstreams on, hello again to every connected one but `except` (their `upstreams` changed). */
  private helloOthers(except?: string) {
    if (!this.multiHome || !this.running) return;
    for (const u of this.ups.values()) {
      if (u.id === except || !u.conn.connected) continue;
      void this.o.hello(u.id).then((runner) => u.conn.send({ t: "hello", runner }), () => {});
    }
  }

  /** Why the folder can't be used, or undefined; made (0700) when missing. */
  private dirProblem(dir: string): string | undefined {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (e: any) {
      return `can't make ${dir} (${e?.code ?? e}): no extra upstreams`;
    }
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st) return `${dir} is gone: no extra upstreams`;
    if (st.isSymbolicLink()) return `${dir} is a link: refused, no extra upstreams`;
    if (!st.isDirectory()) return `${dir} isn't a folder: no extra upstreams`;
    if (this.uid !== undefined && st.uid !== this.uid) return `${dir} isn't owned by this user: refused, no extra upstreams`;
    // Others may not even look in (the files hold tokens): an owned folder open to them is closed.
    if (st.mode & 0o077) {
      try {
        chmodSync(dir, 0o700);
      } catch {}
      const again = lstatSync(dir, { throwIfNoEntry: false });
      if (!again || again.isSymbolicLink() || again.mode & 0o077) return `${dir} is open to other users (mode ${(st.mode & 0o777).toString(8)}) and couldn't be made 700: refused, no extra upstreams`;
    }
    return undefined;
  }

  /** Logs a problem once per file until it changes or goes away (`undefined`: no problem now). */
  private say(key: string, problem: string | undefined) {
    if (problem === undefined) return void this.said.delete(key);
    if (this.said.get(key) === problem) return;
    this.said.set(key, problem);
    this.o.log(problem);
  }
}
