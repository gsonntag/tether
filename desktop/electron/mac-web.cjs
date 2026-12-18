// This Mac on the web app (docs/notes/foliation-signin.md §3 and §9, PR T4). Opt-in: This Mac's
// runner also dials the web app, so it can be used from the web and the phone. Nothing joins at sign-in:
// the Mac joins once the person confirms the checklist after signing in with This Mac ticked (its
// default), or later turns the Settings toggle on. Until then `want` is unset ("not picked yet"): the
// toggle shows off, and closing the checklist without confirming leaves it so. Sign out that takes the
// Mac off unsets it again, so the next sign-in asks again.
//
// - The runner always has TETHER_UPSTREAMS_DIR=1 (runner-service.cjs runnerEnv), which takes effect at
//   its next restart (an app update). Its upstreams.d folder is empty unless this is on.
// - On: a Foliation service token named `runner-mac-<slug>` (the slug from `scutil --get
//   LocalHostName`, cleaned, at most 29 characters; role editor, 365 days) goes into
//   ~/.tether-desktop/config/upstreams.d/cloud.json, mode 600:
//     {url, token, kind: "cloud", label: "<app host>", runnerId: "runner-mac-<slug>", name: "<Mac name>"}
//   The runner reads that folder every 5 s, so the Mac joins or leaves the web app without a restart.
//   On the web app it is `runner-mac-<slug>` named after the Mac; at home it stays `runner-local`.
//   The token's id, name, expiry and a short hash (to tell the file holds it) are kept in
//   userData/foliation-state.json (`mac`, no secret): the secret is only in the runner's file.
//   Before each create or rotate the request is saved as `pending` (name, time): if its answer is lost
//   (a crash, a timeout), the token Foliation made is found again by that name and its creation time
//   and revoked, so the name stays this Mac's and nothing is left behind.
// - The token is rotated 30 days before it runs out (Foliation's rotate, else revoke and create).
//   This Mac's earlier tokens it holds the id of are revoked before a new one is made, so their name is
//   free again; 409 name_taken (someone else's, or one it couldn't revoke) tries the next name (`-2`,
//   `-3`, …), unless it is the token of a request of this Mac's whose answer was lost (below). 409 limit_service_tokens: the
//   page lists the web app's tokens.
// - Off (the toggle, or Sign out with "Also take this Mac off the web app" ticked, the default): the
//   file goes first (the Mac leaves the web app within 5 s), then the token is revoked. A token that
//   couldn't be revoked (Foliation unreachable, or no sign-in) is remembered and revoked at the next
//   chance; the page says so.
// - What the page shows comes from This Mac's runner's hello (`upstreams`, as the local server lists
//   it to the app client): connected, connecting, or "token_revoked" (T1: Foliation closed it with
//   4401), which offers Reconnect (a new token). A token revoked elsewhere is never replaced without
//   the person's click.
// - The login ending elsewhere leaves the Mac on the web (its token doesn't depend on the login);
//   the page says so and offers "Take this Mac off the web app" (the file goes; the token can be
//   revoked only after signing in again).

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { join } = require('node:path');
const { privateDir, readJson, writePrivateJson } = require('./secrets.cjs');
const { Ended, tokenId } = require('./foliation.cjs');

const DAY = 86_400_000;
const SERVICE_TOKEN = /^fol_svc_[A-Za-z0-9_-]{16,256}$/;
/** Foliation's service token names (contracts/service-tokens.md). */
const TOKEN_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PREFIX = 'runner-mac-';
/** 11 for `runner-mac-` + 29 = Foliation's 40. */
const SLUG_MAX = 29;
const LIFETIME_DAYS = 365;
const ROTATE_BEFORE_MS = 30 * DAY;
/** `-2` … `-9` after the plain name. */
const MAX_TRIES = 9;
/**
 * A token Foliation made after a create or rotate whose answer was lost (a crash, a timeout) is found
 * again by its name and a creation time this close to when the request was saved as pending.
 */
const PENDING_WINDOW_MS = 5 * 60_000;
/**
 * Connected to nothing this long with no word from the runner: Foliation is asked whether the token is
 * still live. The runner only learns of a revocation from a 4401 on an open socket; one revoked while
 * it was away (asleep, restarting) is refused at the upgrade, which its hello doesn't say.
 */
const DEAD_CHECK_MS = 90_000;
/** At most one such look per token this often. */
const DEAD_CHECK_EVERY_MS = 5 * 60_000;
/** A token_revoked this soon after a new token is the old one's close (the runner redials within 5 s). */
const FRESH_MS = 120_000;
const FILE = 'cloud.json';

/** The slug of `runner-mac-<slug>`: lower case, a-z 0-9 and single dashes, at most 29 characters. */
function macSlug(raw) {
  const s = String(raw ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/, '');
  return s || 'mac';
}

/** The token's name for try `n` (1: `runner-mac-<slug>`, then `-2`, …), never over 40 characters. */
function tokenName(slug, n = 1) {
  const suffix = n > 1 ? `-${n}` : '';
  const base = slug.slice(0, SLUG_MAX - suffix.length).replace(/-+$/, '') || 'mac';
  return `${PREFIX}${base}${suffix}`;
}

/** This Mac's LocalHostName ("Gavins-MacBook-Pro"); elsewhere (tests, Linux) the host name's first label. */
function localHostName() {
  if (process.platform === 'darwin') {
    try {
      const n = require('node:child_process').execFileSync('scutil', ['--get', 'LocalHostName'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (n) return n;
    } catch {}
  }
  return require('node:os').hostname().split('.')[0];
}

const ms = (iso) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : NaN;
};
const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};

/** A request that should be tried again later (Foliation unreachable, 5xx, 429). */
class Transient extends Error {
  constructor(message, waitMs) {
    super(message);
    this.waitMs = waitMs;
  }
}
/** A refusal the person must act on; shown, not retried on its own. */
class Refused extends Error {
  constructor(message, extra = {}) {
    super(message);
    Object.assign(this, extra);
  }
}

/**
 * @param {{
 *   foliation: import('./foliation.cjs').Foliation, upstreamsDir: string, computerName: string,
 *   hostName?: string, runnerUpstreams?: () => boolean, now?: () => number, log?: (l: string) => void,
 *   setTimeout?: typeof setTimeout, clearTimeout?: typeof clearTimeout, retryMinMs?: number,
 *   retryMaxMs?: number, checkEveryMs?: number,
 * }} o
 */
class MacOnWeb extends EventEmitter {
  constructor(o) {
    super();
    this.o = o;
    this.f = o.foliation;
    this.dir = o.upstreamsDir;
    this.file = join(o.upstreamsDir, FILE);
    this.name = String(o.computerName || 'Mac').slice(0, 80);
    this.slug = macSlug(o.hostName ?? localHostName());
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    this.setT = o.setTimeout ?? setTimeout;
    this.clearT = o.clearTimeout ?? clearTimeout;
    /** This Mac's runner as the local server lists it (RunnerInfo), or undefined when it isn't connected */
    this.runner = undefined;
    /** whether `runner` was ever heard (before that, "not running" isn't known) */
    this.heard = false;
    this.busy = false;
    /** { message, tokens?, retry? }: the last refusal, shown until something works */
    this.problem = undefined;
    this.chain = Promise.resolve();
    this.timers = new Map();
    this.retryMs = undefined;
    /** the sign-in the last ensure ran for (login, web app, state): a change runs it again */
    this.key = undefined;
    this.stopped = false;
    this.last = undefined;
  }

  // ---- what the page sees ---------------------------------------------------------------

  /** The saved part (foliation-state.json `mac`): {want?, token?, runnerId?, orphans?}. No secret. */
  saved() {
    const m = readJson(this.f.files.state)?.mac;
    return m && typeof m === 'object' ? m : {};
  }

  save(patch) {
    const next = { ...this.saved(), ...patch };
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
    this.f.saveState({ mac: next });
  }

  /** The web app signed in to now ("org/slug"), or undefined. */
  appKey() {
    const a = this.f.rec?.app;
    return a ? `${a.org}/${a.slug}` : undefined;
  }

  /**
   * The person's pick (true, false) for the web app signed in to now; undefined: not picked yet. A pick
   * is for the web app it was made with (`wantApp`): signed in to another one, it is asked again.
   */
  picked() {
    const s = this.saved();
    if (s.want !== true && s.want !== false) return undefined;
    const app = this.appKey();
    if (s.wantApp && app && s.wantApp !== app) return undefined;
    return s.want;
  }

  /**
   * On once the person picked it (the checklist, or the toggle). Not picked yet: off, unless this Mac
   * already holds a token for this web app (kept as it is: an older build put it on). A lost request's
   * pending entry alone never counts: it is only looked for and revoked.
   */
  want() {
    const p = this.picked();
    return p === true || (p === undefined && this.holds());
  }

  /** Whether the person hasn't picked yet (the checklist after sign-in, or the toggle). */
  undecided() {
    return this.picked() === undefined && !this.holds();
  }

  /** A token of this web app's (any, signed out) with the runner's file: this Mac is on that web app. */
  holds() {
    const t = this.saved().token;
    const app = this.appKey();
    return !!t && !!this.readFile() && (!app || `${t.org}/${t.slug}` === app);
  }

  /** The runner's file, when it is there and one of ours (else undefined). */
  readFile() {
    const j = readJson(this.file);
    return j && typeof j === 'object' && j.kind === 'cloud' && typeof j.token === 'string' && typeof j.url === 'string' ? j : undefined;
  }

  /** Whether This Mac is on the web app (its runner has the file). */
  onWeb() {
    return !!this.readFile();
  }

  /** This Mac's id on the web app, for the bridge to hide (cloud.json `macRunnerId`): the last one it had. */
  cloudRunnerId() {
    const id = this.saved().token?.name ?? this.saved().runnerId;
    return typeof id === 'string' && id.startsWith(PREFIX) && TOKEN_NAME.test(id) ? id : undefined;
  }

  /** The runner's view of the web app upstream: its hello's `upstreams` entry with our label. */
  upstream(label) {
    const list = Array.isArray(this.runner?.upstreams) ? this.runner.upstreams : [];
    return list.find((u) => u && u.kind === 'cloud' && u.label === label);
  }

  /**
   * What the page shows (status().mac):
   *   want      the toggle
   *   undecided not picked yet (signed in, the checklist not confirmed): off until the person picks
   *   state     off | working | waitingRestart | runnerOff | connecting | connected | revoked | problem
   *   onWeb     the runner has the file (the Mac is, or is about to be, on the web app)
   *   runnerId, name, host, expiresAt   while there is a token
   *   message, tokens   a refusal (tokens: the web app's token names, when it has too many)
   *   unrevoked  tokens of this Mac's that couldn't be revoked yet (their names)
   */
  status() {
    const s = this.saved();
    const file = this.readFile();
    const t = s.token;
    // busy: a request is under way (the toggle waits); otherwise it can always be changed.
    const out = { want: this.want(), onWeb: !!file, state: 'off', busy: this.busy };
    // Not picked yet: the checklist after sign-in (or the toggle) decides; nothing joins before.
    if (this.undecided()) out.undecided = true;
    if (file) {
      out.runnerId = file.runnerId ?? null;
      out.name = file.name ?? this.name;
      out.host = hostOf(file.url);
      if (t?.expiresAt) out.expiresAt = t.expiresAt;
    } else {
      out.name = this.name;
    }
    const orphans = Array.isArray(s.orphans) ? s.orphans : [];
    if (orphans.length) out.unrevoked = orphans.map((x) => x.name).filter((n) => typeof n === 'string');
    if (Array.isArray(s.abandoned) && s.abandoned.length) out.abandoned = s.abandoned.filter((n) => typeof n === 'string');
    if (this.problem) {
      out.message = this.problem.message;
      if (this.problem.tokens) out.tokens = this.problem.tokens;
    }
    const signedIn = !!this.f.rec?.app && this.f.state !== 'needsApp';
    if (this.busy) out.state = 'working';
    else if (!file) out.state = this.problem && !this.problem.transient ? 'problem' : out.want && signedIn ? 'working' : 'off';
    else if (this.heard && !this.runner) out.state = 'runnerOff';
    else if (!this.runner) out.state = 'connecting';
    else {
      const u = this.upstream(file.label);
      const fresh = t?.issuedAt && this.now() - t.issuedAt < FRESH_MS;
      if (!u) out.state = this.o.runnerUpstreams && !this.o.runnerUpstreams() ? 'waitingRestart' : 'connecting';
      else if ((u.error === 'token_revoked' && !fresh) || (t && this.dead === t.id)) out.state = 'revoked';
      else out.state = u.connected ? 'connected' : 'connecting';
    }
    // A refusal while on the web app (a rotation Foliation refused): said, the link state kept otherwise.
    if (file && this.problem && !this.problem.transient && out.state !== 'revoked') out.state = 'problem';
    return out;
  }

  changed() {
    const s = JSON.stringify(this.status());
    if (s === this.last) return;
    this.last = s;
    this.emit('changed');
  }

  /** This Mac's runner, from the app client (`runner` event): its hello's `upstreams` say how the web app link is. */
  runnerInfo(info) {
    this.heard = true;
    this.runner = info || undefined;
    const file = this.readFile();
    const u = file && this.upstream(file.label);
    // Down with no word why: is the token still live? (Revoked while the runner was away.)
    if (u && !u.connected && !u.error) {
      if (!this.timers.has('dead')) this.after('dead', this.o.deadCheckMs ?? DEAD_CHECK_MS, () => void this.run(() => this.checkAlive()).catch(() => {}));
    } else {
      const t = this.timers.get('dead');
      if (t) this.clearT(t);
      this.timers.delete('dead');
    }
    this.changed();
  }

  /** Whether this Mac's token is still live in Foliation; one that isn't shows as revoked (Reconnect). */
  async checkAlive() {
    const t = this.saved().token;
    const file = this.readFile();
    const u = file && this.upstream(file.label);
    if (!t || !file || !this.f.rec?.app || !u || u.connected || u.error) return;
    const again = () => this.after('dead', DEAD_CHECK_EVERY_MS, () => void this.run(() => this.checkAlive()).catch(() => {}));
    if (this.lastCheck?.id === t.id && this.now() - this.lastCheck.at < DEAD_CHECK_EVERY_MS) return again();
    const alive = await this.live(t);
    // Asked again later while the link stays down (and when Foliation couldn't tell).
    if (alive !== undefined) this.lastCheck = { id: t.id, at: this.now() };
    if (alive !== false) return again();
    {
      this.log(`mac-web: ${t.name} isn't live in Foliation any more (revoked there)`);
      this.dead = t.id;
      this.changed();
    }
  }

  /** Whether Foliation lists token `t` as live; undefined when it can't tell. */
  async live(t) {
    let r;
    try {
      r = await this.call('GET', `/orgs/${t.org}/apps/${t.slug}/service-tokens`);
    } catch (e) {
      if (e instanceof Ended) throw e;
      return undefined;
    }
    if (r.status !== 200 || !Array.isArray(r.json)) return undefined;
    const x = r.json.find((y) => y && y.id === t.id);
    return !!x && (!x.status || x.status === 'live' || x.status === 'suspended');
  }

  // ---- launch, timers -------------------------------------------------------------------

  start() {
    this.stopped = false;
    // The rotation check, twice a day (a token runs out only after 335 days of not being rotated).
    this.every();
    this.loginChanged();
  }

  every() {
    this.after('check', this.o.checkEveryMs ?? 12 * 3_600_000, () => {
      this.every();
      this.kick();
    });
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers.values()) this.clearT(t);
    this.timers.clear();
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

  /** The Foliation sign-in changed (its 'changed' event): ensure again when the login, web app or state did. */
  loginChanged() {
    const rec = this.f.rec;
    const key = rec ? `${rec.loginId}|${rec.app ? `${rec.app.org}/${rec.app.slug}` : ''}|${this.f.state}` : `none|${this.f.state}`;
    if (key === this.key) return void this.changed();
    this.key = key;
    this.kick();
  }

  /** Runs ensure (one at a time); never throws. */
  kick() {
    return this.run(() => this.ensure()).catch(() => {});
  }

  /** After sleep: the rotation check, and anything that waited. */
  wake() {
    this.kick();
  }

  /** One operation at a time, in order (a toggle during a mint waits for it). */
  run(fn) {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => {});
    return p;
  }

  /** Requests to Foliation under way: the page says "working" meanwhile. */
  async work(fn) {
    this.busy = true;
    this.changed();
    try {
      return await fn();
    } finally {
      this.busy = false;
      this.changed();
    }
  }

  // ---- the page's actions ---------------------------------------------------------------

  /** The toggle. Off: the file goes, then the token is revoked. On: a token and the file. */
  async setWant(on) {
    if (on && !this.f.rec?.app) throw new Error('Sign in to Foliation first.');
    // The pick is for this web app (signed out, turning it off holds for any).
    this.save({ want: !!on, wantApp: this.appKey() });
    this.problem = undefined;
    this.retryMs = undefined;
    if (!on) return this.run(() => this.takeOff('turned off'));
    return this.run(() => this.ensure({ throwRefusal: true }));
  }

  /** "Reconnect" (the token was revoked) and "Try again" (a refusal): a new token now. */
  async retry() {
    this.problem = undefined;
    this.retryMs = undefined;
    const file = this.readFile();
    const u = file && this.upstream(file.label);
    const revoked = u?.error === 'token_revoked' || (!!this.dead && this.dead === this.saved().token?.id);
    return this.run(() => this.ensure({ renew: revoked, throwRefusal: true }));
  }

  /**
   * "Take this Mac off the web app" while signed out: the file goes; the token is revoked when it can
   * be. The toggle is off from then on (a later sign-in doesn't put the Mac back on its own).
   */
  takeOffNow() {
    this.save({ want: false, wantApp: undefined });
    return this.run(() => this.takeOff('taken off'));
  }

  /**
   * Sign out: with `takeOff` (the default) the Mac leaves the web app and its token is revoked first
   * (that needs the login), then the login is signed out (foliation.cjs). Unticked, the Mac stays.
   */
  async signOut({ takeOff = true } = {}) {
    this.cancelTimers();
    // In line behind whatever is under way (a mint finishes first, then is taken off), and the login
    // is signed out before anything queued after this runs.
    return this.run(async () => {
      if (takeOff && (this.onWeb() || this.saved().token || this.saved().pending)) await this.takeOff('sign out').catch((e) => this.log(`mac-web: taking this Mac off the web app at sign out: ${e.message}`));
      // Taken off (or never on): the next sign-in's checklist asks again; nothing joins before.
      if (takeOff) this.save({ want: undefined, wantApp: undefined });
      await this.f.signOut();
    });
  }

  cancelTimers() {
    for (const n of ['retry']) {
      const t = this.timers.get(n);
      if (t) this.clearT(t);
      this.timers.delete(n);
    }
  }

  // ---- the work ---------------------------------------------------------------------------

  /** Signed in with a web app: whatever makes the Mac's state match the toggle. */
  async ensure({ renew = false, throwRefusal = false } = {}) {
    const f = this.f;
    if (this.stopped || !f.rec?.app || f.state === 'needsApp' || f.state === 'signingIn') return;
    const app = f.rec.app;
    const baseUrl = f.rec.baseUrl;
    // The web app's address, from the same sign-in as `app` (a chooseApp meanwhile can't mix them).
    const url = f.appUrl();
    // A create or rotate still saved as pending: its answer was lost (nothing runs beside this).
    if (this.saved().pending) this.lostPending = this.saved().pending;
    try {
      await this.revokeOrphans(app);
      if (!this.want()) {
        if (this.onWeb() || this.saved().token || this.saved().pending) await this.takeOff('off');
        this.ok();
        return;
      }
      if (!url) throw new Refused("The web app's address can't be used.");
      const label = hostOf(url);
      const s = this.saved();
      const file = this.readFile();
      let t = s.token;
      // The file holds that token (its hash; a rotation keeps the name, so the name alone can't tell).
      const same = t && file && t.org === app.org && t.slug === app.slug && (!t.baseUrl || t.baseUrl === baseUrl) && file.runnerId === t.name && (!t.hash || tokenId(file.token) === t.hash);
      if (same && !renew) {
        if (t.expiresAt - this.now() < ROTATE_BEFORE_MS) await this.work(() => this.rotate(t, { url, label }));
        else if (file.url !== url || file.label !== label || file.name !== this.name) this.writeFile({ ...file, url, label, name: this.name });
        this.ok();
        return;
      }
      // A token of ours without its file (a crash between the two, the file removed), another web
      // app's, or one the person asked to replace: revoked (now, or later), then a new one.
      await this.work(async () => {
        if (t) {
          this.orphan(t);
          this.save({ token: undefined });
          await this.revokeOrphans(app);
        }
        // A file without a token of ours (written by something else) is replaced.
        await this.mint(app, { url, label });
      });
      this.ok();
    } catch (e) {
      this.failed(e, throwRefusal);
    }
  }

  ok() {
    this.retryMs = undefined;
    this.problem = undefined;
    const t = this.timers.get('retry');
    if (t) this.clearT(t);
    this.timers.delete('retry');
    this.changed();
  }

  failed(e, throwRefusal) {
    if (e instanceof Ended || !this.f.rec) return;
    if (e instanceof Refused) {
      this.problem = { message: e.message, ...(e.tokens ? { tokens: e.tokens } : {}) };
      this.log(`mac-web: ${e.message}`);
      this.changed();
      if (throwRefusal) throw e;
      return;
    }
    // Foliation unreachable (or 5xx, 429): again later, 5 s doubling to 10 min, never in a tight loop.
    const base = this.o.retryMinMs ?? 5000;
    this.retryMs = Math.min(Math.max(e.waitMs ?? 0, this.retryMs ? this.retryMs * 2 : base), this.o.retryMaxMs ?? 10 * 60_000);
    this.problem = { message: `${e instanceof Transient ? e.message : "Foliation didn't answer"}. Trying again.`, transient: true };
    this.log(`mac-web: ${e.message}; trying again in ${Math.round(this.retryMs / 1000)} s`);
    this.after('retry', this.retryMs, () => this.kick());
    this.changed();
  }

  /** The service token and the file: `runner-mac-<slug>` (the name it had before first), else `-2`, `-3`, …. */
  async mint(app, { url, label }) {
    const prev = this.saved().runnerId;
    const names = [...new Set([...(typeof prev === 'string' && prev.startsWith(PREFIX) && TOKEN_NAME.test(prev) ? [prev] : []), ...Array.from({ length: MAX_TRIES }, (_, i) => tokenName(this.slug, i + 1))])];
    const recovered = new Set();
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      this.log(`mac-web: making the web app token ${name}`);
      this.save({ pending: this.pendingFor(app, name) });
      const r = await this.call('POST', `/orgs/${app.org}/apps/${app.slug}/service-tokens`, { body: { name, role: 'editor', expires_in_days: LIFETIME_DAYS } });
      if (r.status === 201) return this.took(app, r, { url, label });
      if (r.status === 409 && r.code === 'name_taken') {
        // This Mac's own, made by a request whose answer was lost: revoked, and the name tried again.
        if (!recovered.has(name) && (await this.recover(app, name))) {
          recovered.add(name);
          i--;
          continue;
        }
        this.log(`mac-web: ${name} is taken in ${app.org}/${app.slug}`);
        continue;
      }
      this.save({ pending: undefined });
      if (r.status === 409 && r.code === 'limit_service_tokens') throw await this.limit(app);
      throw this.refusal(app, r);
    }
    this.save({ pending: undefined });
    throw new Refused(`${app.org}/${app.slug} already has runner tokens named ${tokenName(this.slug)} to ${tokenName(this.slug, MAX_TRIES)}. Revoke the ones no computer uses in Foliation (the web app's settings, Service tokens), then Try again.`);
  }

  /**
   * `name_taken` for a name a lost request of this Mac's was making (saved as pending, the previous
   * attempt; only the last attempt can be lost, the earlier ones were answered): the web app's token of
   * that name made within 5 minutes of it is taken for this Mac's, revoked; true when one was. A token
   * of that name made at another time keeps its name (another computer's would have to share this
   * Mac's LocalHostName and be made in the same minutes to be mistaken for it).
   */
  async recover(app, name) {
    // Only a lost earlier request: this attempt's name_taken means the token was there before it.
    const cand = [this.lostPending].filter((x) => x && x.name === name && x.org === app.org && x.slug === app.slug && Number.isFinite(x.at));
    if (!cand.length) return false;
    const r = await this.call('GET', `/orgs/${app.org}/apps/${app.slug}/service-tokens`);
    if (r.status !== 200 || !Array.isArray(r.json)) return false;
    // created_at is Foliation's clock: compared in this Mac's (its Date header says how far apart they are).
    const skew = r.serverNow !== undefined ? r.serverNow - this.now() : 0;
    const mine = r.json.find((x) => x && x.name === name && (!x.status || x.status === 'live' || x.status === 'expired') && typeof x.id === 'string' && cand.some((c) => Math.abs(ms(x.created_at) - skew - c.at) <= PENDING_WINDOW_MS));
    if (!mine) return false;
    const d = await this.call('DELETE', `/orgs/${app.org}/apps/${app.slug}/service-tokens/${encodeURIComponent(mine.id)}`);
    if (d.status !== 204 && d.status !== 200 && d.status !== 404) return false;
    this.log(`mac-web: revoked ${name}, made by a request of this Mac's whose answer was lost`);
    this.lostPending = undefined;
    return true;
  }

  /** A request about to be made, as pending: a lost earlier one for the same name keeps its time (the token, if any, was made then). */
  pendingFor(app, name) {
    const lost = this.lostPending;
    const at = lost && lost.name === name && lost.org === app.org && lost.slug === app.slug && Number.isFinite(lost.at) ? lost.at : this.now();
    return { name, org: app.org, slug: app.slug, at };
  }

  /** 30 days before it runs out: Foliation's rotate (same name, no gap), else revoke and create. */
  async rotate(t, where) {
    const app = { org: t.org, slug: t.slug };
    this.log(`mac-web: rotating the web app token ${t.name}`);
    this.save({ pending: this.pendingFor(app, t.name) });
    const r = await this.call('POST', `/orgs/${t.org}/apps/${t.slug}/service-tokens/${encodeURIComponent(t.id)}/rotate`, { body: { expires_in_days: LIFETIME_DAYS } });
    if (r.status === 201) return this.took(app, r, where);
    this.save({ pending: undefined });
    if (r.status === 404 || r.status === 405) {
      // Revoked elsewhere (not by a lost rotate of this Mac's): shown as revoked, replaced only on
      // the person's Reconnect.
      const ownLostRotate = this.lostPending?.name === t.name && this.lostPending.org === t.org && this.lostPending.slug === t.slug;
      const alive = ownLostRotate ? true : await this.live(t);
      if (alive === undefined) throw new Transient("Foliation couldn't say whether this Mac's token is still live");
      if (!alive) {
        this.log(`mac-web: ${t.name} was revoked in Foliation; not replaced without the person`);
        this.dead = t.id;
        return;
      }
      // A Foliation without rotate (the token still live), or this Mac's own lost rotate: a new one,
      // under the same name when it's free.
      this.orphan(t);
      this.save({ token: undefined });
      await this.revokeOrphans(app);
      return this.mint(app, where);
    }
    if (r.status === 409 && r.code === 'limit_service_tokens') throw await this.limit(app);
    throw this.refusal(app, r);
  }

  /** A created or rotated token: saved (no secret), then the runner's file, then the bridge's cloud.json. */
  took(app, r, { url, label }) {
    const j = r.json ?? {};
    const expiresAt = ms(j.expires_at);
    if (!SERVICE_TOKEN.test(j.token ?? '') || typeof j.id !== 'string' || !j.id || !TOKEN_NAME.test(j.name ?? '') || !j.name.startsWith(PREFIX)) throw new Transient('Foliation answered the runner token request with something that is not a token');
    const token = { id: j.id, name: j.name, org: app.org, slug: app.slug, baseUrl: this.f.rec?.baseUrl, issuedAt: this.now(), expiresAt: Number.isFinite(expiresAt) ? expiresAt : this.now() + LIFETIME_DAYS * DAY, hash: tokenId(j.token) };
    // Saved first: a crash before the file is written leaves an id to revoke (the hash tells the file
    // doesn't hold it), never a token nobody knows.
    this.save({ token, runnerId: j.name, pending: undefined });
    this.lostPending = undefined;
    this.dead = undefined;
    // The web app changed while this was asked (another sign-in): not written under its address.
    if (this.f.rec?.app?.org !== app.org || this.f.rec?.app?.slug !== app.slug) throw new Transient('the web app changed meanwhile');
    try {
      this.writeFile({ url, token: j.token, kind: 'cloud', label, runnerId: j.name, name: this.name });
    } catch (e) {
      // Not Foliation's fault, and trying again on a timer would only make tokens: said, the person retries.
      throw new Refused(`Tether couldn't write this Mac's web app file (${e.code ?? e.message}).`);
    }
    this.log(`mac-web: this Mac is on ${label} as ${j.name}`);
    this.f.rewriteCloud?.();
  }

  writeFile(v) {
    privateDir(this.dir);
    writePrivateJson(this.file, { url: v.url, token: v.token, kind: 'cloud', label: v.label, runnerId: v.runnerId, name: v.name });
  }

  /** Off the web app: the file first (the runner leaves within 5 s), then the token revoked when it can be. */
  async takeOff(why) {
    const t = this.saved().token;
    if (t) {
      this.orphan(t);
      this.save({ token: undefined });
    }
    fs.rmSync(this.file, { force: true });
    this.log(`mac-web: this Mac left the web app (${why})`);
    this.f.rewriteCloud?.();
    this.changed();
    if (!this.f.rec) return;
    // A create whose answer was lost: its token is found by name and time, and revoked too.
    const p = this.saved().pending;
    if (p) {
      this.lostPending = p;
      let found = null;
      try {
        found = await this.recover(p, p.name);
      } catch (e) {
        if (e instanceof Ended) throw e;
        // Looked for again (with backoff) until Foliation answers: its secret is nobody's.
        this.log(`mac-web: the lost token is looked for later (${e.message})`);
        this.failed(e);
      }
      if (found !== null) this.save({ pending: undefined });
    }
    if (!this.saved().orphans?.length) return;
    await this.work(() => this.revokeOrphans(this.f.rec?.app)).catch((e) => this.log(`mac-web: revoking later (${e.message})`));
  }

  orphan(t) {
    const list = Array.isArray(this.saved().orphans) ? this.saved().orphans : [];
    if (!list.some((x) => x.id === t.id)) this.save({ orphans: [...list, { id: t.id, name: t.name, org: t.org, slug: t.slug }] });
  }

  /**
   * This Mac's earlier tokens that couldn't be revoked yet: revoked now (204, and 404 = already gone).
   * Another web app's are tried too; a sign-in that may not touch them (403) leaves them for Foliation.
   */
  async revokeOrphans(app) {
    for (const x of [...(this.saved().orphans ?? [])]) {
      if (!x || typeof x.id !== 'string') continue;
      if (!this.f.rec) return;
      if ((x.org !== app?.org || x.slug !== app?.slug) && this.f.rec.grant) {
        // This sign-in is for one web app only: that token is left to the person (the page names it).
        this.log(`mac-web: ${x.name} in ${x.org}/${x.slug} can't be revoked with this sign-in`);
        const abandoned = Array.isArray(this.saved().abandoned) ? this.saved().abandoned : [];
        this.save({ orphans: (this.saved().orphans ?? []).filter((y) => y.id !== x.id), abandoned: [...new Set([...abandoned, `${x.name} (${x.org}/${x.slug})`])] });
        continue;
      }
      // Transient answers throw (kept for later); any other answer settles it.
      const r = await this.call('DELETE', `/orgs/${x.org}/apps/${x.slug}/service-tokens/${encodeURIComponent(x.id)}`);
      if (r.status === 204 || r.status === 200 || r.status === 404) this.log(`mac-web: revoked ${x.name} (${r.status})`);
      else this.log(`mac-web: Foliation wouldn't revoke ${x.name} in ${x.org}/${x.slug} (${r.code ?? r.status}): left there`);
      this.save({ orphans: (this.saved().orphans ?? []).filter((y) => y.id !== x.id) });
      this.changed();
    }
  }

  /** A Foliation request with the login (refreshed when due); network errors and 5xx/429 are Transient. */
  async call(method, path, opts) {
    let r;
    try {
      r = await this.f.authed(method, path, opts);
    } catch (e) {
      if (e instanceof Ended) throw e;
      throw new Transient(e?.name === 'TypeError' || e?.name === 'AbortError' || e?.name === 'TimeoutError' ? "Foliation didn't answer" : (e?.message ?? String(e)));
    }
    if (r.status >= 500) throw new Transient(`Foliation answered ${r.status}`);
    if (r.status === 429) throw new Transient('Foliation asked Tether to slow down', r.retryAfterMs ?? 60_000);
    return r;
  }

  refusal(app, r) {
    const name = `${app.org}/${app.slug}`;
    switch (r.code) {
      case 'forbidden':
      case 'role_exceeds_yours':
        return new Refused(`Only an owner of ${name} can put a computer on it.`);
      case 'service_tokens_disabled':
        return new Refused(`Service tokens are turned off for ${app.org}. An admin of ${app.org} can allow them in Foliation.`);
      case 'token_scope':
        return new Refused(`This sign-in may not make runner tokens for ${name}.`);
    }
    if (r.status === 404) return new Refused(`Foliation has no web app ${name} that your account can open.`);
    return new Refused(r.message ? `Foliation: ${String(r.message).slice(0, 200)}` : `Foliation answered ${r.status}.`);
  }

  /** 409 limit_service_tokens: the web app's live tokens, by name, for the page. */
  async limit(app) {
    let tokens = [];
    try {
      const r = await this.call('GET', `/orgs/${app.org}/apps/${app.slug}/service-tokens`);
      if (r.status === 200 && Array.isArray(r.json)) tokens = r.json.filter((x) => x && typeof x.name === 'string' && (!x.status || x.status === 'live')).map((x) => x.name).slice(0, 40);
    } catch {}
    const only = this.f.rec?.grant ? ' (this sign-in sees only runner tokens)' : '';
    return new Refused(`${app.org}/${app.slug} already has the most service tokens Foliation allows (20)${only}. Revoke one that no computer uses (the web app's settings in Foliation, Service tokens), then Try again.`, { tokens });
  }
}

module.exports = { MacOnWeb, macSlug, tokenName, localHostName, PREFIX, ROTATE_BEFORE_MS, LIFETIME_DAYS, Transient, Refused, TOKEN_NAME };
