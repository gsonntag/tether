// Foliation sign-in (electron/foliation.cjs) against the fake Foliation (helpers/fake-foliation.cjs):
// the device flow and its failures, the app-scoped grant and the full-login fallback, refresh one at a
// time and saved before use, the crash retry inside the 60 s grace, every failure state, no tight
// loops, the files' modes, sign-out's order, and the bridge's token.

const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Foliation, parseAppAddress, baseUrlFrom, writeDurable, NO_KEYCHAIN, PLAIN_MARK } = require('../electron/foliation.cjs');
const { startFakeFoliation } = require('./helpers/fake-foliation.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A stand-in for Electron's safeStorage: reversible, but never the plain text. */
const safe = (available = true) => ({
  isEncryptionAvailable: () => available,
  encryptString: (s) => Buffer.concat([Buffer.from('ENC1'), Buffer.from(Buffer.from(s, 'utf8').map((b) => b ^ 0x5a))]),
  decryptString: (b) => {
    if (b.subarray(0, 4).toString() !== 'ENC1') throw new Error('not ours');
    return Buffer.from(b.subarray(4).map((x) => x ^ 0x5a)).toString('utf8');
  },
});

const APP = 'http://127.0.0.1:1';
const dirs = [];
const fakes = [];
const mgrs = [];
test.afterEach(async () => {
  for (const m of mgrs.splice(0)) m.stop();
  for (const f of fakes.splice(0)) await f.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup({ fake: fo = {}, env = {}, safeStorage = safe(), dir, ...mo } = {}) {
  const fake = fo.url ? fo : await startFakeFoliation({ interval: 0, apps: [{ org: 'acme', slug: 'tether', url: APP }], ...fo });
  if (!fo.url) fakes.push(fake);
  const userData = dir ?? mkdtempSync(join(tmpdir(), 'tether-fol-'));
  if (!dir) dirs.push(userData);
  const logs = [];
  const m = new Foliation({
    userData,
    safeStorage,
    env: { TETHER_FOLIATION_URL: fake.url, ...env },
    now: fake.now,
    log: (l) => logs.push(l),
    clientName: 'Tether',
    deviceLabel: 'Test Mac',
    version: 'test',
    minPollMs: 10,
    slowDownMs: 200,
    quickRetryMs: [20, 40, 80],
    retryMinMs: 50,
    retryMaxMs: 200,
    bridgeRemintGapMs: 0,
    ...mo,
  });
  mgrs.push(m);
  const files = { bin: join(userData, 'foliation.bin'), cloud: join(userData, 'cloud.json'), state: join(userData, 'foliation-state.json') };
  return { fake, m, userData, files, logs };
}

const count = (fake, method, path) => fake.requests.filter((r) => r.method === method && r.path === `/api/v1${path}`).length;
const mode = (f) => statSync(f).mode & 0o777;
const cloud = (files) => JSON.parse(readFileSync(files.cloud, 'utf8'));
const decrypt = (files) => JSON.parse(safe().decryptString(readFileSync(files.bin)));

async function signedIn(o = {}, address = 'https://tether--acme.localhost') {
  const s = await setup(o);
  s.m.start();
  await s.m.signIn(address);
  await until('signed in with a web app token', () => s.m.state === 'signedIn' && existsSync(s.files.cloud));
  return s;
}

test('app addresses: the web app host, with or without a scheme, or org/app', () => {
  assert.deepEqual(parseAppAddress('https://tether--acme.foliation.dev'), { org: 'acme', slug: 'tether' });
  assert.deepEqual(parseAppAddress('tether--acme.foliation.dev/x'), { org: 'acme', slug: 'tether' });
  assert.deepEqual(parseAppAddress('http://my-app--acme-co.localhost:8080'), { org: 'acme-co', slug: 'my-app' });
  assert.deepEqual(parseAppAddress(' Acme/Tether '), { org: 'acme', slug: 'tether' });
  for (const bad of ['', 'foliation.dev', 'https://tether.foliation.dev', 'a--b--c.x', 'acme/', '-x--acme.dev']) assert.throws(() => parseAppAddress(bad), /address/);
  assert.equal(baseUrlFrom({}), 'https://console.foliation.dev');
  assert.equal(baseUrlFrom({ TETHER_FOLIATION_URL: 'http://127.0.0.1:9/x' }), 'http://127.0.0.1:9');
  assert.throws(() => baseUrlFrom({ TETHER_FOLIATION_URL: 'http://example.com' }), /https/);
});

test('sign-in with an app-scoped grant: code, approval, the login encrypted, the bridge token in cloud.json (both mode 600)', async () => {
  const s = await setup({ fake: { approveAfter: 2 } });
  s.m.start();
  const changes = [];
  s.m.on('changed', (st) => changes.push(st));
  const st = await s.m.signIn('https://tether--acme.localhost');
  assert.equal(st.state, 'signingIn');
  assert.match(st.device.userCode, /^[0-9A-F]{4}-[0-9A-F]{4}$/);
  assert.equal(st.device.verificationUri, `${s.fake.url}/cli/verify`);
  assert.equal(st.device.scoped, true);
  assert.equal(st.device.app, 'acme/tether');
  await until('signed in', () => s.m.state === 'signedIn' && existsSync(s.files.cloud));
  const device = s.fake.requests.find((r) => r.path === '/api/v1/cli/device');
  // Foliation's shipped grant (contracts/cli-sessions.md): "Allow Tether on tether?", the Mac's name as device_label.
  assert.deepEqual(device.body, { grant: { kind: 'app', org: 'acme', app: 'tether', client_name: 'Tether' } });
  const fam = s.fake.state().families[0];
  assert.equal(fam.kind, 'app_grant');
  assert.equal(fam.label, 'Test Mac');
  const status = s.m.status();
  assert.equal(status.login, 'app');
  assert.deepEqual(status.app, { org: 'acme', slug: 'tether', url: APP });
  assert.equal(status.account.email, 'gavin@example.com');
  // No token in anything the window sees.
  for (const x of [status, ...changes]) assert.doesNotMatch(JSON.stringify(x), /fol_(pat|rt|uat)_|dc_/);
  // The login: encrypted, mode 600; the bridge's file: mode 600, a live app user token.
  assert.equal(mode(s.files.bin), 0o600);
  assert.doesNotMatch(readFileSync(s.files.bin, 'latin1'), /fol_/);
  const rec = decrypt(s.files);
  assert.ok(s.fake.accessValid(rec.access));
  assert.equal(mode(s.files.cloud), 0o600);
  const c = cloud(s.files);
  assert.equal(c.url, APP);
  assert.ok(s.fake.uatValid(c.token, 'acme/tether'));
  assert.ok(c.expiresAt > Date.now());
  assert.equal(c.macRunnerId, undefined);
  assert.equal(mode(s.files.state), 0o600);
  assert.doesNotMatch(readFileSync(s.files.state, 'utf8'), /fol_/);
});

test('macRunnerId (T4 hook) goes into cloud.json when known', async () => {
  const s = await signedIn({ macRunnerId: () => 'runner-mac-test' });
  assert.equal(cloud(s.files).macRunnerId, 'runner-mac-test');
});

test('a Foliation that ignores the grant (from before F0): the full login it gave is revoked, never kept or used', async () => {
  const s = await setup({ fake: { grants: 'ignore' } });
  s.m.start();
  await s.m.signIn('acme/tether');
  await until('refused', () => s.m.state === 'signedOut' && s.m.reason === 'error');
  assert.match(s.m.status().message, /full Foliation login instead of one for acme\/tether only/);
  await until('revoked', () => s.fake.state().families[0]?.revoked === true);
  assert.equal(s.fake.state().families[0].kind, 'cli');
  assert.equal(count(s.fake, 'POST', '/cli/device'), 1, 'never asked again without the grant');
  assert.equal(count(s.fake, 'GET', '/me'), 0);
  assert.ok(!existsSync(s.files.bin));
  assert.ok(!existsSync(s.files.cloud));
});

test('a grant Foliation refuses (400) is shown, never asked again as a full login', async () => {
  for (const [address, code, msg] of [
    ['acme/this-slug-is-far-longer-than-thirty', undefined, /Use the address Foliation gave/],
    ['acme/tether', 'bad_request', /Foliation refused the sign-in for acme\/tether: grant.client_name is required/],
  ]) {
    const s = await setup(code ? { clientName: ' ' } : {});
    s.m.start();
    const st = await s.m.signIn(address).catch((e) => ({ thrown: e.message }));
    if (st.thrown) assert.match(st.thrown, msg);
    else {
      assert.equal(st.state, 'signedOut');
      assert.match(st.message, msg);
    }
    assert.ok(count(s.fake, 'POST', '/cli/device') <= 1);
    assert.equal(s.fake.state().families.length, 0);
  }
});

test('Foliation checks the slug: a bad one is invalid_slug, said as an address it does not take', async () => {
  const s = await setup();
  s.m.start();
  // Passes this Mac's check (it is the parser's job), refused by Foliation's slug rule.
  const http = s.m.http.bind(s.m);
  s.m.http = (method, path, o) => http(method, path, path === '/cli/device' && o.body?.grant ? { ...o, body: { grant: { ...o.body.grant, org: 'Acme' } } } : o);
  const st = await s.m.signIn('acme/tether');
  assert.equal(st.state, 'signedOut');
  assert.equal(st.message, "Foliation doesn't accept that web app address.");
  assert.equal(count(s.fake, 'POST', '/cli/device'), 1);
});

test('only an owner (or org admin) can approve an app grant: an editor\'s sign-in waits and runs out', async () => {
  const s = await setup({ fake: { apps: [{ org: 'acme', slug: 'tether', url: APP, role: 'editor' }], expiresIn: 1 } });
  s.m.start();
  await s.m.signIn('acme/tether');
  await until('ran out', () => s.m.state === 'signedOut' && s.m.reason === 'expired', 4000);
  assert.equal(s.fake.state().families.length, 0);
});

test('an app grant login gets 403 token_scope outside its app and routes', async () => {
  const s = await signedIn();
  const rec = decrypt(s.files);
  const call = async (method, path, body) => (await s.m.http(method, path, { token: rec.access, body })).code;
  assert.equal(await call('GET', '/me'), 'token_scope');
  assert.equal(await call('GET', '/orgs/acme/apps'), 'token_scope');
  assert.equal(await call('GET', '/orgs/acme/apps/tether/deployments'), 'token_scope');
  assert.equal(await call('PATCH', '/orgs/acme/apps/tether', { user_token_max_ttl_s: 600 }), 'token_scope');
  assert.equal(await call('POST', '/orgs/acme/apps/tether/service-tokens', { name: 'ci', role: 'editor' }), 'token_scope');
});

test('no address: a full login that finds the web app through /me, or asks when there are several', async () => {
  const s = await signedIn({}, '');
  assert.equal(s.m.status().login, 'full');
  assert.ok(count(s.fake, 'GET', '/me') >= 1);
  assert.equal(s.m.status().lastApp, 'acme/tether', 'an address that is not <app>--<org> is kept as org/app');

  const t = await setup({ fake: { apps: [{ org: 'acme', slug: 'tether', url: APP }, { org: 'beta', slug: 'tether', url: 'http://127.0.0.1:2' }], orgs: [{ slug: 'acme' }, { slug: 'beta' }] } });
  t.m.start();
  await t.m.signIn('');
  await until('asked which app', () => t.m.state === 'needsApp');
  assert.deepEqual(t.m.status().choices.map((c) => `${c.org}/${c.slug}`), ['acme/tether', 'beta/tether']);
  assert.ok(!existsSync(t.files.cloud));
  await t.m.chooseApp('beta/tether');
  assert.equal(t.m.state, 'signedIn');
  assert.equal(cloud(t.files).url, 'http://127.0.0.1:2');
  await t.m.chooseApp('acme/nope');
  assert.equal(t.m.state, 'needsApp');
  assert.match(t.m.status().message, /can't open a web app acme\/nope/);
  await assert.rejects(t.m.chooseApp('not an address'), /address/);
});

test('device flow failures: denied, expired, cancelled; a page on another site is refused', async () => {
  const d = await setup({ fake: { deviceMode: 'deny' } });
  d.m.start();
  await d.m.signIn('acme/tether');
  await until('denied', () => d.m.state === 'signedOut' && d.m.reason === 'denied');
  const e = await setup({ fake: { deviceMode: 'expire' } });
  e.m.start();
  await e.m.signIn('acme/tether');
  await until('expired', () => e.m.state === 'signedOut' && e.m.reason === 'expired');

  const c = await setup({ fake: { deviceMode: 'pending' } });
  c.m.start();
  await c.m.signIn('acme/tether');
  await until('polling', () => count(c.fake, 'POST', '/cli/token') >= 2);
  c.m.cancelSignIn();
  assert.equal(c.m.state, 'signedOut');
  const polls = count(c.fake, 'POST', '/cli/token');
  await sleep(100);
  assert.ok(count(c.fake, 'POST', '/cli/token') <= polls + 1, 'polling stops');
  assert.ok(!existsSync(c.files.bin));

  // A sign-in while one is under way, or while signed in, is refused.
  const busy = await setup({ fake: { deviceMode: 'pending' } });
  busy.m.start();
  await busy.m.signIn('acme/tether');
  await assert.rejects(busy.m.signIn('acme/tether'), /under way/);
  busy.m.cancelSignIn();

  // The code page must be Foliation's own: another site is refused, and nothing is polled.
  const evil = await setup({ fake: { verificationUri: 'https://evil.example/cli/verify' } });
  evil.m.start();
  const ev = await evil.m.signIn('acme/tether');
  assert.equal(ev.state, 'signedOut');
  assert.match(ev.message, /another site/);
  assert.equal(evil.m.verificationUri(), undefined);
  await sleep(50);
  assert.equal(count(evil.fake, 'POST', '/cli/token'), 0);

  // Same origin, but with a query or fragment: only the page's path is kept.
  const q = await setup({ fake: { deviceMode: 'pending' } });
  q.fake.options.verificationUri = `${q.fake.url}/cli/verify?device_code=dc_secret#dc_secret`;
  q.m.start();
  const qs = await q.m.signIn('acme/tether');
  assert.equal(qs.device.verificationUri, `${q.fake.url}/cli/verify`);
  assert.equal(q.m.verificationUri(), `${q.fake.url}/cli/verify`);
  assert.doesNotMatch(JSON.stringify(q.m.status()), /dc_/);
  q.m.cancelSignIn();

  // A Foliation that isn't there: the page says so.
  const gone = await setup();
  await gone.fake.close();
  gone.m.start();
  const st = await gone.m.signIn('acme/tether');
  assert.equal(st.state, 'signedOut');
  assert.equal(st.reason, 'error');
  assert.equal(st.message, "Foliation didn't answer");
});

test('slow_down makes polling slower; an older Foliation refusing device_label is asked again without it', async () => {
  const s = await setup({ fake: { interval: 0, deviceMode: 'pending' } });
  s.m.start();
  await s.m.signIn('acme/tether');
  await until('a few polls', () => count(s.fake, 'POST', '/cli/token') >= 2);
  s.fake.options.interval = 1; // polled faster than 1 s: slow_down
  await until('slowed', () => s.fake.requests.filter((r) => r.path === '/api/v1/cli/token').length >= 4, 3000);
  const polls = s.fake.requests.filter((r) => r.path === '/api/v1/cli/token').map((r) => r.at);
  const gaps = polls.slice(1).map((t, i) => t - polls[i]);
  assert.ok(gaps.at(-1) >= 190, `the last gap ${gaps.at(-1)} ms is after slow_down`);
  s.m.cancelSignIn();

  const l = await signedIn({ fake: { deviceLabel: 'reject' } });
  const tokens = l.fake.requests.filter((r) => r.path === '/api/v1/cli/token');
  assert.ok('device_label' in tokens[0].body);
  assert.ok(!('device_label' in tokens.at(-1).body));
});

test('one refresh at a time, saved before the new token is used', async () => {
  const s = await setup();
  // Every request with a login token: that token must already be the one saved in foliation.bin.
  const realFetch = globalThis.fetch;
  let checked = 0;
  s.m.fetch = async (url, init) => {
    const auth = init?.headers?.Authorization;
    if (auth?.startsWith('Bearer fol_pat_') && existsSync(s.files.bin) && init.method !== 'DELETE') {
      assert.equal(decrypt(s.files).access, auth.slice(7), 'the token in use is the saved one');
      checked++;
    }
    return realFetch(url, init);
  };
  s.m.start();
  await s.m.signIn('acme/tether');
  await until('signed in', () => s.m.state === 'signedIn' && existsSync(s.files.cloud));
  const before = decrypt(s.files);
  s.fake.advance(25 * 3_600_000);
  await Promise.all([s.m.refresh('a'), s.m.refresh('b'), s.m.ensureFresh(), s.m.mint('x'), s.m.mint('y')]);
  assert.equal(count(s.fake, 'POST', '/cli/refresh'), 1);
  const after = decrypt(s.files);
  assert.notEqual(after.access, before.access);
  assert.notEqual(after.refresh, before.refresh);
  assert.equal(after.refreshStartedAt, undefined);
  assert.ok(s.fake.accessValid(after.access));
  assert.ok(!s.fake.accessValid(before.access));
  assert.ok(checked >= 2);
  // Mints share one request too.
  const mints = count(s.fake, 'POST', '/orgs/acme/apps/tether/user-token');
  await Promise.all([s.m.mint('1'), s.m.mint('2'), s.m.mint('3')]);
  assert.equal(count(s.fake, 'POST', '/orgs/acme/apps/tether/user-token'), mints + 1);
});

test('a crash between the refresh answer and the save: the next launch retries the old refresh token inside 60 s', async () => {
  for (const late of [false, true]) {
    let fail = false;
    const s = await setup({
      quickRetryMs: [60_000],
      writeSecrets: (path, data) => {
        if (fail) {
          fail = false;
          throw new Error('disk full (crash)');
        }
        writeDurable(path, data);
      },
    });
    s.m.start();
    await s.m.signIn('acme/tether');
    await until('signed in', () => s.m.state === 'signedIn' && existsSync(s.files.cloud));
    const old = decrypt(s.files);
    s.fake.advance(25 * 3_600_000);
    // The marker is saved, then the answer comes, then the save fails: the "crash".
    let writes = 0;
    s.m.store.writeFile = (path, data) => {
      if (++writes === 2) throw new Error('crash');
      writeDurable(path, data);
    };
    await assert.rejects(s.m.refresh('due'));
    s.m.stop();
    const left = decrypt(s.files);
    assert.equal(left.refresh, old.refresh, 'the old pair is what is saved');
    assert.ok(left.refreshStartedAt, 'with the marker');
    if (late) s.fake.advance(61_000);

    const again = await setup({ fake: s.fake, dir: s.userData });
    again.m.start();
    if (!late) {
      await until('refreshed at launch', () => again.m.state === 'signedIn' && decrypt(again.files).refresh !== old.refresh && !decrypt(again.files).refreshStartedAt);
      assert.equal(count(s.fake, 'POST', '/cli/refresh'), 2);
      assert.ok(s.fake.accessValid(decrypt(again.files).access));
      assert.equal(s.fake.state().families[0].revoked, false);
    } else {
      // Past the grace, the old refresh token is never presented again: the old access token was
      // rotated away, so the login is over (not revoked as reused).
      await until('signed out: refresh lost', () => again.m.state === 'signedOut');
      assert.equal(again.m.status().reason, 'refresh_lost');
      assert.equal(count(s.fake, 'POST', '/cli/refresh'), 1);
      assert.ok(!existsSync(again.files.bin));
      assert.ok(!existsSync(again.files.cloud));
      assert.equal(s.fake.state().families[0].revoked, false);
    }
  }
});

test('a refresh that never reached Foliation, found after the grace: checked with the access token, then refreshed', async () => {
  const s = await signedIn({ quickRetryMs: [60_000] });
  s.fake.advance(25 * 3_600_000);
  const real = s.m.fetch;
  s.m.fetch = async (url, init) => {
    if (String(url).endsWith('/cli/refresh')) throw new TypeError('fetch failed (never sent)');
    return real(url, init);
  };
  await assert.rejects(s.m.refresh('due'));
  s.m.stop();
  assert.ok(decrypt(s.files).refreshStartedAt);
  s.fake.advance(120_000);
  const again = await setup({ fake: s.fake, dir: s.userData });
  again.m.start();
  await until('refreshed', () => again.m.state === 'signedIn' && existsSync(again.files.bin) && !decrypt(again.files).refreshStartedAt);
  assert.equal(count(s.fake, 'POST', '/cli/refresh'), 1);
  assert.ok(s.fake.accessValid(decrypt(again.files).access));
  // The check came first, with the old access token.
  const i = s.fake.requests.findIndex((r) => r.path === '/api/v1/cli/refresh');
  assert.equal(s.fake.requests[i - 1].method, 'GET');
});

test('retries keep the first try\'s time: past 55 s they check first instead of presenting the token', async () => {
  const s = await signedIn({ quickRetryMs: [60_000] });
  s.fake.advance(25 * 3_600_000);
  const real = s.m.fetch;
  let lose = 2;
  s.m.fetch = async (url, init) => {
    const res = await real(url, init);
    if (String(url).endsWith('/cli/refresh') && lose-- > 0) throw new TypeError('answer lost');
    return res;
  };
  await assert.rejects(s.m.refresh('1'));
  const started = s.m.rec.refreshStartedAt;
  s.fake.advance(30_000);
  await assert.rejects(s.m.refresh('2')); // inside the grace: presented again (a new pair, lost too)
  assert.equal(s.m.rec.refreshStartedAt, started);
  s.fake.advance(30_000);
  await assert.rejects(s.m.refresh('3'), (e) => e.message === 'signed out');
  assert.equal(s.m.status().reason, 'refresh_lost');
  assert.equal(count(s.fake, 'POST', '/cli/refresh'), 2);
  assert.equal(s.fake.state().families[0].revoked, false, 'never presented outside the grace');
});

test('a lost refresh answer is retried inside the grace, not later', async () => {
  const s = await signedIn();
  s.fake.advance(25 * 3_600_000);
  const real = s.m.fetch;
  let drop = true;
  s.m.fetch = async (url, init) => {
    const res = await real(url, init);
    if (drop && String(url).endsWith('/cli/refresh')) {
      drop = false;
      throw new TypeError('fetch failed (answer lost)');
    }
    return res;
  };
  await s.m.ensureFresh().catch(() => {});
  await until('refreshed by the quick retry', () => count(s.fake, 'POST', '/cli/refresh') === 2 && !s.m.refreshing && !s.m.rec.refreshStartedAt);
  assert.equal(s.fake.state().families[0].revoked, false);
  assert.ok(s.fake.accessValid(s.m.rec.access));
});

test('a dead login (revoked, reused, 90 days): signed out, files removed, nothing retried', async () => {
  for (const [how, reason] of [['revoke', 'refresh_invalid'], ['cap', 'refresh_expired']]) {
    const s = await signedIn();
    if (how === 'revoke') s.fake.revokeFamily();
    s.fake.advance(how === 'cap' ? 91 * 86_400_000 : 25 * 3_600_000);
    await s.m.mint('due').catch(() => {});
    await until(`signed out (${how})`, () => s.m.state === 'signedOut');
    assert.equal(s.m.status().reason, reason);
    assert.ok(!existsSync(s.files.bin));
    assert.ok(!existsSync(s.files.cloud));
    const n = s.fake.requests.length;
    await sleep(300);
    assert.equal(s.fake.requests.length, n, 'nothing more is asked');
    assert.equal(s.m.timers.size, 0);
    // Persisted for the next launch's page.
    const next = await setup({ fake: s.fake, dir: s.userData });
    next.m.start();
    assert.equal(next.m.status().reason, reason);
  }
});

test('app tokens off: userTokensOff (no cloud.json); turned on for owners after the page confirms; a role that may not', async () => {
  const s = await setup({ fake: { apps: [{ org: 'acme', slug: 'tether', url: APP, user_tokens: 'off' }] } });
  s.m.start();
  await s.m.signIn('acme/tether');
  await until('app tokens off', () => s.m.state === 'userTokensOff');
  assert.equal(s.m.status().userTokens, 'off');
  assert.ok(!existsSync(s.files.cloud));
  await s.m.enableUserTokens();
  assert.equal(s.m.state, 'signedIn');
  assert.equal(s.fake.state().apps[0].user_tokens, 'owners');
  const patch = s.fake.requests.find((r) => r.method === 'PATCH');
  assert.deepEqual(patch.body, { user_tokens: 'owners' });
  assert.ok(s.fake.uatValid(cloud(s.files).token));

  // An editor: an app grant can't be approved by one (only owners and org admins), so a full login.
  const r = await setup({ fake: { apps: [{ org: 'acme', slug: 'tether', url: APP, role: 'editor' }] } });
  r.m.start();
  await r.m.signIn('');
  await until('role', () => r.m.state === 'userTokensOff');
  assert.equal(r.m.status().userTokens, 'role');
  await assert.rejects(r.m.enableUserTokens(), /Only an owner/);
});

test('Foliation unreachable: state unreachable, retried with backoff (no tight loop), back once it answers', async () => {
  const s = await signedIn();
  s.fake.options.down = true;
  const n = s.fake.requests.length;
  void s.m.retry();
  await until('unreachable', () => s.m.state === 'unreachable');
  await sleep(700);
  const tries = s.fake.requests.length - n;
  assert.ok(tries >= 2 && tries <= 8, `${tries} tries in 700 ms with 50 → 200 ms backoff`);
  s.fake.options.down = false;
  await until('back', () => s.m.state === 'signedIn', 2000);
  // A 5xx is the same.
  s.fake.options.status = 503;
  void s.m.retry();
  await until('unreachable on 503', () => s.m.state === 'unreachable');
  s.fake.options.status = 0;
  await until('back after 503', () => s.m.state === 'signedIn', 2000);
});

test('rate limited mints wait for Retry-After', async () => {
  const s = await signedIn({ fake: { mintLimit: 1 } });
  const n = count(s.fake, 'POST', '/orgs/acme/apps/tether/user-token');
  await s.m.mint('again');
  await sleep(200);
  assert.equal(count(s.fake, 'POST', '/orgs/acme/apps/tether/user-token'), n + 1);
  assert.equal(s.m.state, 'signedIn');
  assert.ok(existsSync(s.files.cloud), 'the token in cloud.json is kept');
});

test('the bridge token: re-minted at 75 % of its life, and once when the bridge says it was refused (twice in a row at most)', async () => {
  const s = await signedIn({ fake: { apps: [{ org: 'acme', slug: 'tether', url: APP, user_token_max_ttl_s: 300 }] } });
  const first = cloud(s.files).token;
  const timer = s.m.timers.get('remint');
  assert.ok(timer, 'a re-mint is scheduled');
  // 75 % of 300 s.
  assert.ok(Math.abs(s.m.remintAt() - s.m.uat.issuedAt - 225_000) < 1000);
  await s.m.mint('due');
  assert.notEqual(cloud(s.files).token, first);
  s.m.stop();

  const b = await signedIn();
  b.m.cancel('remint');
  const mints = () => count(b.fake, 'POST', '/orgs/acme/apps/tether/user-token');
  const n = mints();
  b.m.linkState('connected');
  b.m.linkState('revoked');
  await until('re-minted', () => mints() === n + 1);
  b.m.linkState('revoked'); // same state: nothing
  b.m.linkState('connecting');
  b.m.linkState('revoked'); // the new token, refused too: once more
  await until('re-minted again', () => mints() === n + 2);
  b.m.linkState('connecting');
  b.m.linkState('signedOut'); // a third in a row without connecting: not now
  await sleep(100);
  assert.equal(mints(), n + 2);
  b.m.linkState('connected');
  b.m.linkState('expired');
  await until('after connecting, again', () => mints() === n + 3);
  assert.equal(b.m.status().link, 'expired');
});

test("clock skew: the bridge token's expiry is in this Mac's clock, and re-minting never runs in a loop", async () => {
  // Foliation's clock 2 h behind the Mac's: a 1 h token "already expired" by the Mac's clock.
  const s = await signedIn({ fake: { clockSkew: -2 * 3_600_000 } });
  const c = cloud(s.files);
  assert.ok(c.expiresAt > Date.now() + 50 * 60_000, 'about an hour from now, by this clock');
  const n = count(s.fake, 'POST', '/orgs/acme/apps/tether/user-token');
  await sleep(300);
  assert.equal(count(s.fake, 'POST', '/orgs/acme/apps/tether/user-token'), n);
  // A token that runs out within a minute is not written; tries back off (50 → 200 ms here).
  const t = await setup({ fake: { apps: [{ org: 'acme', slug: 'tether', url: APP, user_token_max_ttl_s: 1 }] } });
  t.m.start();
  await t.m.signIn('acme/tether');
  await until('unreachable', () => t.m.state === 'unreachable');
  assert.ok(!existsSync(t.files.cloud));
  const m = count(t.fake, 'POST', '/orgs/acme/apps/tether/user-token');
  await sleep(500);
  assert.ok(count(t.fake, 'POST', '/orgs/acme/apps/tether/user-token') - m <= 4);
});

test('sign out: cloud.json first, then DELETE /cli/token, then the login wiped; offline still wipes and says so', async () => {
  const s = await signedIn();
  const seen = [];
  s.fake.hooks.onRequest = (r) => {
    if (r.method === 'DELETE') seen.push({ cloud: existsSync(s.files.cloud), bin: existsSync(s.files.bin) });
  };
  const access = decrypt(s.files).access;
  await s.m.signOut();
  assert.deepEqual(seen, [{ cloud: false, bin: true }]);
  assert.ok(!existsSync(s.files.cloud));
  assert.ok(!existsSync(s.files.bin));
  assert.equal(s.fake.state().families[0].reason, 'logout');
  assert.ok(!s.fake.accessValid(access));
  assert.equal(s.m.state, 'signedOut');
  assert.equal(s.m.status().reason, undefined);
  assert.equal(s.m.status().lastApp, 'acme/tether', 'the web app is remembered for the next sign-in');
  assert.equal(s.m.timers.size, 0);

  const o = await signedIn();
  o.fake.options.down = true;
  await o.m.signOut();
  assert.ok(!existsSync(o.files.bin));
  assert.ok(!existsSync(o.files.cloud));
  assert.equal(o.m.status().reason, 'signout_offline');
});

test('a mint or refresh in flight at sign-out is never shared with the next login', async () => {
  const s = await signedIn();
  const real = s.m.fetch;
  let hold;
  s.m.fetch = async (url, init) => {
    if (hold && String(url).endsWith('/user-token')) await hold;
    return real(url, init);
  };
  let release;
  hold = new Promise((r) => (release = r));
  const old = s.m.mint('old');
  await s.m.signOut();
  hold = undefined;
  await s.m.signIn('acme/tether');
  await until('signed in again with a bridge token', () => s.m.state === 'signedIn' && existsSync(s.files.cloud), 3000);
  release();
  await old;
  const fams = s.fake.state().families;
  assert.equal(fams.length, 2);
  assert.ok(s.fake.uatValid(cloud(s.files).token), "the new login's token");
});

test('sign out waits for a refresh in flight and revokes the newest token', async () => {
  const s = await signedIn();
  s.fake.advance(25 * 3_600_000);
  const p = s.m.refresh('due');
  await s.m.signOut();
  await p;
  assert.equal(count(s.fake, 'POST', '/cli/refresh'), 1);
  assert.equal(s.fake.state().families[0].reason, 'logout');
  assert.ok(!existsSync(s.files.bin));
});

test('no Keychain: sign-in refused; TETHER_TEST_PLAIN_SECRETS=1 allows a plain file, never read without it', async () => {
  const s = await setup({ safeStorage: safe(false) });
  s.m.start();
  await assert.rejects(s.m.signIn('acme/tether'), (e) => e.message === NO_KEYCHAIN);
  assert.equal(s.m.status().keychain, null);

  // Linux without a keyring ("basic_text": a hard-coded key) counts as no encryption.
  const basic = await setup({ safeStorage: { ...safe(true), getSelectedStorageBackend: () => 'basic_text' } });
  basic.m.start();
  await assert.rejects(basic.m.signIn('acme/tether'), (e) => e.message === NO_KEYCHAIN);

  const p = await setup({ safeStorage: safe(false), env: { TETHER_TEST_PLAIN_SECRETS: '1' } });
  p.m.start();
  await p.m.signIn('acme/tether');
  await until('signed in', () => p.m.state === 'signedIn' && existsSync(p.files.cloud));
  assert.equal(p.m.status().keychain, 'plain');
  assert.ok(readFileSync(p.files.bin, 'utf8').startsWith(PLAIN_MARK));
  assert.equal(mode(p.files.bin), 0o600);
  p.m.stop();
  const q = await setup({ fake: p.fake, dir: p.userData, safeStorage: safe(true) });
  q.m.start();
  assert.equal(q.m.state, 'signedOut');
  assert.equal(q.m.reason, 'unreadable');
  assert.ok(!existsSync(q.files.bin));
  assert.ok(!existsSync(q.files.cloud));
});

test('launch: a cloud.json without a login is removed; a saved login comes back and gets a fresh token', async () => {
  const s = await setup();
  writeFileSync(s.files.cloud, '{}', { mode: 0o600 });
  s.m.start();
  assert.ok(!existsSync(s.files.cloud));
  await s.m.signIn('acme/tether');
  await until('signed in', () => s.m.state === 'signedIn' && existsSync(s.files.cloud));
  const first = cloud(s.files).token;
  s.m.stop();
  const again = await setup({ fake: s.fake, dir: s.userData });
  again.m.start();
  assert.equal(again.m.state, 'signedIn');
  await until('a fresh token', () => cloud(again.files).token !== first);
  assert.equal(count(s.fake, 'POST', '/cli/refresh'), 0, 'not refreshed while under a day old');
});

test('the window bridge: every foliation channel the preload uses is handled in main, through the checked handler', () => {
  const preload = readFileSync(join(__dirname, '..', 'electron', 'preload.cjs'), 'utf8');
  const main = readFileSync(join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
  const used = [...preload.matchAll(/invoke\('(foliation:[a-z-]+)'/g)].map((m) => m[1]);
  assert.ok(used.length >= 8);
  for (const ch of used) assert.match(main, new RegExp(`handle\\('${ch}', \\[`), ch);
  const body = main.slice(main.indexOf('function registerFoliationHandlers'), main.indexOf('function createWindow'));
  assert.match(body, /assertAppFrame\(event, mainWindow, origin\);\s*checkArgs\(args, types\);/);
  assert.doesNotMatch(body, /ipcMain\.on\(/);
});
