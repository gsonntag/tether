// A client for `opencode serve` (probed on 1.19.6, docs/notes/opencode-probe.md): JSON over HTTP
// with Basic auth, every call scoped to a folder (`?directory=`), and one SSE stream for every
// folder's events (`/global/event`, frames `{directory, payload}`), shared by all live sessions.
// The stream reconnects by itself; after a gap each subscriber is told (`resync`), since events
// sent meanwhile are lost.

import { randomBytes } from "node:crypto";

export interface OcEndpoint {
  url: string;
  password: string;
}

export interface OcEvent {
  type: string;
  properties: any;
}

export interface Subscriber {
  /** every event of the server (filter by sessionID yourself) */
  event(e: OcEvent, directory?: string): void;
  /** the stream came back after a gap: what happened meanwhile wasn't seen */
  resync?(): void;
  /** the stream can't reach the server any more */
  lost?(why: string): void;
}

export class OcHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    what: string,
  ) {
    super(`OpenCode ${what}: HTTP ${status}${body ? ` ${body.slice(0, 300)}` : ""}`);
  }
}

const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let lastMs = 0;
let counter = 0;
/**
 * A new id in OpenCode's own format (`msg_`, `prt_`…): 12 hex digits of time × 4096 + a counter,
 * then 14 random characters, so ids sort by time like the ones it makes itself.
 */
export function ocId(prefix: "msg" | "prt", now = Date.now()): string {
  if (now !== lastMs) (lastMs = now), (counter = 0);
  const n = BigInt(now) * 4096n + BigInt(++counter);
  const hex = (n & 0xffffffffffffn).toString(16).padStart(12, "0");
  const rand = [...randomBytes(14)].map((b) => B62[b % 62]).join("");
  return `${prefix}_${hex}${rand}`;
}

export class OcClient {
  private subs = new Set<Subscriber>();
  private stream?: AbortController;
  private connected = false;
  private everConnected = false;
  private failures = 0;
  closed = false;

  constructor(readonly endpoint: OcEndpoint) {}

  private get auth() {
    return `Basic ${btoa(`opencode:${this.endpoint.password}`)}`;
  }

  /** One call (`timeoutMs` 0: no limit). `directory` scopes it to a folder's instance. Answers parsed JSON (undefined for 204). */
  async req<T = any>(method: string, path: string, opts: { directory?: string; body?: unknown; timeoutMs?: number; query?: Record<string, string> } = {}): Promise<T> {
    const u = new URL(path, this.endpoint.url);
    if (opts.directory) u.searchParams.set("directory", opts.directory);
    for (const [k, v] of Object.entries(opts.query ?? {})) u.searchParams.set(k, v);
    const r = await fetch(u, {
      method,
      headers: { authorization: this.auth, ...(opts.body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      // 0: no limit (a command's call lasts its whole turn).
      ...(opts.timeoutMs === 0 ? {} : { signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000) }),
    });
    const text = await r.text();
    if (!r.ok) throw new OcHttpError(r.status, text, `${method} ${u.pathname}`);
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  async healthy(timeoutMs = 3000): Promise<boolean> {
    try {
      await this.req("GET", "/global/health", { timeoutMs });
      return true;
    } catch {
      return false;
    }
  }

  /** Listens to every event; the stream opens with the first subscriber. Returns the unsubscribe. */
  subscribe(s: Subscriber): () => void {
    this.subs.add(s);
    if (!this.stream) void this.run();
    return () => {
      this.subs.delete(s);
      if (!this.subs.size) {
        this.connected = this.everConnected = false;
        this.failures = 0;
        this.stream?.abort();
      }
    };
  }

  /** Whether the stream is up now (a subscriber that joins can trust what it reads after this). */
  get live() {
    return this.connected;
  }

  /** Resolves once the stream is connected (or after `timeoutMs`). */
  async ready(timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (!this.connected && !this.closed && Date.now() < deadline) await Bun.sleep(50);
    return this.connected;
  }

  close() {
    this.closed = true;
    this.stream?.abort();
  }

  private async run() {
    while (!this.closed && this.subs.size) {
      const ctl = new AbortController();
      this.stream = ctl;
      // A half-open connection that never sends server.connected must not prevent retries forever.
      const handshake = setTimeout(() => ctl.abort(), 5000);
      handshake.unref();
      try {
        const r = await fetch(new URL("/global/event", this.endpoint.url), { headers: { authorization: this.auth, accept: "text/event-stream" }, signal: ctl.signal });
        if (!r.ok || !r.body) throw new OcHttpError(r.status, "", "event stream");
        const reader = r.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const data = frame
              .split("\n")
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trimStart())
              .join("\n");
            if (data) this.frame(data);
            if (this.connected) clearTimeout(handshake);
          }
        }
      } catch {
        // dropped or refused: tried again below
      } finally {
        clearTimeout(handshake);
      }
      this.connected = false;
      if (this.closed || !this.subs.size) break;
      this.failures++;
      if (this.failures >= 5 && !(await this.healthy())) {
        for (const s of this.subs) s.lost?.("OpenCode's server stopped.");
        this.failures = 0;
      }
      await Bun.sleep(Math.min(5000, 200 * this.failures));
    }
    this.stream = undefined;
  }

  private frame(data: string) {
    let f: any;
    try {
      f = JSON.parse(data);
    } catch {
      return;
    }
    const e: OcEvent | undefined = f?.payload;
    if (!e || typeof e.type !== "string" || e.type === "sync") return;
    if (e.type === "server.connected") {
      const gap = this.everConnected;
      this.connected = true;
      this.everConnected = true;
      this.failures = 0;
      if (gap) for (const s of this.subs) s.resync?.();
      return;
    }
    for (const s of this.subs) {
      try {
        s.event(e, typeof f.directory === "string" ? f.directory : undefined);
      } catch (err) {
        console.warn("opencode: an event handler failed:", (err as Error)?.message ?? err);
      }
    }
  }
}
