// Sign in with Foliation (docs/notes/foliation-signin.md §2, PR T3): the Mac app's own Foliation
// login, kept in main only. The window never sees a token: it gets status() and asks through
// preload.cjs `tetherDesktop.foliation` (every call checked in main.cjs + bridge-guard.cjs).
//
// - Sign-in is Foliation's device flow (POST /cli/device, then POST /cli/token every `interval`,
//   slowing down on `slow_down`, ending on `expired_token` / `access_denied`). With a web app
//   address it asks for an **app-scoped grant** (Foliation's shipped F0, contracts/cli-sessions.md:
//   `grant: {kind: "app", org, app, client_name: "Tether"}`, the Mac's name as `device_label`). Only an
//   owner of that web app or an admin of its org can approve it, on Foliation's page "Allow Tether on
//   <app>?". The login may then only read the app, change its `user_tokens` setting, mint app user
//   tokens for it, manage its `runner-*` service tokens and revoke itself (403 token_scope elsewhere).
//   Foliation says it honoured the grant by echoing `grant` in the /cli/token answer: a login without
//   it (a Foliation from before F0, which ignores the field) is revoked at once and not kept, and a
//   400 (bad_request, invalid_slug) is shown, never retried as a full login. Without an address the
//   person chose a full login, which finds the web app through /me.
// - The login (`fol_pat_` + `fol_rt_`, their expiries, when they came, the account, the web app) is
//   kept in userData/foliation.bin, encrypted with Electron's safeStorage (its key is in the macOS
//   Keychain). Without encryption the app refuses to sign in, unless the test-only
//   TETHER_TEST_PLAIN_SECRETS=1 (then the file is plain JSON behind a marker line, and a plain file
//   is never read without that variable).
// - Refresh (POST /cli/refresh rotates both tokens; presenting a used refresh token again ends the
//   whole login, except a retry within 60 s whose new pair is unused): one at a time (one promise);
//   "refreshing since" is saved before the request, and the new pair is saved (fsync, rename) before
//   anything uses it. A crash between Foliation's answer and the save leaves the old pair and the
//   marker: the next launch refreshes with the old refresh token first thing, inside the 60 s. A
//   lost answer is retried at 2, 10 and 30 s for the same reason. Refresh happens once the access
//   token is more than a day old (at launch, every 6 h, after sleep), and once after a 401.
// - The cloud bridge's token: an app user token (`fol_uat_`, POST /orgs/{org}/apps/{app}/user-token
//   at the app's longest lifetime), written to userData/cloud.json `{url, token, expiresAt,
//   macRunnerId?}` (mode 600) for the local server (TETHER_LOCAL_CLOUD, server/src/cloudBridge.ts).
//   `macRunnerId` is This Mac's id on the web app (mac-web.cjs, `runner-mac-<slug>`), so the bridge
//   never lists the Mac twice; cloud.json is written again when it changes.
//   Minted again at 75 % of its life, and once when the bridge says the token was refused (4401,
//   a 401 on the ticket, ran out), never more than twice in a row without the bridge connecting.
// - States: signedOut(reason), signingIn, signedIn, needsApp (a full login that hasn't found its
//   web app), userTokensOff (the web app's "app tokens" setting is off, or not for this role), and
//   unreachable (Foliation didn't answer; tried again with backoff, never in a tight loop).
// - Sign out: cloud.json goes first (the bridge stops), DELETE /cli/token (the login is revoked on
//   Foliation; one in flight refresh is waited for, so the newest token is the one revoked), then
//   foliation.bin is wiped. If Foliation can't be reached the local copy is wiped anyway, and the
//   page says the login stays listed in Foliation until it runs out or is revoked there.

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { dirname, join } = require('node:path');
const { privateDir, readJson, writePrivateJson } = require('./secrets.cjs');

const DEFAULT_BASE = 'https://console.foliation.dev';
const API = '/api/v1';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The server lets a lost answer's refresh be retried this long (contracts/cli.md). */
const GRACE_MS = 60_000;
/** A retry this close to the end of the grace is treated as after it (clocks and latency). */
const GRACE_MARGIN_MS = 5000;
const PLAIN_MARK = 'TETHER-TEST-PLAIN-1\n';
const ACCESS = /^fol_pat_[A-Za-z0-9_-]{16,256}$/;
const REFRESH = /^fol_rt_[A-Za-z0-9_-]{16,256}$/;
const USER_TOKEN = /^fol_uat_[A-Za-z0-9_-]{16,256}$/;
/** Foliation's org and app slugs (store.ValidSlug): 1-30 lower-case letters, digits and single dashes. */
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/;
const SLUG = { test: (s) => typeof s === 'string' && SLUG_RE.test(s) && !s.includes('--') };
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const DEAD_REFRESH = new Set(['refresh_expired', 'refresh_reused', 'refresh_invalid']);
/** At most this many orgs are searched for the web app after a full login. */
const MAX_ORGS = 20;

const NO_KEYCHAIN = "This Mac's Keychain isn't available to Tether, so it can't keep a Foliation sign-in safely.";

class Ended extends Error {}

/** What a failed request says on the page: "Foliation didn't answer" for a network error or a timeout. */
function friendly(e) {
  if (e?.name === 'TypeError' || e?.name === 'AbortError' || e?.name === 'TimeoutError') return "Foliation didn't answer";
  return String(e?.message ?? e).slice(0, 300);
}

/** Foliation's address: TETHER_FOLIATION_URL (https, or http to this computer for a fake Foliation), else console.foliation.dev. */
function baseUrlFrom(env = process.env) {
  const raw = env.TETHER_FOLIATION_URL;
  if (!raw) return DEFAULT_BASE;
  const u = new URL(raw);
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.has(u.hostname)))) throw new Error('TETHER_FOLIATION_URL must be https (or http to this computer)');
  return u.origin;
}

/** A web app URL the bridge may dial: https, or http to this computer. Its origin, or undefined. */
function appOrigin(raw) {
  try {
    const u = new URL(raw);
    if (u.username || u.password) return undefined;
    if (u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.has(u.hostname))) return u.origin;
  } catch {}
  return undefined;
}

/**
 * The web app a person typed: `https://<app>--<org>.<apps domain>` (with or without the scheme), or
 * `<org>/<app>`. Returns {org, slug}; throws a message the page can show.
 */
function parseAppAddress(input) {
  const s = String(input ?? '').trim();
  const bad = () => new Error('Use the address Foliation gave the web app, like https://tether--yourorg.foliation.dev, or yourorg/tether.');
  if (!s) throw bad();
  const pair = /^([a-z0-9-]+)\/([a-z0-9-]+)$/i.exec(s);
  if (pair) {
    const org = pair[1].toLowerCase();
    const slug = pair[2].toLowerCase();
    if (SLUG.test(org) && SLUG.test(slug)) return { org, slug };
    throw bad();
  }
  let u;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    throw bad();
  }
  const label = u.hostname.split('.')[0] ?? '';
  const parts = label.toLowerCase().split('--');
  if (parts.length !== 2 || !SLUG.test(parts[0]) || !SLUG.test(parts[1])) throw bad();
  return { slug: parts[0], org: parts[1] };
}

/** Written whole, flushed to disk, then put in place (mode 600), so a crash leaves the old file or the new one. */
function writeDurable(path, data) {
  privateDir(dirname(path));
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, path);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  try {
    const d = fs.openSync(dirname(path), 'r');
    try {
      fs.fsyncSync(d);
    } finally {
      fs.closeSync(d);
    }
  } catch {}
}

/**
 * foliation.bin: the login, encrypted with safeStorage. `plainForTests` (TETHER_TEST_PLAIN_SECRETS=1)
 * allows plain JSON when encryption isn't available, and only then.
 */
class SecretStore {
  constructor({ file, safeStorage, plainForTests = false, write = writeDurable }) {
    this.file = file;
    this.safe = safeStorage;
    this.plainForTests = plainForTests;
    this.writeFile = write;
  }

  encrypted() {
    try {
      if (!this.safe?.isEncryptionAvailable()) return false;
      // Linux without a keyring: Electron "encrypts" with a hard-coded key. That is no protection.
      return this.safe.getSelectedStorageBackend?.() !== 'basic_text';
    } catch {
      return false;
    }
  }

  /** 'keychain', 'plain' (tests only), or undefined (can't keep a login). */
  mode() {
    return this.encrypted() ? 'keychain' : this.plainForTests ? 'plain' : undefined;
  }

  /** The saved login; undefined when there is none; {error} when there is one that can't be used. */
  read() {
    let buf;
    try {
      buf = fs.readFileSync(this.file);
    } catch {
      return undefined;
    }
    let text;
    if (buf.subarray(0, PLAIN_MARK.length).toString('utf8') === PLAIN_MARK) {
      if (!this.plainForTests) return { error: 'plain' };
      text = buf.subarray(PLAIN_MARK.length).toString('utf8');
    } else {
      if (!this.encrypted()) return { error: 'keychain' };
      try {
        text = this.safe.decryptString(buf);
      } catch {
        return { error: 'unreadable' };
      }
    }
    try {
      const rec = JSON.parse(text);
      return validRecord(rec) ? { rec } : { error: 'unreadable' };
    } catch {
      return { error: 'unreadable' };
    }
  }

  write(rec) {
    const text = JSON.stringify(rec);
    const mode = this.mode();
    if (!mode) throw new Error(NO_KEYCHAIN);
    this.writeFile(this.file, mode === 'keychain' ? this.safe.encryptString(text) : PLAIN_MARK + text);
  }

  wipe() {
    fs.rmSync(this.file, { force: true });
  }
}

function validRecord(r) {
  return !!r && r.v === 1 && typeof r.baseUrl === 'string' && ACCESS.test(r.access ?? '') && REFRESH.test(r.refresh ?? '') && Number.isFinite(r.receivedAt) && r.user && typeof r.user.email === 'string';
}

const tokenId = (t) => createHash('sha256').update(t).digest('hex').slice(0, 16);
const ms = (iso) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : NaN;
};

/**
 * The Mac app's Foliation sign-in. Emits 'changed' with status() whenever what the page shows changes.
 *
 * @param {{
 *   userData: string, safeStorage: any, env?: object, fetch?: typeof fetch, now?: () => number,
 *   log?: (l: string) => void, clientName?: string, deviceLabel?: string, version?: string,
 *   macRunnerId?: () => string | undefined, macStatus?: () => object | undefined,
 *   setTimeout?: typeof setTimeout, clearTimeout?: typeof clearTimeout,
 *   minPollMs?: number, slowDownMs?: number, quickRetryMs?: number[], retryMinMs?: number, retryMaxMs?: number,
 *   bridgeRemintGapMs?: number, writeSecrets?: (path: string, data: Buffer | string) => void,
 * }} o
 */
class Foliation extends EventEmitter {
  constructor(o) {
    super();
    this.o = o;
    const env = o.env ?? process.env;
    this.files = {
      secrets: join(o.userData, 'foliation.bin'),
      cloud: join(o.userData, 'cloud.json'),
      state: join(o.userData, 'foliation-state.json'),
    };
    this.log = o.log ?? (() => {});
    try {
      this.defaultBase = baseUrlFrom(env);
    } catch (e) {
      this.log(`foliation: ${e.message}; using ${DEFAULT_BASE}`);
      this.defaultBase = DEFAULT_BASE;
    }
    this.store = new SecretStore({ file: this.files.secrets, safeStorage: o.safeStorage, plainForTests: env.TETHER_TEST_PLAIN_SECRETS === '1', write: o.writeSecrets });
    this.fetch = o.fetch ?? globalThis.fetch;
    this.now = o.now ?? Date.now;
    this.setT = o.setTimeout ?? setTimeout;
    this.clearT = o.clearTimeout ?? clearTimeout;
    /** grant.client_name: Foliation's consent page asks "Allow <clientName> on <app>?" */
    this.clientName = (o.clientName || 'Tether').slice(0, 64);
    /** device_label: which Mac, in Foliation's sessions list (`Tether · <app> · <label>`); never on the consent page */
    this.deviceLabel = String(o.deviceLabel || this.clientName).slice(0, 64);
    /** the login (foliation.bin), in memory */
    this.rec = undefined;
    this.state = 'signedOut';
    this.reason = undefined;
    this.message = undefined;
    /** the device flow under way */
    this.flow = undefined;
    /** web apps found after a full login, when it wasn't one */
    this.choices = undefined;
    /** why app tokens can't be had: 'off' or 'role' */
    this.userTokens = undefined;
    /** the app user token in cloud.json: its id (a hash), issue and expiry times */
    this.uat = undefined;
    /** the bridge's link state (the local server's `cloud` frame) */
    this.link = undefined;
    this.refreshing = undefined;
    this.minting = undefined;
    this.timers = new Map();
    /** bumped by sign-in, sign-out and an ended login: work started before it is dropped */
    this.gen = 0;
    this.retryMs = undefined;
    this.quickRetries = 0;
    /** mints the bridge asked for since it last connected */
    this.bridgeMints = 0;
    this.lastBridgeMint = -Infinity;
    this.stopped = false;
  }

  // ---- what the window sees -------------------------------------------------------------

  /** What the page shows. Never a token. */
  status() {
    const rec = this.rec;
    const saved = readJson(this.files.state) ?? {};
    const out = {
      state: this.state,
      keychain: this.store.mode() ?? null,
      foliation: new URL(rec?.baseUrl ?? this.defaultBase).host,
      lastApp: typeof saved.lastApp === 'string' ? saved.lastApp : null,
    };
    if (this.reason) out.reason = this.reason;
    if (this.message) out.message = this.message;
    if (this.state === 'signedOut' && !this.reason && saved.ended?.reason) out.reason = saved.ended.reason;
    if (this.flow?.device) {
      const d = this.flow.device;
      out.device = { userCode: d.userCode, verificationUri: d.verificationUri, expiresAt: d.expiresAt, scoped: d.scoped, app: this.flow.target ? `${this.flow.target.org}/${this.flow.target.slug}` : null, clientName: this.clientName };
    }
    // This Mac on the web app (mac-web.cjs): shown signed in or out (it outlives the login).
    const mac = this.o.macStatus?.();
    if (mac) out.mac = mac;
    if (rec) {
      out.account = { email: rec.user.email, name: rec.user.name || '' };
      out.login = rec.grant ? 'app' : 'full';
      if (rec.app) out.app = { org: rec.app.org, slug: rec.app.slug, url: rec.app.url ?? null };
      out.link = this.link ?? null;
      if (this.userTokens) out.userTokens = this.userTokens;
      if (this.choices) out.choices = this.choices.map((c) => ({ org: c.org, slug: c.slug, url: c.url ?? null, role: c.role ?? null }));
    }
    return out;
  }

  set(state, extra = {}) {
    this.state = state;
    this.reason = extra.reason;
    this.message = extra.message;
    if (state !== 'userTokensOff') this.userTokens = undefined;
    if (state !== 'needsApp') this.choices = undefined;
    this.changed();
  }

  changed() {
    this.emit('changed', this.status());
  }

  // ---- launch, timers ---------------------------------------------------------------------

  /** At launch: the saved login, refreshed when due (first thing after a crash mid-refresh), then the bridge's token. */
  start() {
    this.stopped = false;
    const saved = this.store.read();
    if (!saved) {
      this.removeCloud();
      return this.changed();
    }
    if (saved.error) {
      this.log(`foliation: the saved sign-in can't be used (${saved.error})`);
      this.store.wipe();
      this.removeCloud();
      const message = saved.error === 'keychain' || saved.error === 'plain' ? NO_KEYCHAIN : "This Mac's saved Foliation sign-in couldn't be read.";
      return this.set('signedOut', { reason: 'unreadable', message });
    }
    this.rec = saved.rec;
    this.set('signedIn');
    this.every();
    if (this.rec.refreshStartedAt) this.log('foliation: a refresh was under way when Tether last stopped: refreshing with the saved token first');
    void this.resume();
  }

  /** The 6-hour check: refresh once the access token is more than a day old. */
  every() {
    this.after('tick', 6 * HOUR, () => {
      this.every();
      void this.ensureFresh().catch(() => {});
    });
  }

  /** After sleep: refresh if due, and a new bridge token if the one in cloud.json is past 75 %. */
  wake() {
    if (!this.rec || this.stopped) return;
    if (this.state === 'unreachable' || !this.uat || this.now() >= this.remintAt()) void this.resume();
    else void this.ensureFresh().catch(() => {});
  }

  /** At quit: a refresh in flight gets up to `ms` to finish and be saved (else the next launch retries it). */
  async settle(ms = 5000) {
    const r = this.refreshing;
    if (!r) return;
    let t;
    await Promise.race([r.catch(() => {}), new Promise((res) => (t = this.setT(res, ms)))]);
    this.clearT(t);
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers.values()) this.clearT(t);
    this.timers.clear();
    this.flow?.abort.abort();
    this.flow = undefined;
  }

  after(name, delay, fn) {
    const old = this.timers.get(name);
    if (old) this.clearT(old);
    if (this.stopped) return;
    const t = this.setT(() => {
      this.timers.delete(name);
      fn();
    }, Math.max(0, delay));
    t?.unref?.();
    this.timers.set(name, t);
  }

  cancel(name) {
    const t = this.timers.get(name);
    if (t) this.clearT(t);
    this.timers.delete(name);
  }

  /** Signed in: on to whatever is next (refresh when due, the web app, the bridge's token). */
  async resume() {
    const g = this.gen;
    try {
      await this.ensureFresh();
      if (g !== this.gen || !this.rec) return;
      // A scoped grant knows its web app (and may not read /me); a full login looks for it.
      if (!this.rec.app) return await (this.rec.grant ? this.useApp({ org: this.rec.grant.org, slug: this.rec.grant.app }) : this.discover());
      await this.mint('resume');
    } catch (e) {
      if (!(e instanceof Ended) && g === this.gen) this.transient('resume', e);
    }
  }

  /** Foliation didn't answer: state unreachable, tried again after 5 s, 10 s, … up to 10 min. */
  transient(what, e) {
    this.retryMs = Math.min(this.retryMs ? this.retryMs * 2 : (this.o.retryMinMs ?? 5000), this.o.retryMaxMs ?? 10 * 60_000);
    this.log(`foliation: ${what} failed (${e?.message ?? e}); trying again in ${Math.round(this.retryMs / 1000)} s`);
    this.set('unreachable', { message: friendly(e) });
    this.after('retry', this.retryMs, () => void this.resume());
  }

  ok() {
    this.retryMs = undefined;
    this.cancel('retry');
  }

  // ---- HTTP -------------------------------------------------------------------------------

  base() {
    return this.rec?.baseUrl ?? this.defaultBase;
  }

  /** One request to Foliation's control API. Never follows a redirect (a bearer token stays on Foliation). */
  async http(method, path, { body, token, base = this.base(), timeoutMs = 20_000, signal } = {}) {
    const headers = { Accept: 'application/json', 'User-Agent': `tether-desktop/${this.o.version ?? 'dev'}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const signals = [AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])];
    const res = await this.fetch(`${base}${API}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.any(signals) });
    let json;
    try {
      json = await res.json();
    } catch {}
    const ra = Number(res.headers?.get?.('retry-after'));
    const date = Date.parse(res.headers?.get?.('date') ?? '');
    return { status: res.status, json, code: json?.error?.code, message: json?.error?.message, retryAfterMs: Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined, serverNow: Number.isFinite(date) ? date : undefined };
  }

  /** A request with the login's access token: refreshed first when due, and once more after a 401. */
  async authed(method, path, opts = {}) {
    await this.ensureFresh();
    const rec = this.need();
    let r = await this.http(method, path, { ...opts, token: rec.access });
    if (r.status === 401) {
      await this.refresh('401');
      r = await this.http(method, path, { ...opts, token: this.need().access });
      if (r.status === 401) {
        this.end('refresh_invalid');
        throw new Ended('signed out');
      }
    }
    return r;
  }

  need() {
    if (!this.rec) throw new Ended('signed out');
    return this.rec;
  }

  // ---- refresh ----------------------------------------------------------------------------

  /** Refreshes when due: a refresh was under way at a crash, the token is over a day old, or it ends within an hour. */
  async ensureFresh() {
    const rec = this.need();
    const now = this.now();
    const due = rec.refreshStartedAt || now - rec.receivedAt > DAY || rec.accessExpiresAt - now < HOUR;
    if (!due) return;
    try {
      await this.refresh(rec.refreshStartedAt ? 'crash' : 'age');
    } catch (e) {
      // Foliation didn't answer: a still-valid access token goes on being used (as fol does).
      if (e instanceof Ended || !this.rec || this.rec.accessExpiresAt <= this.now() || this.rec.refreshStartedAt) throw e;
    }
  }

  /** The one refresh in flight for this login (every caller shares it; a new login never gets an old one's). */
  refresh(why) {
    const login = this.need().loginId;
    if (this.refreshingFor !== login) this.refreshing = undefined;
    if (!this.refreshing) {
      const p = this.doRefresh(why).finally(() => {
        if (this.refreshing === p) this.refreshing = undefined;
      });
      this.refreshing = p;
      this.refreshingFor = login;
    }
    return this.refreshing;
  }

  async doRefresh(why) {
    const rec = this.need();
    // The marker keeps the first try's time: Foliation's 60 s count from the token's first use.
    let first = !rec.refreshStartedAt;
    if (rec.refreshStartedAt && this.now() - rec.refreshStartedAt > GRACE_MS - GRACE_MARGIN_MS) {
      // An earlier refresh may have been answered and lost, and Foliation's 60 s for retrying it are
      // over: presenting its refresh token again would end the whole login as reused. A rotation
      // stops the old access token, so it tells: still accepted, nothing was rotated.
      if (!(await this.unrotated(rec))) {
        this.end('refresh_lost');
        throw new Ended('signed out');
      }
      if (this.rec?.loginId !== rec.loginId) throw new Ended('signed out');
      first = true;
    }
    // Saved before the request: a crash before the answer is saved retries this token at the next
    // launch (inside the grace, or after the check above).
    if (first) {
      const marked = { ...this.rec, refreshStartedAt: this.now() };
      this.store.write(marked);
      this.rec = marked;
    }
    this.log(`foliation: refreshing (${why})`);
    let r;
    try {
      r = await this.http('POST', '/cli/refresh', { body: { refresh_token: this.rec.refresh }, base: rec.baseUrl });
    } catch (e) {
      this.quickRetry();
      throw e;
    }
    if (this.rec?.loginId !== rec.loginId) throw new Ended('signed out');
    if (r.status === 200) {
      const t = this.tokens(r.json);
      if (!t) {
        this.quickRetry();
        throw new Error('Foliation answered the refresh with something that is not a login');
      }
      const next = { ...this.rec, ...t, refreshStartedAt: undefined };
      delete next.refreshStartedAt;
      try {
        this.store.write(next);
      } catch (e) {
        // Not saved, so not used: the old pair and the marker stay, and the refresh is retried inside the 60 s.
        this.log(`foliation: the refreshed sign-in couldn't be saved (${e.message})`);
        this.quickRetry();
        throw e;
      }
      this.rec = next;
      this.quickRetries = 0;
      this.cancel('refresh-retry');
      this.log('foliation: refreshed');
      return next;
    }
    if ((r.status === 401 && DEAD_REFRESH.has(r.code)) || r.status === 400 || r.status === 401) {
      this.end(DEAD_REFRESH.has(r.code) ? r.code : 'refresh_invalid');
      throw new Ended('signed out');
    }
    if (r.status === 429) {
      this.after('refresh-retry', Math.max(r.retryAfterMs ?? 60_000, 5000), () => void this.refresh('rate limit').catch(() => {}));
      throw new Error('Foliation asked Tether to slow down');
    }
    this.quickRetry();
    throw new Error(`Foliation answered ${r.status}`);
  }

  /**
   * Whether the login's access token is still accepted, i.e. no refresh rotated it. Throws when
   * Foliation can't tell (unreachable, 5xx, 429): the check runs again later.
   */
  async unrotated(rec) {
    const app = rec.app ?? (rec.grant ? { org: rec.grant.org, slug: rec.grant.app } : undefined);
    const path = app ? `/orgs/${app.org}/apps/${app.slug}` : '/me';
    const r = await this.http('GET', path, { token: rec.access, base: rec.baseUrl });
    if (r.status === 401) return false;
    if (r.status >= 500 || r.status === 429) throw new Error(`Foliation answered ${r.status}`);
    return true;
  }

  /** A refresh whose answer may have been lost: retried at 2, 10 and 30 s, inside the server's 60 s grace. */
  quickRetry() {
    const delays = this.o.quickRetryMs ?? [2000, 10_000, 30_000];
    const started = this.rec?.refreshStartedAt;
    if (this.quickRetries >= delays.length || !started || this.now() - started > GRACE_MS) return;
    const d = delays[this.quickRetries++];
    this.after('refresh-retry', d, () => void this.refresh('retry').then(() => this.resume(), () => {}));
  }

  /** The login's tokens from a /cli/token or /cli/refresh answer, or undefined. */
  tokens(j) {
    if (!j || !ACCESS.test(j.token ?? '') || !REFRESH.test(j.refresh_token ?? '')) return undefined;
    const accessExpiresAt = ms(j.expires_at);
    const refreshExpiresAt = ms(j.refresh_expires_at);
    if (!Number.isFinite(accessExpiresAt) || !Number.isFinite(refreshExpiresAt)) return undefined;
    return { access: j.token, accessExpiresAt, refresh: j.refresh_token, refreshExpiresAt, receivedAt: this.now() };
  }

  /** The login ended on Foliation's side: the bridge's token and the login are removed, nothing is retried. */
  end(reason) {
    this.log(`foliation: the sign-in ended (${reason})`);
    const email = this.rec?.user?.email;
    this.gen++;
    this.removeCloud();
    this.store.wipe();
    this.rec = undefined;
    this.uat = undefined;
    this.link = undefined;
    this.pinnedUrl = undefined;
    for (const name of [...this.timers.keys()]) this.cancel(name);
    this.saveState({ ended: { reason, at: this.now(), ...(email ? { email } : {}) } });
    this.set('signedOut', { reason });
  }

  // ---- device flow ------------------------------------------------------------------------

  /**
   * Starts a sign-in; resolves once the code is there to show (polling goes on). `address`: the web
   * app (asks Foliation for a grant on that app only); empty: a full login that finds the web app.
   */
  async signIn(address) {
    if (this.rec) throw new Error('Already signed in to Foliation. Sign out first.');
    if (this.flow) throw new Error('A sign-in is already under way.');
    if (!this.store.mode()) throw new Error(NO_KEYCHAIN);
    const target = address && String(address).trim() ? parseAppAddress(address) : undefined;
    const g = ++this.gen;
    const flow = { abort: new AbortController(), target, device: undefined };
    this.flow = flow;
    this.set('signingIn');
    try {
      const base = this.defaultBase;
      const scoped = !!target;
      const grant = target ? { grant: { kind: 'app', org: target.org, app: target.slug, client_name: this.clientName } } : {};
      const r = await this.http('POST', '/cli/device', { body: grant, base, signal: flow.abort.signal });
      if (this.flow !== flow) return this.status();
      // Foliation checks only the grant's syntax here (the app itself when it is approved). A 400 is
      // never asked again without the grant: that would turn it into a full login.
      if (target && r.status === 400 && r.code === 'invalid_slug') throw new Error("Foliation doesn't accept that web app address.");
      if (target && r.status === 400) throw new Error(`Foliation refused the sign-in for ${target.org}/${target.slug}${r.message ? `: ${String(r.message).slice(0, 200)}` : '.'}`);
      const j = r.json;
      if (r.status !== 200 || !j || typeof j.device_code !== 'string' || typeof j.user_code !== 'string') throw new Error(r.message || `Foliation answered ${r.status}`);
      let uri;
      try {
        uri = new URL(j.verification_uri);
      } catch {}
      // The page the person is sent to is Foliation's own, never another site, and only its path:
      // nothing from a query or fragment (where a code could be) reaches the window or the browser.
      if (!uri || uri.origin !== new URL(base).origin || uri.username || uri.password) throw new Error('Foliation sent a sign-in page on another site.');
      const verificationUri = `${uri.origin}${uri.pathname}`;
      const interval = Number.isFinite(j.interval) && j.interval >= 0 ? j.interval * 1000 : 5000;
      const expiresIn = Number.isFinite(j.expires_in) && j.expires_in > 0 ? j.expires_in * 1000 : 15 * 60_000;
      flow.device = { deviceCode: j.device_code, userCode: j.user_code.slice(0, 32), verificationUri, expiresAt: this.now() + expiresIn, intervalMs: Math.max(this.o.minPollMs ?? 1000, interval), scoped, base };
      this.changed();
      void this.poll(g, flow);
      return this.status();
    } catch (e) {
      // The page reads what went wrong from the status (a cancelled flow just ends).
      if (this.flow === flow) {
        this.flow = undefined;
        this.set('signedOut', { reason: 'error', message: friendly(e) });
      }
      return this.status();
    }
  }

  /** Polls /cli/token every interval (slower after slow_down) until the login comes, or the flow ends. */
  async poll(g, flow) {
    const d = flow.device;
    let wait = d.intervalMs;
    let label = true;
    const live = () => this.gen === g && this.flow === flow && !this.stopped;
    while (live()) {
      if (!(await this.sleep(wait, flow.abort.signal))) return;
      if (!live()) return;
      if (this.now() >= d.expiresAt) return this.flowEnded(flow, 'expired');
      let r;
      try {
        r = await this.http('POST', '/cli/token', { body: { device_code: d.deviceCode, ...(label ? { device_label: this.deviceLabel } : {}) }, base: d.base, signal: flow.abort.signal });
      } catch {
        if (!live()) return;
        continue;
      }
      if (r.status === 200) {
        if (!live()) {
          // Approved just as it was cancelled: that login is revoked, not kept.
          const t = this.tokens(r.json);
          if (t) void this.http('DELETE', '/cli/token', { token: t.access, base: d.base }).catch(() => {});
          return;
        }
        return this.finishSignIn(g, flow, r.json);
      }
      if (!live()) return;
      if (r.status === 400 && r.code === 'authorization_pending') continue;
      if (r.status === 400 && r.code === 'slow_down') {
        wait += this.o.slowDownMs ?? 5000;
        continue;
      }
      if (r.status === 400 && r.code === 'access_denied') return this.flowEnded(flow, 'denied');
      if (r.status === 400 && r.code === 'expired_token') return this.flowEnded(flow, 'expired');
      if (r.status === 400 && label && /device_label/.test(r.message ?? '')) {
        label = false;
        continue;
      }
      if (r.status === 429) {
        wait = Math.max(wait, r.retryAfterMs ?? wait);
        continue;
      }
      if (r.status >= 500) continue;
      return this.flowEnded(flow, 'error', r.message || `Foliation answered ${r.status}`);
    }
  }

  /** Waits; false when the flow was cancelled meanwhile. */
  sleep(delay, signal) {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve(false);
      const t = this.setT(() => {
        signal.removeEventListener('abort', onAbort);
        resolve(true);
      }, delay);
      const onAbort = () => {
        this.clearT(t);
        resolve(false);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  flowEnded(flow, reason, message) {
    if (this.flow !== flow) return;
    this.flow = undefined;
    this.set('signedOut', { reason, ...(message ? { message: String(message).slice(0, 300) } : {}) });
  }

  /** Cancels a sign-in under way. */
  cancelSignIn() {
    const flow = this.flow;
    if (!flow) return;
    flow.abort.abort();
    this.flow = undefined;
    this.gen++;
    this.set('signedOut');
  }

  async finishSignIn(g, flow, j) {
    const t = this.tokens(j);
    if (!t || !j.user || typeof j.user.email !== 'string') return this.flowEnded(flow, 'error', 'Foliation answered with something that is not a login.');
    const grant = j.grant && j.grant.kind === 'app' && SLUG.test(j.grant.org ?? '') && SLUG.test(j.grant.app ?? '') ? { org: j.grant.org, app: j.grant.app, client_name: String(j.grant.client_name ?? '') } : null;
    if (flow.target && grant && (grant.org !== flow.target.org || grant.app !== flow.target.slug)) this.log(`foliation: asked for ${flow.target.org}/${flow.target.slug}, Foliation bound the grant to ${grant.org}/${grant.app} (renamed?)`);
    if (flow.target && !grant) {
      // Asked for one web app, given a full login (a Foliation from before app grants ignores the
      // field): never kept. Revoked at once; the person can sign in without an address on purpose.
      void this.http('DELETE', '/cli/token', { token: t.access, base: flow.device.base }).catch(() => {});
      return this.flowEnded(flow, 'error', `${new URL(flow.device.base).host} gave Tether a full Foliation login instead of one for ${flow.target.org}/${flow.target.slug} only, so Tether didn't keep it. Leave the address empty to sign in with a full login on purpose.`);
    }
    const rec = {
      v: 1,
      loginId: randomUUID(),
      baseUrl: flow.device.base,
      ...t,
      user: { id: String(j.user.id ?? ''), email: j.user.email, name: String(j.user.name ?? '') },
      grant,
      app: null,
    };
    try {
      this.store.write(rec);
    } catch (e) {
      // Never used unsaved: revoked again.
      void this.http('DELETE', '/cli/token', { token: t.access, base: rec.baseUrl }).catch(() => {});
      return this.flowEnded(flow, 'error', `The sign-in couldn't be saved: ${e.message}`);
    }
    this.flow = undefined;
    this.rec = rec;
    this.saveState({ ended: undefined });
    this.log(`foliation: signed in (${grant ? `app grant for ${grant.org}/${grant.app}` : 'full login'})`);
    this.set('signedIn');
    this.every();
    // The grant's web app is checked and its address kept; a full login looks for it.
    if (grant) return void this.useApp({ org: grant.org, slug: grant.app }).catch((e) => this.afterError('useApp', e));
    void this.resume();
  }

  afterError(what, e) {
    if (!(e instanceof Ended) && this.rec) this.transient(what, e);
  }

  // ---- the web app ------------------------------------------------------------------------

  /** After a full login: the apps named tether the account can open, through /me and each org. */
  async discover() {
    const g = this.gen;
    const r = await this.authed('GET', '/me');
    if (g !== this.gen) return;
    if (r.status !== 200 || !Array.isArray(r.json?.orgs)) {
      if (r.status >= 500) throw new Error(`Foliation answered ${r.status}`);
      return this.set('needsApp', { message: "Tether couldn't list your Foliation organizations. Enter the web app's address." });
    }
    const found = [];
    for (const org of r.json.orgs.slice(0, MAX_ORGS)) {
      if (!SLUG.test(org?.slug ?? '')) continue;
      const a = await this.authed('GET', `/orgs/${org.slug}/apps`);
      if (g !== this.gen) return;
      if (a.status !== 200 || !Array.isArray(a.json)) continue;
      for (const app of a.json) if (app && SLUG.test(app.slug ?? '') && (app.slug === 'tether' || String(app.name ?? '').toLowerCase() === 'tether')) found.push({ org: org.slug, slug: app.slug, url: appOrigin(app.url), role: app.role ?? null });
    }
    this.ok();
    const owned = found.filter((f) => f.role === 'owner');
    const pick = owned.length === 1 ? owned[0] : found.length === 1 ? found[0] : undefined;
    if (pick) return this.useApp(pick);
    this.set('needsApp', { message: found.length ? 'Pick the web app this Mac uses.' : "Tether didn't find a web app named tether in your Foliation organizations. Enter its address." });
    this.choices = found;
    this.changed();
  }

  /** The person picked or typed the web app (after a full login). */
  async chooseApp(address) {
    if (!this.rec) throw new Error('Sign in to Foliation first.');
    if (this.rec.grant) throw new Error('This sign-in is for one web app only. Sign out to use another.');
    await this.useApp(parseAppAddress(address));
  }

  /** Checks the web app (GET), saves it, mints the bridge's token. */
  async useApp(target) {
    const g = this.gen;
    const r = await this.authed('GET', `/orgs/${target.org}/apps/${target.slug}`);
    if (g !== this.gen) return;
    if (r.status === 404 || r.status === 403) {
      // A scoped grant can't pick another app: the page offers Sign out.
      this.ok();
      this.set(this.need().grant ? 'signedIn' : 'needsApp', { message: `Your Foliation account can't open a web app ${target.org}/${target.slug}.` });
      return;
    }
    if (r.status !== 200) throw new Error(`Foliation answered ${r.status}`);
    const url = appOrigin(r.json?.url) ?? this.derivedUrl(target);
    const rec = { ...this.need(), app: { org: target.org, slug: target.slug, ...(url ? { url } : {}) } };
    this.store.write(rec);
    this.rec = rec;
    // Kept as something the sign-in field takes again: the app's address, else org/app.
    let again = `${target.org}/${target.slug}`;
    try {
      if (url && parseAppAddress(url).org === target.org) again = url;
    } catch {}
    this.saveState({ lastApp: again });
    this.ok();
    this.set('signedIn');
    await this.mint('app chosen');
  }

  derivedUrl(target, host) {
    const base = new URL(this.base());
    const h = host ?? `${target.slug}--${target.org}.${base.host.replace(/^console\./, '')}`;
    return appOrigin(`${base.protocol}//${h}`);
  }

  // ---- the bridge's token -----------------------------------------------------------------

  /** The one mint in flight for this sign-in (a mint started before a sign-out is never shared with the next login). */
  mint(why) {
    if (this.mintingGen !== this.gen) this.minting = undefined;
    if (!this.minting) {
      const p = this.doMint(why).finally(() => {
        if (this.minting === p) this.minting = undefined;
      });
      this.minting = p;
      this.mintingGen = this.gen;
    }
    return this.minting;
  }

  async doMint(why) {
    const g = this.gen;
    const app = this.need().app;
    if (!app) return;
    this.log(`foliation: minting the web app token (${why})`);
    // No ttl_seconds: Foliation gives the app's longest (user_token_max_ttl_s).
    const r = await this.authed('POST', `/orgs/${app.org}/apps/${app.slug}/user-token`, { body: {} });
    if (g !== this.gen || !this.rec) return;
    if (r.status === 201) {
      const j = r.json ?? {};
      const now = this.now();
      // The expiry in this Mac's clock (the bridge compares it with its own): Foliation's, less how
      // far Foliation's clock (its Date header) is ahead of ours.
      const skew = r.serverNow !== undefined && Math.abs(r.serverNow - now) > 5000 ? r.serverNow - now : 0;
      const expiresAt = ms(j.expires_at) - skew;
      if (!USER_TOKEN.test(j.token ?? '') || !Number.isFinite(expiresAt)) throw new Error('Foliation answered the app token request with something that is not a token');
      if (j.app && (j.app.org !== app.org || j.app.slug !== app.slug)) throw new Error('Foliation answered with a token for another web app');
      // The token goes only to the host Foliation says it is for.
      const host = typeof j.app?.host === 'string' && /^[a-z0-9.-]+(:\d+)?$/i.test(j.app.host) ? j.app.host : undefined;
      let url = app.url ?? this.derivedUrl(app, host);
      if (url && host && new URL(url).host !== host) url = appOrigin(`${new URL(url).protocol}//${host}`);
      if (!url) throw new Error("The web app's address can't be used");
      if (expiresAt - now < 60_000) throw new Error('Foliation answered with an app token that runs out within a minute');
      this.pinnedUrl = { app: `${app.org}/${app.slug}`, url };
      this.writeCloud({ url, token: j.token, expiresAt });
      this.uat = { id: tokenId(j.token), issuedAt: now, expiresAt, reminted: false };
      this.ok();
      // Never sooner than 30 s: a token always gets some use before the next mint.
      this.after('remint', Math.max(30_000, this.remintAt() - now), () => void this.mint('75 %').catch((e) => this.afterError('mint', e)));
      if (this.state !== 'signedIn' || this.message) this.set('signedIn');
      else this.changed();
      return;
    }
    if (r.status === 403 && (r.code === 'user_tokens_disabled' || r.code === 'user_tokens_role')) {
      this.removeCloud();
      this.uat = undefined;
      this.ok();
      this.set('userTokensOff');
      this.userTokens = r.code === 'user_tokens_role' ? 'role' : 'off';
      this.changed();
      return;
    }
    if (r.status === 404 || r.status === 403) {
      this.removeCloud();
      this.uat = undefined;
      this.ok();
      const scoped = this.rec.grant;
      this.set(scoped ? 'signedIn' : 'needsApp', { message: r.status === 404 ? `Foliation has no web app ${app.org}/${app.slug} that your account can open.` : `Foliation refused an app token for ${app.org}/${app.slug} (${r.code ?? r.status}).` });
      return;
    }
    if (r.status === 429) {
      const wait = Math.max(r.retryAfterMs ?? 60_000, 5000);
      this.log(`foliation: app token rate limited; again in ${Math.round(wait / 1000)} s`);
      this.after('remint', wait, () => void this.mint('rate limit').catch((e) => this.afterError('mint', e)));
      return;
    }
    throw new Error(`Foliation answered ${r.status}`);
  }

  remintAt() {
    const u = this.uat;
    return u ? u.issuedAt + Math.floor((u.expiresAt - u.issuedAt) * 0.75) : this.now();
  }

  /**
   * The local server's link state (its `cloud` frame, through the app client). A refused or run-out
   * token is minted again once; at most twice in a row before the link connects, and never more
   * often than every 30 s.
   */
  linkState(state) {
    if (this.link === state) return;
    this.link = state;
    if (state === 'connected') this.bridgeMints = 0;
    if (this.rec) this.changed();
    if (!this.rec || !this.uat || this.state !== 'signedIn') return;
    if (state !== 'revoked' && state !== 'signedOut' && state !== 'expired') return;
    const now = this.now();
    if (this.uat.reminted || this.bridgeMints >= 2 || now - this.lastBridgeMint < (this.o.bridgeRemintGapMs ?? 30_000)) {
      this.log(`foliation: the bridge says ${state}; not minting again yet`);
      return;
    }
    this.uat.reminted = true;
    this.bridgeMints++;
    this.lastBridgeMint = now;
    void this.mint(`bridge ${state}`).catch((e) => this.afterError('mint', e));
  }

  /** Turns on app tokens for owners (PATCH the web app; the page asked the person first), then mints. */
  async enableUserTokens() {
    const app = this.need().app;
    if (!app) throw new Error('No web app yet.');
    const r = await this.authed('PATCH', `/orgs/${app.org}/apps/${app.slug}`, { body: { user_tokens: 'owners' } });
    if (r.status === 403 || r.status === 404) throw new Error(`Only an owner of ${app.org}/${app.slug} or an admin of ${app.org} can turn on app tokens.`);
    if (r.status !== 200) throw new Error(r.message || `Foliation answered ${r.status}`);
    this.set('signedIn');
    await this.mint('app tokens on');
  }

  /** Tries again now (the page's "Try again"). */
  retry() {
    if (!this.rec) return;
    this.retryMs = undefined;
    this.cancel('retry');
    return this.resume();
  }

  /** cloud.json, with This Mac's id on the web app (o.macRunnerId, mac-web.cjs) so the bridge hides its cloud entry. */
  writeCloud({ url, token, expiresAt }) {
    const mac = this.o.macRunnerId?.();
    writePrivateJson(this.files.cloud, { url, token, expiresAt, ...(mac ? { macRunnerId: mac } : {}) });
  }

  /** cloud.json again, as it is but with This Mac's id now (it was minted, renamed or dropped). */
  rewriteCloud() {
    const c = readJson(this.files.cloud);
    if (!c || !this.rec || typeof c.token !== 'string') return;
    const mac = this.o.macRunnerId?.();
    if ((c.macRunnerId ?? undefined) === mac) return;
    this.writeCloud({ url: c.url, token: c.token, expiresAt: c.expiresAt });
  }

  /**
   * The web app's address for a runner to dial: the host Foliation minted the bridge's token for,
   * else the one it gave for the app, else the default one (<app>--<org>.<apps domain>).
   */
  appUrl() {
    const app = this.rec?.app;
    if (!app) return undefined;
    if (this.pinnedUrl?.app === `${app.org}/${app.slug}`) return this.pinnedUrl.url;
    return app.url ?? this.derivedUrl(app);
  }

  removeCloud() {
    fs.rmSync(this.files.cloud, { force: true });
  }

  saveState(patch) {
    const old = readJson(this.files.state) ?? {};
    const next = { ...old, ...patch };
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
    writePrivateJson(this.files.state, next);
  }

  // ---- sign out ---------------------------------------------------------------------------

  /** Sign out: the bridge's token first, then the login revoked on Foliation, then wiped here. */
  async signOut() {
    if (this.flow) return this.cancelSignIn();
    if (!this.rec) {
      this.saveState({ ended: undefined });
      return this.set('signedOut');
    }
    this.gen++;
    for (const name of [...this.timers.keys()]) this.cancel(name);
    this.removeCloud();
    this.uat = undefined;
    // A refresh in flight finishes (and is saved) first, so the newest access token is revoked.
    await this.refreshing?.catch(() => {});
    const rec = this.rec;
    let revoked = !rec;
    if (rec) {
      try {
        const r = await this.http('DELETE', '/cli/token', { token: rec.access, base: rec.baseUrl });
        // 401: that token was already refused (the login was revoked or ran out).
        revoked = r.status === 204 || r.status === 200 || r.status === 401;
      } catch (e) {
        this.log(`foliation: sign out couldn't reach Foliation (${e.message})`);
      }
    }
    this.store.wipe();
    this.rec = undefined;
    this.link = undefined;
    this.pinnedUrl = undefined;
    this.saveState({ ended: revoked ? undefined : { reason: 'signout_offline', at: this.now() } });
    this.log(`foliation: signed out${revoked ? '' : " (Foliation wasn't reached)"}`);
    this.set('signedOut', revoked ? {} : { reason: 'signout_offline' });
  }

  /** The device flow's page, for "Open Foliation" (main opens it in the browser). */
  verificationUri() {
    return this.flow?.device?.verificationUri;
  }
}

/** This Mac's name ("Gavin's MacBook Pro"), for the device label. */
function computerName() {
  if (process.platform === 'darwin') {
    try {
      const n = require('node:child_process').execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (n) return n;
    } catch {}
  }
  return require('node:os').hostname().replace(/\.local$/, '');
}

module.exports = { Foliation, Ended, SecretStore, parseAppAddress, baseUrlFrom, appOrigin, computerName, writeDurable, tokenId, NO_KEYCHAIN, PLAIN_MARK };
