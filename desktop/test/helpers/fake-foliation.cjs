// A fake Foliation control API for the Mac app's sign-in (docs/notes/foliation-signin.md §6 Tests (a)),
// loopback only, no dependencies. It follows Foliation's shipped contracts (cli.md, cli-sessions.md
// "App-scoped device grants" (F0, foliation PR #202), app-user-tokens.md, service-tokens.md) closely
// enough for desktop/electron/foliation.cjs:
//   POST /api/v1/cli/device      {grant?}: a device code (auto-approved after `approveAfter` polls, or
//                                denied / expired / left pending per `deviceMode`). The grant is checked
//                                as Foliation does: unknown fields, kind ≠ "app" or an empty client_name
//                                → 400 bad_request; a bad org/app slug → 400 invalid_slug. An app grant
//                                is approved only for an owner of an existing app (else it stays
//                                pending, as Foliation's "Cannot approve sign-in" page leaves it).
//                                `grants`: 'on' (F0), 'ignore' (a Foliation from before F0: a full login)
//   POST /api/v1/cli/token       authorization_pending, slow_down (polled faster than the interval),
//                                access_denied, expired_token, or the login (with `grant` for F0)
//   POST /api/v1/cli/refresh     rotation; a used refresh token again revokes the family, except within
//                                60 s while the pair issued for it is unused; the 90-day cap
//   DELETE /api/v1/cli/token     revokes the bearer's family
//   GET  /api/v1/me, GET /api/v1/orgs/{org}/apps, GET|PATCH /api/v1/orgs/{org}/apps/{app}
//   POST /api/v1/orgs/{org}/apps/{app}/user-token   (off/owners/editors/viewers, TTL clamp, 60/h)
//   GET|POST /api/v1/orgs/{org}/apps/{app}/service-tokens, DELETE …/{id}, POST …/{id}/rotate
//                                (service-tokens.md: role viewer|editor, name_taken and the 20 among
//                                live tokens only, revoked rows listed as status "revoked", rotate keeps
//                                the name and role and revokes the old one; service_tokens disabled;
//                                `rotate: false` is a Foliation from before rotate)
// An app_grant login may only call DELETE /cli/token and, on its own app: GET, PATCH (user_tokens only),
// POST user-token, GET|POST service-tokens, DELETE service-tokens/{id}, POST …/{id}/rotate, with
// runner-* names only (403 token_scope otherwise).
// Control API (tests and the screenshot script): GET /_fake/state, POST /_fake/set {…options},
// /_fake/approve, /_fake/revoke-family {all|family}, /_fake/revoke-uat {all}, /_fake/advance {ms},
// /_fake/svc-valid {token} → {name, app} of a live service token, /_fake/revoke-svc {name}.
//
//   const fake = await startFakeFoliation({ apps: [{ org: 'acme', slug: 'tether', url: 'http://127.0.0.1:20511' }] })
//   fake.url, fake.requests, fake.revokeFamily(), fake.uatValid(token), fake.close()
// Or as a program: node fake-foliation.cjs <port> [appUrl]

const http = require('node:http');
const { randomBytes, randomUUID } = require('node:crypto');

const rand = (prefix) => `${prefix}${randomBytes(32).toString('base64url')}`;
const DAY = 86_400_000;
const SVC_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Foliation's org and app slugs (store.ValidSlug). */
const validSlug = (s) => typeof s === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/.test(s) && !s.includes('--');
/** What an app_grant login may call on its own app (control/ci.go appGrantEndpoints). */
const GRANT_ROUTES = [/^GET $/, /^PATCH $/, /^POST \/user-token$/, /^GET \/service-tokens$/, /^POST \/service-tokens$/, /^DELETE \/service-tokens\/[^/]+$/, /^POST \/service-tokens\/[^/]+\/rotate$/];

function startFakeFoliation(opts = {}) {
  const o = {
    deviceMode: 'approve', // approve | deny | expire | pending
    approveAfter: 1,
    interval: 1,
    expiresIn: 900,
    grants: 'on', // on | ignore (a Foliation from before F0)
    deviceLabel: 'on', // on | reject (a Foliation from before CLI sessions)
    down: false, // every /api request fails (connection reset)
    status: 0, // every /api request answers this status (e.g. 503)
    accessTtl: 7 * DAY,
    refreshTtl: 7 * DAY,
    cap: 90 * DAY,
    mintLimit: 60,
    clockSkew: 0, // how far Foliation's clock (and its answers) are ahead of the Mac's
    serviceTokens: 'allowed', // allowed | disabled (the org policy)
    rotate: true, // false: a Foliation without POST …/service-tokens/{id}/rotate
    loseAnswer: 0, // the next N service token creates/rotates happen, but their answer is lost
    svcDelayMs: 0, // service token creates/rotates answer this much later
    ...opts,
  };
  let offset = 0;
  const now = () => Date.now() + offset;
  const user = o.user ?? { id: randomUUID(), email: 'gavin@example.com', name: 'Gavin' };
  const orgs = o.orgs ?? [{ slug: 'acme', name: 'Acme' }];
  const apps = new Map((o.apps ?? [{ org: 'acme', slug: 'tether' }]).map((a) => [`${a.org}/${a.slug}`, { role: 'owner', user_tokens: 'owners', user_token_max_ttl_s: 3600, name: a.slug, ...a }]));
  const devices = new Map(); // device_code → {user_code, polls, lastPoll, expiresAt, grant, approved}
  const families = new Map(); // id → {kind, app, createdAt, revoked, reason, label}
  const access = new Map(); // token → {family, expiresAt, used}
  const refresh = new Map(); // token → {family, expiresAt, consumedAt, issued: {access, refresh}}
  const uats = new Map(); // token → {family, app, expiresAt}
  const svc = new Map(); // id → {app, name, role, createdAt, expiresAt, token}: not revoked (live or expired)
  const revokedSvc = new Map(); // id → the same, with revokedAt: listed as "revoked" for 30 days, never live
  const revokeSvc = (id) => {
    const row = svc.get(id);
    svc.delete(id);
    if (row) revokedSvc.set(id, { ...row, revokedAt: now() });
  };
  const svcLive = (x) => x.expiresAt > now();
  /** A row as Foliation lists it (service-tokens.md §5): never the token. */
  const svcRow = (id, x) => ({
    id,
    name: x.name,
    role: x.role,
    created_by: { email: user.email, name: user.name },
    created_at: new Date(x.createdAt ?? 0).toISOString(),
    expires_at: new Date(x.expiresAt).toISOString(),
    last_used_at: null,
    last_ip: null,
    revoked_at: x.revokedAt ? new Date(x.revokedAt).toISOString() : null,
    revoked_reason: x.revokedAt ? 'revoked' : null,
    status: x.revokedAt ? 'revoked' : !svcLive(x) ? 'expired' : o.serviceTokens === 'disabled' ? 'suspended' : 'live',
  });
  const mints = []; // times
  const requests = [];
  const hooks = { onRequest: undefined };

  const appUrl = (a) => a.url ?? `http://${a.slug}--${a.org}.localhost`;
  const appView = (a, role) => ({ slug: a.slug, org: a.org, url: appUrl(a), owner: user, role, name: a.name, created_at: new Date(0).toISOString(), user_tokens: a.user_tokens, user_token_max_ttl_s: a.user_token_max_ttl_s });

  function issue(family) {
    const fam = families.get(family);
    const capAt = fam.createdAt + o.cap;
    const a = rand('fol_pat_');
    const r = rand('fol_rt_');
    // Only the newest access token of a family works.
    for (const [t, v] of access) if (v.family === family) access.delete(t);
    access.set(a, { family, expiresAt: Math.min(now() + o.accessTtl, capAt), used: false });
    refresh.set(r, { family, expiresAt: Math.min(now() + o.refreshTtl, capAt), consumedAt: undefined, issued: undefined });
    return { a, r };
  }
  const tokensBody = (family, a, r) => {
    const fam = families.get(family);
    return {
      token: a,
      expires_at: new Date(access.get(a).expiresAt).toISOString(),
      refresh_token: r,
      refresh_expires_at: new Date(refresh.get(r).expiresAt).toISOString(),
      user,
      ...(fam.kind === 'app_grant' ? { grant: fam.grant } : {}),
    };
  };
  function revokeFamily(id, reason = 'revoked') {
    for (const [fid, f] of families) {
      if (id !== undefined && fid !== id) continue;
      f.revoked = true;
      f.reason = reason;
      for (const [t, v] of access) if (v.family === fid) access.delete(t);
      for (const [t, v] of uats) if (v.family === fid) uats.delete(t);
    }
  }
  /** The bearer's login, marking its pair used. */
  function bearer(req) {
    const h = req.headers.authorization ?? '';
    const t = h.startsWith('Bearer ') ? h.slice(7) : '';
    const v = access.get(t);
    if (!v || v.expiresAt <= now()) return undefined;
    const fam = families.get(v.family);
    if (!fam || fam.revoked) return undefined;
    v.used = true;
    return { token: t, family: v.family, fam };
  }

  const err = (res, status, code, message = code, headers = {}) => send(res, status, { error: { code, message } }, headers);
  function send(res, status, body, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Date: new Date(now() + (o.clockSkew ?? 0)).toUTCString(), ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    let body = {};
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (chunks.length) {
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return err(res, 400, 'bad_request');
      }
    }
    if (path.startsWith('/_fake/')) return control(path, body, res);
    const entry = { at: now(), method: req.method, path, auth: req.headers.authorization ? req.headers.authorization.slice(7, 15) : undefined, body };
    requests.push(entry);
    hooks.onRequest?.(entry);
    if (o.down) return req.socket.destroy();
    if (o.status) return err(res, o.status, 'unavailable');
    if (!path.startsWith('/api/v1/')) return err(res, 404, 'not_found');
    const p = path.slice('/api/v1'.length);

    if (req.method === 'POST' && p === '/cli/device') {
      let grant;
      if (body.grant !== undefined && body.grant !== null && o.grants === 'on') {
        const g = body.grant;
        if (typeof g !== 'object' || Object.keys(g).some((k) => !['kind', 'org', 'app', 'client_name'].includes(k))) return err(res, 400, 'bad_request', 'invalid grant');
        if (g.kind !== 'app') return err(res, 400, 'bad_request', 'grant.kind must be "app"');
        if (!validSlug(g.org)) return err(res, 400, 'invalid_slug', `grant.org ${JSON.stringify(g.org)} must be 1-30 lowercase letters, digits or single hyphens`);
        if (!validSlug(g.app)) return err(res, 400, 'invalid_slug', `grant.app ${JSON.stringify(g.app)} must be 1-30 lowercase letters, digits or single hyphens`);
        const name = typeof g.client_name === 'string' ? g.client_name.trim().slice(0, 64) : '';
        if (!name) return err(res, 400, 'bad_request', 'grant.client_name is required');
        grant = { kind: 'app', org: g.org, app: g.app, client_name: name };
      }
      const code = rand('dc_');
      const userCode = `${randomBytes(2).toString('hex')}-${randomBytes(2).toString('hex')}`.toUpperCase();
      devices.set(code, { userCode, polls: 0, lastPoll: undefined, expiresAt: now() + o.expiresIn * 1000, grant, approved: false, used: false });
      return send(res, 200, { device_code: code, user_code: userCode, verification_uri: o.verificationUri ?? `${baseUrl()}/cli/verify`, interval: o.interval, expires_in: o.expiresIn });
    }
    if (req.method === 'POST' && p === '/cli/token') {
      if (body.device_label !== undefined && o.deviceLabel === 'reject') return err(res, 400, 'bad_request', 'unknown field device_label');
      const d = devices.get(body.device_code);
      if (!d || d.used) return err(res, 400, 'expired_token');
      if (now() >= d.expiresAt || o.deviceMode === 'expire') return err(res, 400, 'expired_token');
      const t = now();
      const early = d.lastPoll !== undefined && t - d.lastPoll < o.interval * 1000 - 50;
      d.lastPoll = t;
      d.polls++;
      if (early) return err(res, 400, 'slow_down');
      if (o.deviceMode === 'deny') {
        d.used = true;
        return err(res, 400, 'access_denied');
      }
      if (!d.approved && !(o.deviceMode === 'approve' && d.polls >= o.approveAfter)) return err(res, 400, 'authorization_pending');
      // An app grant: only an owner of that live app may approve it; anyone else gets Foliation's
      // "Cannot approve sign-in" page, and the login stays pending until it runs out.
      if (d.grant && apps.get(`${d.grant.org}/${d.grant.app}`)?.role !== 'owner') return err(res, 400, 'authorization_pending');
      d.used = true;
      const id = randomUUID();
      families.set(id, { kind: d.grant ? 'app_grant' : 'cli', grant: d.grant, app: d.grant ? `${d.grant.org}/${d.grant.app}` : undefined, createdAt: now(), revoked: false, label: body.device_label });
      const { a, r } = issue(id);
      return send(res, 200, tokensBody(id, a, r));
    }
    if (req.method === 'POST' && p === '/cli/refresh') {
      const v = refresh.get(body.refresh_token);
      if (!v) return err(res, typeof body.refresh_token === 'string' ? 401 : 400, typeof body.refresh_token === 'string' ? 'refresh_invalid' : 'bad_request');
      const fam = families.get(v.family);
      if (!fam || fam.revoked) return err(res, 401, 'refresh_invalid');
      if (now() >= fam.createdAt + o.cap || now() >= v.expiresAt) return err(res, 401, 'refresh_expired');
      if (v.consumedAt !== undefined) {
        const issuedUnused = v.issued && access.has(v.issued.a) && !access.get(v.issued.a).used && refresh.has(v.issued.r) && refresh.get(v.issued.r).consumedAt === undefined;
        if (now() - v.consumedAt < 60_000 && issuedUnused) {
          refresh.delete(v.issued.r);
          const pair = issue(v.family);
          v.issued = pair;
          return send(res, 200, tokensBody(v.family, pair.a, pair.r));
        }
        revokeFamily(v.family, 'reused');
        return err(res, 401, 'refresh_reused');
      }
      v.consumedAt = now();
      const pair = issue(v.family);
      v.issued = pair;
      return send(res, 200, tokensBody(v.family, pair.a, pair.r));
    }

    const who = bearer(req);
    if (!who) return err(res, 401, 'unauthenticated');
    // A new pair counts as used once its access token is.
    if (req.method === 'DELETE' && p === '/cli/token') {
      revokeFamily(who.family, 'logout');
      return send(res, 204);
    }
    const appRoute = /^\/orgs\/([^/]+)\/apps\/([^/]+)(\/.*)?$/.exec(p);
    const scoped = who.fam.kind === 'app_grant';
    if (scoped && (!appRoute || `${appRoute[1]}/${appRoute[2]}` !== who.fam.app || !GRANT_ROUTES.some((re) => re.test(`${req.method} ${appRoute[3] ?? ''}`)))) return err(res, 403, 'token_scope');
    if (req.method === 'GET' && p === '/me') return send(res, 200, { user, orgs, invitations: [] });
    const list = /^\/orgs\/([^/]+)\/apps$/.exec(p);
    if (req.method === 'GET' && list) return send(res, 200, [...apps.values()].filter((a) => a.org === list[1] && a.role).map((a) => appView(a, a.role)));
    if (!appRoute) return err(res, 404, 'not_found');
    const a = apps.get(`${appRoute[1]}/${appRoute[2]}`);
    if (!a || !a.role) return err(res, 404, 'not_found');
    const rest = appRoute[3] ?? '';
    if (rest === '' && req.method === 'GET') return send(res, 200, appView(a, a.role));
    if (rest === '' && req.method === 'PATCH') {
      if (scoped && (body.user_tokens === undefined || Object.keys(body).some((k) => k !== 'user_tokens'))) return err(res, 403, 'token_scope', "this app grant can only change the app's user_tokens setting");
      if (a.role !== 'owner') return err(res, 403, 'forbidden');
      if (body.user_tokens !== undefined) {
        if (!['off', 'owners', 'editors', 'viewers'].includes(body.user_tokens)) return err(res, 400, 'invalid_setting');
        a.user_tokens = body.user_tokens;
      }
      return send(res, 200, appView(a, a.role));
    }
    if (rest === '/user-token' && req.method === 'POST') {
      const allowed = { off: [], owners: ['owner'], editors: ['owner', 'editor'], viewers: ['owner', 'editor', 'viewer'] }[a.user_tokens] ?? [];
      if (a.user_tokens === 'off') return err(res, 403, 'user_tokens_disabled');
      if (!allowed.includes(a.role)) return err(res, 403, 'user_tokens_role');
      const hourAgo = now() - 3_600_000;
      while (mints.length && mints[0] < hourAgo) mints.shift();
      if (mints.length >= o.mintLimit) return err(res, 429, 'rate_limited', 'rate_limited', { 'Retry-After': '60' });
      mints.push(now());
      const ttl = Math.min(body.ttl_seconds ?? a.user_token_max_ttl_s, a.user_token_max_ttl_s) * 1000;
      const expiresAt = Math.min(now() + ttl, who.fam.createdAt + o.cap);
      const token = rand('fol_uat_');
      uats.set(token, { family: who.family, app: `${a.org}/${a.slug}`, expiresAt });
      return send(res, 201, { token, expires_at: new Date(expiresAt + o.clockSkew).toISOString(), app: { org: a.org, slug: a.slug, host: new URL(appUrl(a)).host } });
    }
    if (rest === '/service-tokens' && req.method === 'GET') {
      // Live tokens and those revoked or expired in the last 30 days, newest first; an app grant sees runner-* only.
      const recent = (x) => (x.revokedAt ?? (svcLive(x) ? Infinity : x.expiresAt)) > now() - 30 * DAY;
      const rows = [...svc.entries(), ...revokedSvc.entries()].filter(([, x]) => x.app === `${a.org}/${a.slug}` && (!scoped || x.name.startsWith('runner-')) && recent(x));
      rows.sort((p, q) => (q[1].createdAt ?? 0) - (p[1].createdAt ?? 0));
      return send(res, 200, rows.map(([id, x]) => svcRow(id, x)));
    }
    if (o.svcDelayMs && req.method === 'POST' && /^\/service-tokens/.test(rest)) await new Promise((r) => setTimeout(r, o.svcDelayMs));
    if (rest === '/service-tokens' && req.method === 'POST') {
      if (a.role !== 'owner') return err(res, 403, 'forbidden');
      if (o.serviceTokens === 'disabled') return err(res, 403, 'service_tokens_disabled');
      if (!SVC_NAME.test(body.name ?? '')) return err(res, 400, 'invalid_name');
      if (scoped && !body.name.startsWith('runner-')) return err(res, 403, 'token_scope');
      if (body.role !== 'viewer' && body.role !== 'editor') return err(res, 400, 'invalid_role', 'role must be viewer or editor');
      // name_taken: any token not revoked, expired too (Foliation's unique index is revoked_at is null);
      // the limit of 20 counts live tokens only.
      const kept = [...svc.values()].filter((s) => s.app === `${a.org}/${a.slug}`);
      if (kept.some((s) => s.name === body.name)) return err(res, 409, 'name_taken');
      const mine = kept.filter(svcLive);
      if (mine.length >= 20) return err(res, 409, 'limit_service_tokens');
      const id = randomUUID();
      const token = rand('fol_svc_');
      const s = { app: `${a.org}/${a.slug}`, name: body.name, role: body.role, createdAt: now(), expiresAt: now() + (body.expires_in_days ?? 365) * DAY, token };
      svc.set(id, s);
      if (o.loseAnswer) return o.loseAnswer--, req.socket.destroy();
      return send(res, 201, { ...svcRow(id, s), token });
    }
    const rot = /^\/service-tokens\/([^/]+)\/rotate$/.exec(rest);
    if (rot && req.method === 'POST' && o.rotate) {
      if (a.role !== 'owner') return err(res, 403, 'forbidden');
      if (o.serviceTokens === 'disabled') return err(res, 403, 'service_tokens_disabled');
      const old = svc.get(rot[1]);
      if (!old || old.app !== `${a.org}/${a.slug}`) return err(res, 404, 'not_found');
      if (scoped && !old.name.startsWith('runner-')) return err(res, 403, 'token_scope');
      // Atomically: the old one revoked (listed as such), a new one with the same name and role.
      revokeSvc(rot[1]);
      const id = randomUUID();
      const s = { app: old.app, name: old.name, role: old.role, createdAt: now(), expiresAt: now() + (body.expires_in_days ?? 365) * DAY, token: rand('fol_svc_') };
      svc.set(id, s);
      if (o.loseAnswer) return o.loseAnswer--, req.socket.destroy();
      return send(res, 201, { ...svcRow(id, s), token: s.token });
    }
    const one = /^\/service-tokens\/([^/]+)$/.exec(rest);
    if (one && req.method === 'DELETE') {
      const s = svc.get(one[1]);
      if (!s || s.app !== `${a.org}/${a.slug}`) return err(res, 404, 'not_found');
      if (scoped && !s.name.startsWith('runner-')) return err(res, 403, 'token_scope');
      revokeSvc(one[1]);
      return send(res, 204);
    }
    return err(res, 404, 'not_found');
  }

  function control(path, body, res) {
    switch (path) {
      case '/_fake/state':
        return send(res, 200, state());
      case '/_fake/set':
        for (const [k, v] of Object.entries(body)) if (k in o) o[k] = v;
        if (body.app) Object.assign(apps.get(`${body.app.org}/${body.app.slug}`) ?? {}, body.app);
        return send(res, 200, state());
      case '/_fake/approve':
        for (const d of devices.values()) if (!body.userCode || d.userCode === body.userCode) d.approved = true;
        return send(res, 200, {});
      case '/_fake/revoke-family':
        revokeFamily(body.family);
        return send(res, 200, {});
      case '/_fake/revoke-uat':
        uats.clear();
        return send(res, 200, {});
      case '/_fake/advance':
        offset += Number(body.ms) || 0;
        return send(res, 200, { now: now() });
      case '/_fake/uat-valid':
        return send(res, 200, { ok: uatValid(body.token, body.app) });
      case '/_fake/svc-valid':
        return send(res, 200, svcValid(body.token) ?? {});
      case '/_fake/revoke-svc':
        return send(res, 200, { revoked: revokeService(body.name) });
    }
    return err(res, 404, 'not_found');
  }

  function state() {
    return {
      options: o,
      families: [...families.entries()].map(([id, f]) => ({ id, kind: f.kind, app: f.app, revoked: f.revoked, reason: f.reason, label: f.label })),
      apps: [...apps.values()].map((a) => ({ org: a.org, slug: a.slug, user_tokens: a.user_tokens, role: a.role })),
      uats: uats.size,
      serviceTokens: [...svc.values()].map((s) => ({ name: s.name, app: s.app })),
    };
  }

  /** A live service token's {name, app} (the fake edge asks this), else undefined. */
  function svcValid(token) {
    if (typeof token !== 'string') return undefined;
    for (const s of svc.values()) if (s.token === token && s.expiresAt > now() && o.serviceTokens !== 'disabled') return { name: s.name, app: s.app };
    return undefined;
  }
  /** Revokes the service tokens named `name` (as an owner would in the dashboard); how many. */
  function revokeService(name) {
    let n = 0;
    for (const [id, s] of [...svc]) if (s.name === name) revokeSvc(id), n++;
    return n;
  }

  /** Whether an app user token is live (the fake edge asks this). */
  function uatValid(token, app) {
    const v = uats.get(token);
    if (!v || v.expiresAt <= now()) return false;
    const fam = families.get(v.family);
    if (!fam || fam.revoked) return false;
    const a = apps.get(v.app);
    if (!a || a.user_tokens === 'off') return false;
    return !app || v.app === app;
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      try {
        err(res, 500, 'internal', e.message);
      } catch {}
    });
  });
  let port;
  const baseUrl = () => `http://127.0.0.1:${port}`;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port ?? 0, '127.0.0.1', () => {
      port = server.address().port;
      resolve({
        get url() {
          return baseUrl();
        },
        port,
        options: o,
        user,
        apps,
        families,
        requests,
        hooks,
        now,
        advance: (ms) => (offset += ms),
        approve: () => devices.forEach((d) => (d.approved = true)),
        revokeFamily,
        revokeUats: () => uats.clear(),
        uatValid,
        svc,
        revokedSvc,
        svcValid,
        revokeService,
        state,
        /** the access token's family is live (the token is the newest of a live login) */
        accessValid: (t) => {
          const v = access.get(t);
          return !!v && v.expiresAt > now() && !families.get(v.family)?.revoked;
        },
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      });
    });
  });
}

module.exports = { startFakeFoliation };

if (require.main === module) {
  const port = Number(process.argv[2] || 0);
  const appUrl = process.argv[3];
  startFakeFoliation({ port, ...(appUrl ? { apps: [{ org: 'acme', slug: 'tether', url: appUrl }] } : {}) }).then((f) => console.log(`fake Foliation on ${f.url}`));
}
