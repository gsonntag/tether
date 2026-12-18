// The app's main process as a client of its own local server (server/src/local.ts "app" token):
// the browser protocol (shared/protocol.ts BrowserToServer / ServerToBrowser) with the owner's
// rights, so it can read This Mac's session list for the quit dialog and call stopAll / resumeAll.
//
// Browser sockets are closed after REAUTH_MS (5 min, server/src/relay.ts) unless renewed, so this
// fetches a ticket from /api/ws-ticket (with the same token) every couple of minutes and sends it
// as `renew`, as the page does (web/src/link.ts). It reconnects with backoff when the socket drops,
// whatever the reason: the server closes it with 4005 when its sign-in ran out or its token was
// revoked (the token file changed). `token` may be a function, read again for every connection and
// renewal, so a reconnect after the token file changes uses the new token.

const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');

class AppClient extends EventEmitter {
  /**
   * @param {{ url: string, token: string | (() => string), runnerId: string, renewMs?: number, WebSocket?: any, fetch?: typeof fetch, log?: (l: string) => void }} o
   */
  constructor(o) {
    super();
    this.o = o;
    this.WS = o.WebSocket ?? globalThis.WebSocket;
    this.fetch = o.fetch ?? globalThis.fetch;
    this.log = o.log ?? (() => {});
    this.ws = undefined;
    this.open = false;
    this.closed = false;
    this.backoff = 500;
    this.pending = new Map();
    /** runner id → RunnerInfo, as the server's `runners` frame says */
    this.runners = new Map();
    /** session id → SessionSummary, for o.runnerId only */
    this.sessions = new Map();
    this.renewTimer = undefined;
    this.retryTimer = undefined;
  }

  start() {
    this.closed = false;
    this.connect();
  }

  close() {
    this.closed = true;
    clearInterval(this.renewTimer);
    clearTimeout(this.retryTimer);
    try {
      this.ws?.close();
    } catch {}
    this.failAll(new Error('The app client closed.'));
  }

  get token() {
    return typeof this.o.token === 'function' ? this.o.token() : this.o.token;
  }

  get wsUrl() {
    return `${this.o.url.replace(/^http/, 'ws').replace(/\/$/, '')}/api/ws`;
  }

  connect() {
    if (this.closed) return;
    let ws;
    try {
      // Node's WebSocket (undici) takes headers, and sends no Origin: not a browser page.
      ws = new this.WS(this.wsUrl, { headers: { Authorization: `Bearer ${this.token}` } });
    } catch (e) {
      this.retry();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.open = true;
      this.backoff = 500;
      clearInterval(this.renewTimer);
      this.renewTimer = setInterval(() => this.renew().catch(() => {}), this.o.renewMs ?? 120_000);
      this.renewTimer.unref?.();
      this.emit('open');
    };
    ws.onmessage = (e) => {
      let m;
      try {
        m = JSON.parse(String(e.data));
      } catch {
        return;
      }
      this.onFrame(m);
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (this.ws !== ws) return;
      const was = this.open;
      this.open = false;
      this.ws = undefined;
      clearInterval(this.renewTimer);
      this.failAll(new Error('The connection to the local server closed.'));
      const hadRunner = this.runners.has(this.o.runnerId);
      this.runners.clear();
      if (hadRunner) this.emit('runner', undefined);
      this.emit('runners', this.runners);
      if (was) this.emit('close');
      this.retry();
    };
  }

  retry() {
    if (this.closed) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), this.backoff);
    this.retryTimer.unref?.();
    this.backoff = Math.min(this.backoff * 2, 10_000);
  }

  /** A fresh ticket from /api/ws-ticket, sent as `renew` (keeps the socket signed in). */
  async renew() {
    const res = await this.fetch(`${this.o.url}/api/ws-ticket`, { headers: { Authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`ws-ticket answered ${res.status}`);
    const { ticket } = await res.json();
    if (typeof ticket === 'string' && this.open) this.ws.send(JSON.stringify({ t: 'renew', ticket }));
  }

  onFrame(m) {
    if (m.t === 'result') {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.ok) p.resolve(m.data);
      else p.reject(new Error(m.error || 'failed'));
      return;
    }
    if (m.t === 'runners' && Array.isArray(m.runners)) {
      const before = this.runners.get(this.o.runnerId);
      this.runners = new Map(m.runners.map((r) => [r.id, r]));
      const now = this.runners.get(this.o.runnerId);
      if (now && !before) this.refreshSessions().catch(() => {});
      if (!now) this.sessions.clear();
      if (JSON.stringify(now) !== JSON.stringify(before)) this.emit('runner', now);
      // Every runner (SSH hosts' too: hosts.cjs follows theirs).
      this.emit('runners', this.runners);
      return;
    }
    // The cloud bridge's link to the web app on Foliation (server/src/cloudBridge.ts): foliation.cjs
    // mints a new web app token when it says the token was refused or ran out.
    if (m.t === 'cloud' && typeof m.state === 'string') return void this.emit('cloud', m.state, typeof m.host === 'string' ? m.host : undefined);
    // A runner's notification (the desktop app shows it: notices.cjs).
    if (m.t === 'notify' && typeof m.runnerId === 'string' && m.n) return void this.emit('notify', m.runnerId, m.n);
    if (m.t === 'summary' && m.runnerId === this.o.runnerId && m.summary) {
      const s = m.summary;
      if (s.kind === 'all') this.sessions = new Map(s.sessions.map((x) => [x.id, x]));
      else if (s.kind === 'upsert') for (const x of s.sessions) this.sessions.set(x.id, x);
      else if (s.kind === 'remove') for (const id of s.ids) this.sessions.delete(id);
      this.emit('sessions');
    }
  }

  /** The runner's whole summary list (listSessions without filters), replacing what's known. */
  async refreshSessions(timeoutMs = 10_000) {
    const res = await this.rpc(this.o.runnerId, 'listSessions', {}, timeoutMs);
    if (res && Array.isArray(res.sessions)) this.sessions = new Map(res.sessions.map((x) => [x.id, x]));
    this.emit('sessions');
    return [...this.sessions.values()];
  }

  runner() {
    return this.runners.get(this.o.runnerId);
  }

  /** Resolves with the runner's info once it is connected (or rejects after `ms`). */
  waitForRunner(ms = 30_000) {
    const now = this.runner();
    if (now) return Promise.resolve(now);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off('runner', on);
        reject(new Error("This computer's runner didn't connect."));
      }, ms);
      const on = (r) => {
        if (!r) return;
        clearTimeout(timer);
        this.off('runner', on);
        resolve(r);
      };
      this.on('runner', on);
    });
  }

  rpc(runnerId, op, args = {}, timeoutMs = 30_000) {
    if (!this.open) return Promise.reject(new Error('Not connected to the local server.'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${op} didn't answer in time.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ t: 'rpc', id, runnerId, op, args }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  failAll(err) {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }
}

module.exports = { AppClient };
