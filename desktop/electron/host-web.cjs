// Web app tokens for hosts this app set up itself (own mode), moved to Foliation
// (docs/notes/foliation-signin.md §5, row "Own mode, no other runner"; PR T6). hosts.cjs moveOwn asks
// for a Foliation service token named exactly after the host's runner id (`runner-<host>`), so the web
// app sees the same id as this Mac does and nothing has to be merged. The secret goes straight into the
// host's ~/.tether/config/upstreams.d/cloud.json (on stdin, host-scripts.cjs cloudUpstreamScript); this
// Mac keeps only its id, name, web app and expiry, in hosts.json (`web`).
//
// - Never a `runner-mac-…` name (through a cloud web app that prefix is the person's Mac, T8), and
//   only names Foliation takes (`^[a-z0-9][a-z0-9-]{0,39}$`): hosts.cjs gives a host with such an id a
//   new one first.
// - The request is saved as pending (name, web app, time) in foliation-state.json `hostTokens` before
//   it is sent. If its answer is lost, the token Foliation made is found again by that name and its
//   creation time and revoked, and the name is tried once more. 409 name_taken otherwise: someone
//   else's token has that name (another computer's Tether moved this host, or a token made by hand):
//   said, never replaced, since the id must be exactly the runner's.
// - Revoked when the host leaves the web app or is removed. One that can't be revoked yet (Foliation
//   unreachable, signed out) is remembered (`hostTokens.orphans`) and revoked at the next chance.

const { Ended } = require('./foliation.cjs');
const { readJson } = require('./secrets.cjs');
const { Refused, Transient, TOKEN_NAME, LIFETIME_DAYS, PREFIX: MAC_PREFIX } = require('./mac-web.cjs');

const DAY = 86_400_000;
const SERVICE_TOKEN = /^fol_svc_[A-Za-z0-9_-]{16,256}$/;
/** A lost request's token is found again by its name and a creation time this close to it. */
const PENDING_WINDOW_MS = 5 * 60_000;

/** Whether a host's runner id can be its web app token's name: Foliation's names, never the Mac's prefix. */
const webTokenName = (id) => typeof id === 'string' && TOKEN_NAME.test(id) && id.startsWith('runner-') && id !== 'runner-local' && id !== MAC_PREFIX.slice(0, -1) && !id.startsWith(MAC_PREFIX);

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

class HostWebTokens {
  /** @param {{ foliation: import('./foliation.cjs').Foliation, now?: () => number, log?: (l: string) => void }} o */
  constructor(o) {
    this.f = o.foliation;
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    /** names whose create is under way now: retry() never takes their pending entry for a lost one */
    this.inflight = new Set();
  }

  /** Signed in with a web app chosen. */
  signedIn() {
    return !!this.f.rec?.app && this.f.state !== 'needsApp' && this.f.state !== 'signingIn';
  }

  /** The web app a host's runner would dial: {app: {org, slug}, url, label} (label: its host, which the runner's hello repeats). */
  where() {
    if (!this.signedIn()) throw new Refused('Sign in to Foliation first (Settings → Foliation).');
    const url = this.f.appUrl();
    const label = url ? hostOf(url) : '';
    if (!url || !label) throw new Refused("The web app's address can't be used.");
    return { app: { org: this.f.rec.app.org, slug: this.f.rec.app.slug }, url, label, baseUrl: this.f.rec.baseUrl };
  }

  saved() {
    const s = this.f.files?.state ? readJson(this.f.files.state)?.hostTokens : undefined;
    return s && typeof s === 'object' ? s : {};
  }

  save(patch) {
    const next = { ...this.saved(), ...patch };
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
    this.f.saveState({ hostTokens: next });
  }

  pending() {
    return Array.isArray(this.saved().pending) ? this.saved().pending : [];
  }

  /**
   * A new service token named `name` (the host's runner id) for the web app signed in to: {id, name,
   * org, slug, baseUrl, expiresAt, token}. The secret is only in the answer: the caller puts it on the
   * host and keeps the rest.
   */
  async mint(name) {
    if (!webTokenName(name)) throw new Refused(`${name} can't be a web app runner's name.`);
    const { app } = this.where();
    if (this.inflight.has(name)) throw new Refused(`A token named ${name} is being made already.`);
    this.inflight.add(name);
    try {
      return await this.create(app, name);
    } finally {
      this.inflight.delete(name);
    }
  }

  async create(app, name) {
    let lost = this.pending().find((p) => p && p.name === name && p.org === app.org && p.slug === app.slug && Number.isFinite(p.at));
    let recovered = false;
    for (;;) {
      this.save({ pending: [...this.pending().filter((p) => p?.name !== name), { name, org: app.org, slug: app.slug, at: lost?.at ?? this.now() }] });
      this.log(`host-web: making the web app token ${name}`);
      const r = await this.call('POST', `/orgs/${app.org}/apps/${app.slug}/service-tokens`, { body: { name, role: 'editor', expires_in_days: LIFETIME_DAYS } });
      if (r.status === 201) return this.took(app, name, r);
      this.dropPending(name);
      if (r.status === 409 && r.code === 'name_taken') {
        // A token of this name made by a request of this Mac's whose answer was lost: revoked, tried once more.
        if (!recovered && lost && (await this.recover(app, lost))) {
          recovered = true;
          lost = undefined;
          continue;
        }
        throw new Refused(`${app.org}/${app.slug} already has a runner token named ${name} that this Mac didn't make (another computer's Tether may have moved this host, or it was made by hand). If no computer uses it, revoke it in Foliation (the web app's settings, Service tokens), then try again.`, { code: 'name_taken' });
      }
      if (r.status === 409 && r.code === 'limit_service_tokens') throw await this.limit(app);
      throw this.refusal(app, r);
    }
  }

  took(app, name, r) {
    const j = r.json ?? {};
    if (!SERVICE_TOKEN.test(j.token ?? '') || typeof j.id !== 'string' || !j.id || j.name !== name) {
      // A token may have been made: revoked later by its id when there is one, else found by its name
      // and time (the pending entry stays for retry()).
      if (typeof j.id === 'string' && j.id) {
        this.dropPending(name);
        this.orphan({ id: j.id, name, org: app.org, slug: app.slug, baseUrl: this.f.rec?.baseUrl });
      }
      throw new Transient('Foliation answered the runner token request with something that is not a token');
    }
    const expiresAt = ms(j.expires_at);
    this.dropPending(name);
    return { id: j.id, name, org: app.org, slug: app.slug, baseUrl: this.f.rec?.baseUrl, issuedAt: this.now(), expiresAt: Number.isFinite(expiresAt) ? expiresAt : this.now() + LIFETIME_DAYS * DAY, token: j.token };
  }

  dropPending(name) {
    const left = this.pending().filter((p) => p?.name !== name);
    this.save({ pending: left.length ? left : undefined });
  }

  /** A lost request's token (its name, made within 5 minutes of it): revoked; true when one was. */
  async recover(app, lost) {
    this.listed = false;
    const r = await this.call('GET', `/orgs/${app.org}/apps/${app.slug}/service-tokens`);
    if (r.status !== 200 || !Array.isArray(r.json)) return false;
    this.listed = true;
    const skew = r.serverNow !== undefined ? r.serverNow - this.now() : 0;
    // Foliation lists revoked tokens for 30 days too (status "revoked"): only one still standing is taken.
    const mine = r.json.find((x) => x && x.name === lost.name && typeof x.id === 'string' && x.status !== 'revoked' && Math.abs(ms(x.created_at) - skew - lost.at) <= PENDING_WINDOW_MS);
    if (!mine) return false;
    const d = await this.call('DELETE', `/orgs/${app.org}/apps/${app.slug}/service-tokens/${encodeURIComponent(mine.id)}`);
    if (d.status !== 204 && d.status !== 200 && d.status !== 404) return false;
    this.log(`host-web: revoked ${lost.name}, made by a request of this Mac's whose answer was lost`);
    return true;
  }

  /**
   * Revokes a host's token ({id, name, org, slug}). Resolves true when it is gone (204, or 404: already
   * gone); false when it couldn't be revoked now (remembered and tried again later). Throws nothing.
   */
  async revoke(t) {
    if (!t || typeof t.id !== 'string') return true;
    try {
      if (!this.f.rec) throw new Transient('signed out');
      // Another Foliation's token (signed in elsewhere since): its 404 here would prove nothing.
      if (t.baseUrl && this.f.rec.baseUrl && t.baseUrl !== this.f.rec.baseUrl) throw new Transient('signed in to another Foliation');
      const r = await this.call('DELETE', `/orgs/${t.org}/apps/${t.slug}/service-tokens/${encodeURIComponent(t.id)}`);
      if (r.status === 204 || r.status === 200 || r.status === 404) {
        this.log(`host-web: revoked ${t.name} (${r.status})`);
        this.forget(t.id);
        return true;
      }
      // A refusal (not an owner any more, another web app's with a scoped sign-in): left to the person.
      this.log(`host-web: Foliation wouldn't revoke ${t.name} in ${t.org}/${t.slug} (${r.code ?? r.status})`);
      this.abandon(t);
      return false;
    } catch (e) {
      this.log(`host-web: revoking ${t.name} later (${e.message})`);
    }
    this.orphan(t);
    return false;
  }

  orphan(t) {
    const orphans = Array.isArray(this.saved().orphans) ? this.saved().orphans : [];
    if (!orphans.some((x) => x.id === t.id)) this.save({ orphans: [...orphans, { id: t.id, name: t.name, org: t.org, slug: t.slug, ...(t.baseUrl ? { baseUrl: t.baseUrl } : {}) }] });
  }

  /** A token Foliation won't revoke for this sign-in: left to the person, and named on the page. */
  abandon(t) {
    this.forget(t.id);
    const list = Array.isArray(this.saved().abandoned) ? this.saved().abandoned : [];
    const label = `${t.name} (${t.org}/${t.slug})`;
    if (!list.includes(label)) this.save({ abandoned: [...list, label].slice(-20) });
  }

  forget(id) {
    const orphans = (Array.isArray(this.saved().orphans) ? this.saved().orphans : []).filter((x) => x.id !== id);
    this.save({ orphans: orphans.length ? orphans : undefined });
  }

  /** The names of hosts' tokens that are still to be revoked. */
  unrevoked() {
    return (Array.isArray(this.saved().orphans) ? this.saved().orphans : []).map((x) => x?.name).filter((n) => typeof n === 'string');
  }

  /** What the page says about hosts' tokens: still to be revoked (tried again at sign-in), and left to the person. */
  status() {
    const abandoned = Array.isArray(this.saved().abandoned) ? this.saved().abandoned.filter((x) => typeof x === 'string') : [];
    return { unrevoked: this.unrevoked(), abandoned };
  }

  /** Tokens that couldn't be revoked before, and lost requests' tokens: revoked now when signed in. Throws nothing. */
  async retry() {
    if (!this.signedIn()) return;
    for (const x of [...(Array.isArray(this.saved().orphans) ? this.saved().orphans : [])]) {
      if (!x || typeof x.id !== 'string') continue;
      if (x.baseUrl && this.f.rec?.baseUrl && x.baseUrl !== this.f.rec.baseUrl) continue;
      try {
        const r = await this.call('DELETE', `/orgs/${x.org}/apps/${x.slug}/service-tokens/${encodeURIComponent(x.id)}`);
        if (r.status === 204 || r.status === 200 || r.status === 404) this.forget(x.id);
        else if (r.status === 403) this.abandon(x);
      } catch {
        return;
      }
    }
    for (const p of this.pending()) {
      // A create under way now isn't lost.
      if (this.inflight.has(p.name)) continue;
      // Dropped only once Foliation's list was read: a lost request's token is never just forgotten.
      try {
        const found = await this.recover({ org: p.org, slug: p.slug }, p);
        if (found || this.listed) this.dropPending(p.name);
      } catch {}
    }
  }

  async call(method, path, opts) {
    let r;
    try {
      r = await this.f.authed(method, path, opts);
    } catch (e) {
      if (e instanceof Ended) throw new Refused('Sign in to Foliation again first (Settings → Foliation).');
      throw new Transient("Foliation didn't answer");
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

  async limit(app) {
    let tokens = [];
    try {
      const r = await this.call('GET', `/orgs/${app.org}/apps/${app.slug}/service-tokens`);
      if (r.status === 200 && Array.isArray(r.json)) tokens = r.json.filter((x) => x && typeof x.name === 'string' && (!x.status || x.status === 'live')).map((x) => x.name).slice(0, 40);
    } catch {}
    return new Refused(`${app.org}/${app.slug} already has the most service tokens Foliation allows (20)${tokens.length ? `: ${tokens.join(', ')}` : ''}. Revoke one that no computer uses (the web app's settings in Foliation, Service tokens), then try again.`);
  }
}

module.exports = { HostWebTokens, webTokenName };
