// This Mac on the web app (electron/mac-web.cjs) against the fake Foliation (helpers/fake-foliation.cjs):
// the token's name and slug, the runner's file (its fields, mode 600), nothing before the person
// picks This Mac (the checklist after sign-in, or the toggle), the toggle, name_taken and the 20-token limit, rotation 30 days before expiry, a revoked token and
// Reconnect, the status from This Mac's hello, sign-out's order (the token revoked before the login),
// staying on the web after sign-out or a login that ended, and no tight loops.

const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Foliation } = require('../electron/foliation.cjs');
const { MacOnWeb, macSlug, tokenName, localHostName, PREFIX } = require('../electron/mac-web.cjs');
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

const safe = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.concat([Buffer.from('ENC1'), Buffer.from(Buffer.from(s, 'utf8').map((b) => b ^ 0x5a))]),
  decryptString: (b) => Buffer.from(b.subarray(4).map((x) => x ^ 0x5a)).toString('utf8'),
};

const APP = 'http://127.0.0.1:1';
const DAY = 86_400_000;
const NAME = 'runner-mac-gavins-macbook-pro';
const cleanup = [];
test.afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

/**
 * Foliation + MacOnWeb wired as main.cjs wires them; `signIn`: signed in to acme/tether first;
 * `picked`: This Mac was picked before (the checklist confirmed with it ticked), so the sign-in puts it on.
 */
async function setup({ fake: fo = {}, signIn = true, mac: mo = {}, upstreams = true, picked = true } = {}) {
  const fake = await startFakeFoliation({ interval: 0, apps: [{ org: 'acme', slug: 'tether', url: APP }], ...fo });
  const userData = mkdtempSync(join(tmpdir(), 'tether-macweb-'));
  const upstreamsDir = join(userData, 'runner', 'config', 'upstreams.d');
  const logs = [];
  let mac;
  const f = new Foliation({ userData, safeStorage: safe, env: { TETHER_FOLIATION_URL: fake.url }, now: fake.now, log: (l) => logs.push(l), clientName: 'Tether on Test Mac', minPollMs: 10, retryMinMs: 50, retryMaxMs: 200, bridgeRemintGapMs: 0, macRunnerId: () => mac?.cloudRunnerId(), macStatus: () => mac?.status() });
  mac = new MacOnWeb({ foliation: f, upstreamsDir, computerName: "Gavin's MacBook Pro", hostName: 'Gavins-MacBook-Pro', runnerUpstreams: () => upstreams, now: fake.now, log: (l) => logs.push(l), retryMinMs: 50, retryMaxMs: 200, ...mo });
  f.on('changed', () => mac.loginChanged());
  mac.on('changed', () => f.changed());
  cleanup.push(async () => {
    mac.stop();
    f.stop();
    await fake.close();
    rmSync(userData, { recursive: true, force: true });
  });
  const s = { fake, f, mac, userData, logs, file: join(upstreamsDir, 'cloud.json'), cloud: join(userData, 'cloud.json'), state: join(userData, 'foliation-state.json') };
  if (picked) mac.save({ want: true, wantApp: 'acme/tether' });
  f.start();
  mac.start();
  if (signIn) {
    await f.signIn('https://tether--acme.localhost');
    await until('signed in', () => f.state === 'signedIn' && existsSync(s.cloud));
  }
  return s;
}

const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
const live = (fake) => [...fake.svc.values()].map((x) => x.name).sort();
const reqs = (fake, method, re) => fake.requests.filter((r) => r.method === method && re.test(r.path));
/** This Mac's hello as the local server lists it, with its web app upstream. */
const hello = (label, extra = {}) => ({ id: 'runner-local', name: 'Local', upstreams: [{ kind: 'cloud', label, connected: true, ...extra }] });
const onWeb = (s) => until('this Mac on the web app', () => existsSync(s.file) && !s.mac.busy);

test('the slug and the token name: LocalHostName cleaned, at most 29 characters, the name at most 40', () => {
  assert.equal(macSlug('Gavins-MacBook-Pro'), 'gavins-macbook-pro');
  assert.equal(macSlug("Café's  Mac mini (2)"), 'cafe-s-mac-mini-2');
  assert.equal(macSlug('---'), 'mac');
  assert.equal(macSlug(''), 'mac');
  assert.equal(macSlug('日本語'), 'mac');
  const long = macSlug('A-Very-Long-Computer-Name-That-Goes-On-And-On');
  assert.ok(long.length <= 29 && !long.endsWith('-'), long);
  assert.equal(macSlug('abcdefghijklmnopqrstuvwxyzab-cd'), 'abcdefghijklmnopqrstuvwxyzab');
  assert.equal(tokenName('gavins-macbook-pro'), NAME);
  assert.equal(tokenName('gavins-macbook-pro', 2), `${NAME}-2`);
  for (const slug of [long, 'x'.repeat(29), 'abcdefghijklmnopqrstuvwxyzab']) {
    for (let n = 1; n <= 9; n++) {
      const t = tokenName(slug, n);
      assert.match(t, /^runner-mac-[a-z0-9][a-z0-9-]*$/);
      assert.ok(t.length <= 40, t);
      assert.match(t, /^[a-z0-9][a-z0-9-]{0,39}$/, 'a Foliation service token name');
      assert.match(t, /^runner-[a-z0-9-]{1,40}$/, "the runner's cloud id (upstreams.ts RUNNER_ID)");
    }
  }
  assert.equal(tokenName('x'.repeat(29), 2), `runner-mac-${'x'.repeat(27)}-2`);
  assert.ok(localHostName().length > 0);
  assert.equal(PREFIX, 'runner-mac-');
});

test('signed in: nothing joins until the person picks This Mac; closing the checklist leaves it so; the checklist ticked puts it on', async () => {
  const s = await setup({ picked: false });
  await s.mac.kick();
  await sleep(50);
  assert.ok(!existsSync(s.file));
  assert.equal(reqs(s.fake, 'POST', /\/service-tokens$/).length, 0);
  let st = s.f.status().mac;
  assert.equal(st.want, false);
  assert.equal(st.undecided, true);
  assert.equal(st.state, 'off');
  assert.equal(read(s.cloud).macRunnerId, undefined);
  // The checklist confirmed with This Mac ticked (or the toggle turned on): now it joins.
  await s.mac.setWant(true);
  await onWeb(s);
  assert.equal(reqs(s.fake, 'POST', /\/service-tokens$/).length, 1);
  st = s.f.status().mac;
  assert.equal(st.want, true);
  assert.equal(st.undecided, undefined);

  // Confirmed with This Mac unticked: off, decided, nothing made.
  const u = await setup({ picked: false });
  await u.mac.setWant(false);
  assert.equal(u.f.status().mac.want, false);
  assert.equal(u.f.status().mac.undecided, undefined);
  await u.mac.kick();
  assert.ok(!existsSync(u.file));
  assert.equal(reqs(u.fake, 'POST', /\/service-tokens$/).length, 0);
});

test('sign out taking the Mac off asks again at the next sign-in; kept on the web app, it stays picked', async () => {
  const s = await setup();
  await onWeb(s);
  await s.mac.signOut();
  assert.equal(s.f.status().mac.undecided, true);
  await s.f.signIn('https://tether--acme.localhost');
  await until('signed in', () => s.f.state === 'signedIn' && existsSync(s.cloud));
  await s.mac.kick();
  assert.ok(!existsSync(s.file), 'nothing joins before the checklist');
  assert.equal(reqs(s.fake, 'POST', /\/service-tokens$/).length, 1);
  assert.equal(s.f.status().mac.undecided, true);

  const t = await setup();
  await onWeb(t);
  await t.mac.signOut({ takeOff: false });
  assert.equal(t.f.status().mac.want, true);
  assert.equal(t.f.status().mac.undecided, undefined);

  // A token held from before the person had to pick (an older build): kept on as it is, not taken off.
  const o = await setup();
  await onWeb(o);
  const saved = read(o.state);
  delete saved.mac.want;
  writeFileSync(o.state, JSON.stringify(saved));
  await o.mac.kick();
  assert.ok(existsSync(o.file));
  assert.equal(o.f.status().mac.want, true);
  assert.equal(o.f.status().mac.undecided, undefined);
});

test('a lost request left from before (its pending entry) never puts the Mac on at sign-in: its token is found and revoked, nothing made', async () => {
  const s = await setup({ signIn: false, picked: false });
  // A create whose answer was lost, still pending after a sign-out that couldn't reach Foliation.
  s.fake.svc.set('lost', { app: 'acme/tether', name: NAME, role: 'editor', createdAt: s.fake.now(), expiresAt: s.fake.now() + 365 * DAY, token: 'fol_svc_lostlostlostlostlost' });
  s.mac.save({ pending: { name: NAME, org: 'acme', slug: 'tether', at: s.fake.now() } });
  assert.equal(s.mac.status().undecided, true);
  await s.f.signIn('https://tether--acme.localhost');
  await until('the lost token revoked', () => !s.fake.svc.has('lost') && !read(s.state).mac?.pending && !s.mac.busy);
  assert.ok(!existsSync(s.file));
  assert.equal(reqs(s.fake, 'POST', /\/service-tokens$/).length, 0);
  assert.equal(s.f.status().mac.undecided, true);
  assert.equal(s.f.status().mac.want, false);
});

test('picked: a runner-mac token (editor, 365 days) in the runner\'s file, mode 600, and its id in cloud.json', async () => {
  const s = await setup();
  await onWeb(s);
  const created = reqs(s.fake, 'POST', /\/service-tokens$/);
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].body, { name: NAME, role: 'editor', expires_in_days: 365 });
  const file = read(s.file);
  assert.deepEqual(Object.keys(file).sort(), ['kind', 'label', 'name', 'runnerId', 'token', 'url']);
  assert.equal(file.kind, 'cloud');
  assert.equal(file.url, APP);
  assert.equal(file.label, '127.0.0.1:1');
  assert.equal(file.runnerId, NAME);
  assert.equal(file.name, "Gavin's MacBook Pro");
  assert.match(file.token, /^fol_svc_/);
  assert.deepEqual(s.fake.svcValid(file.token), { name: NAME, app: 'acme/tether' });
  assert.equal(statSync(s.file).mode & 0o777, 0o600);
  assert.equal(statSync(join(s.file, '..')).mode & 0o777, 0o700);
  // The bridge hides this Mac's cloud entry.
  await until('cloud.json names the Mac', () => read(s.cloud).macRunnerId === NAME);
  // Kept without the secret.
  const st = read(s.state).mac;
  assert.equal(st.token.name, NAME);
  assert.equal(typeof st.token.id, 'string');
  assert.ok(st.token.expiresAt > s.fake.now() + 364 * DAY);
  assert.doesNotMatch(readFileSync(s.state, 'utf8'), /fol_/);
  // What the window sees: never a token.
  const status = s.f.status();
  assert.equal(status.mac.want, true);
  assert.equal(status.mac.onWeb, true);
  assert.equal(status.mac.runnerId, NAME);
  assert.equal(status.mac.name, "Gavin's MacBook Pro");
  assert.doesNotMatch(JSON.stringify(status), /fol_(svc|pat|rt|uat)_/);
  // Nothing more to do: a second look changes nothing.
  await s.mac.kick();
  assert.equal(reqs(s.fake, 'POST', /\/service-tokens$/).length, 1);
});

test('the status follows This Mac\'s hello: connecting, connected, waiting for a restart, runner off, revoked (not right after a new token)', async () => {
  let upstreams = false;
  const s = await setup({ mac: { runnerUpstreams: () => upstreams } });
  await onWeb(s);
  const label = read(s.file).label;
  assert.equal(s.mac.status().state, 'connecting', 'nothing heard from the runner yet');
  s.mac.runnerInfo({ id: 'runner-local', name: 'Local' });
  assert.equal(s.mac.status().state, 'waitingRestart', 'a runner started before TETHER_UPSTREAMS_DIR');
  upstreams = true;
  assert.equal(s.mac.status().state, 'connecting', 'it reads the folder within 5 s');
  s.mac.runnerInfo(hello(label, { connected: false }));
  assert.equal(s.mac.status().state, 'connecting');
  s.mac.runnerInfo(hello(label));
  assert.equal(s.mac.status().state, 'connected');
  assert.equal(s.f.status().mac.state, 'connected');
  s.mac.runnerInfo(undefined);
  assert.equal(s.mac.status().state, 'runnerOff');
  // Just minted: a token_revoked is the old token's close (the runner redials within 5 s).
  s.mac.runnerInfo(hello(label, { connected: false, error: 'token_revoked' }));
  assert.equal(s.mac.status().state, 'connecting');
  s.fake.advance(3 * 60_000);
  assert.equal(s.mac.status().state, 'revoked');
  // Another upstream's label isn't this one.
  s.mac.runnerInfo(hello('elsewhere.example', { error: 'token_revoked' }));
  assert.equal(s.mac.status().state, 'connecting');
});

test('a revoked token: shown, never replaced on its own; Reconnect makes a new one under the same name', async () => {
  const s = await setup();
  await onWeb(s);
  const first = read(s.file).token;
  s.fake.revokeService(NAME);
  s.fake.advance(5 * 60_000);
  const label = read(s.file).label;
  s.mac.runnerInfo(hello(label, { connected: false, error: 'token_revoked' }));
  assert.equal(s.f.status().mac.state, 'revoked');
  await s.mac.kick();
  assert.equal(read(s.file).token, first, 'not replaced without the person');
  await s.mac.retry();
  const now = read(s.file);
  assert.notEqual(now.token, first);
  assert.equal(now.runnerId, NAME);
  assert.deepEqual(s.fake.svcValid(now.token), { name: NAME, app: 'acme/tether' });
  assert.deepEqual(live(s.fake), [NAME]);
});

test('the toggle: off removes the file first, then revokes the token; on makes a new one', async () => {
  const s = await setup();
  await onWeb(s);
  const order = [];
  s.fake.hooks.onRequest = (r) => r.method === 'DELETE' && order.push(existsSync(s.file) ? 'revoke with file' : 'revoke after file');
  await s.mac.setWant(false);
  assert.ok(!existsSync(s.file));
  assert.deepEqual(order, ['revoke after file']);
  assert.deepEqual(live(s.fake), []);
  assert.equal(s.f.status().mac.want, false);
  assert.equal(s.f.status().mac.state, 'off');
  // Stays off across launches and sign-ins.
  await s.mac.kick();
  assert.ok(!existsSync(s.file));
  await s.mac.setWant(true);
  assert.ok(existsSync(s.file));
  assert.deepEqual(live(s.fake), [NAME]);
});

test('name_taken: the next name when this Mac doesn\'t hold the taken one; its own old token is revoked first and the name kept', async () => {
  const s = await setup({ signIn: false });
  // Someone else's token with this Mac's name (another Mac called the same).
  s.fake.svc.set('other', { app: 'acme/tether', name: NAME, role: 'editor', expiresAt: s.fake.now() + DAY, token: 'fol_svc_otherotherotherother' });
  await s.f.signIn('https://tether--acme.localhost');
  await until('on the web', () => existsSync(s.file));
  assert.equal(read(s.file).runnerId, `${NAME}-2`);
  assert.ok(s.fake.svc.has('other'), 'never revokes a token it doesn\'t hold');
  // Its own token without its file (a crash between the two): revoked by id, the name kept.
  const id = read(s.state).mac.token.id;
  rmSync(s.file);
  await s.mac.kick();
  assert.equal(read(s.file).runnerId, `${NAME}-2`);
  assert.ok(!s.fake.svc.has(id), 'the old one is revoked');
  assert.deepEqual(reqs(s.fake, 'DELETE', /service-tokens/).map((x) => x.path), [`/api/v1/orgs/acme/apps/tether/service-tokens/${id}`]);
});

test('every name taken, and the 20-token limit: said, with the web app\'s tokens; Try again once one is free', async () => {
  const s = await setup({ signIn: false });
  for (let i = 0; i < 20; i++) s.fake.svc.set(`t${i}`, { app: 'acme/tether', name: `runner-host-${i}`, role: 'editor', expiresAt: s.fake.now() + DAY, token: `fol_svc_${'x'.repeat(20)}${i}` });
  await s.f.signIn('https://tether--acme.localhost');
  await until('the limit said', () => s.mac.status().state === 'problem');
  const st = s.f.status().mac;
  assert.match(st.message, /already has the most service tokens Foliation allows \(20\)/);
  assert.equal(st.tokens.length, 20);
  assert.ok(st.tokens.includes('runner-host-3'));
  // No tight loop: a refusal waits for the person.
  const before = s.fake.requests.length;
  await sleep(300);
  assert.equal(s.fake.requests.length, before);
  s.fake.svc.delete('t3');
  await s.mac.retry();
  assert.equal(read(s.file).runnerId, NAME);
  assert.equal(s.mac.status().message, undefined);
  // Every name taken.
  const t = await setup({ signIn: false });
  for (let n = 1; n <= 9; n++) t.fake.svc.set(`n${n}`, { app: 'acme/tether', name: tokenName('gavins-macbook-pro', n), role: 'editor', expiresAt: t.fake.now() + DAY, token: `fol_svc_${'y'.repeat(20)}${n}` });
  await t.f.signIn('https://tether--acme.localhost');
  await until('all taken said', () => t.mac.status().state === 'problem');
  assert.match(t.mac.status().message, /already has runner tokens named runner-mac-gavins-macbook-pro to runner-mac-gavins-macbook-pro-9/);
});

test('refusals: not an owner, service tokens off for the org: said, not retried on their own', async () => {
  const s = await setup({ signIn: false });
  // Only an owner can approve the app grant; the person stops being one after approving it.
  s.fake.hooks.onRequest = (e) => {
    if (e.method === 'POST' && e.path.endsWith('/service-tokens')) s.fake.apps.get('acme/tether').role = 'editor';
  };
  await s.f.signIn('https://tether--acme.localhost');
  await until('refused', () => s.mac.status().state === 'problem');
  assert.equal(s.mac.status().message, 'Only an owner of acme/tether can put a computer on it.');
  s.fake.hooks.onRequest = undefined;
  s.fake.apps.get('acme/tether').role = 'owner';
  s.fake.options.serviceTokens = 'disabled';
  await assert.rejects(s.mac.retry(), /Service tokens are turned off for acme/);
  s.fake.options.serviceTokens = 'allowed';
  await s.mac.retry();
  assert.ok(existsSync(s.file));
});

test('rotation 30 days before it runs out: Foliation\'s rotate, same name, a new token in the file; without rotate, revoke and create', async () => {
  const s = await setup();
  await onWeb(s);
  const first = read(s.file).token;
  // (The token's expiry is moved rather than the clock: a Foliation login lasts 90 days at most.)
  const expireIn = (ms) => s.mac.save({ token: { ...read(s.state).mac.token, expiresAt: s.fake.now() + ms } });
  expireIn(31 * DAY);
  await s.mac.kick();
  assert.equal(reqs(s.fake, 'POST', /\/rotate$/).length, 0, 'not yet (31 days left)');
  expireIn(29 * DAY);
  await s.mac.kick();
  assert.equal(reqs(s.fake, 'POST', /\/rotate$/).length, 1);
  const second = read(s.file);
  assert.notEqual(second.token, first);
  assert.equal(second.runnerId, NAME);
  assert.deepEqual(live(s.fake), [NAME]);
  assert.ok(read(s.state).mac.token.expiresAt > s.fake.now() + 364 * DAY);
  assert.equal(s.fake.svcValid(first), undefined, 'the old one stops');
  // A Foliation without rotate.
  s.fake.options.rotate = false;
  expireIn(DAY);
  await s.mac.kick();
  const third = read(s.file);
  assert.notEqual(third.token, second.token);
  assert.equal(third.runnerId, NAME);
  assert.deepEqual(live(s.fake), [NAME]);
});

test('Foliation unreachable: tried again with backoff, never in a tight loop; then on the web', async () => {
  const s = await setup({ signIn: false, mac: { retryMinMs: 100, retryMaxMs: 400 } });
  await s.f.signIn('https://tether--acme.localhost');
  await until('signed in', () => s.f.state === 'signedIn' && existsSync(s.cloud));
  // (it may already be on the web; start over with Foliation down)
  await s.mac.setWant(false);
  s.fake.options.down = true;
  const p = s.mac.setWant(true);
  await p.catch(() => {});
  await until('the problem said', () => /Trying again/.test(s.mac.status().message ?? ''));
  const start = s.fake.requests.length;
  await sleep(700);
  // 100, 200, 400 ms: a handful, not hundreds (the fake counts refused requests too).
  assert.ok(s.fake.requests.length - start <= 8, `${s.fake.requests.length - start} requests`);
  s.fake.options.down = false;
  await until('on the web', () => existsSync(s.file), 3000);
});

test('sign out: the Mac\'s token revoked and its file gone before the login is revoked; unticked, the Mac stays on the web', async () => {
  const s = await setup();
  await onWeb(s);
  const tokenId = read(s.state).mac.token.id;
  await s.mac.signOut();
  const order = s.fake.requests.filter((r) => r.method === 'DELETE').map((r) => r.path);
  assert.deepEqual(order, [`/api/v1/orgs/acme/apps/tether/service-tokens/${tokenId}`, '/api/v1/cli/token']);
  assert.ok(!existsSync(s.file));
  assert.deepEqual(live(s.fake), []);
  assert.equal(s.f.state, 'signedOut');
  assert.equal(s.f.status().mac.onWeb, false);

  // Unticked: the file and the token stay; the page says the Mac is still on the web app.
  const t = await setup();
  await onWeb(t);
  const token = read(t.file).token;
  await t.mac.signOut({ takeOff: false });
  assert.equal(t.f.state, 'signedOut');
  assert.equal(read(t.file).token, token);
  assert.deepEqual(t.fake.svcValid(token), { name: NAME, app: 'acme/tether' });
  const st = t.f.status();
  assert.equal(st.mac.onWeb, true);
  assert.equal(st.mac.host, '127.0.0.1:1');
  // Taken off while signed out: the file goes now, the token is revoked at the next sign-in.
  await t.mac.takeOffNow();
  assert.ok(!existsSync(t.file));
  assert.deepEqual(t.f.status().mac.unrevoked, [NAME]);
  assert.equal(t.f.status().mac.want, false, 'taken off means off, also after the next sign-in');
  await t.f.signIn('https://tether--acme.localhost');
  await until('the old token revoked', () => t.fake.svcValid(token) === undefined && !t.f.status().mac.unrevoked);
  assert.ok(!existsSync(t.file));
});

test('the login ends elsewhere: the Mac stays on the web app; signed in again, the same token goes on', async () => {
  const s = await setup();
  await onWeb(s);
  const token = read(s.file).token;
  s.fake.revokeFamily();
  s.fake.advance(25 * 3_600_000);
  void s.f.retry();
  await until('signed out', () => s.f.state === 'signedOut');
  assert.equal(read(s.file).token, token);
  assert.equal(s.f.status().mac.onWeb, true);
  assert.match(s.f.status().reason, /^refresh_/);
  await s.f.signIn('https://tether--acme.localhost');
  await until('signed in', () => s.f.state === 'signedIn' && existsSync(s.cloud));
  await s.mac.kick();
  assert.equal(read(s.file).token, token, 'kept: it is this Mac\'s and still valid');
  assert.equal(reqs(s.fake, 'POST', /\/service-tokens$/).length, 1);
});

test('a token of another web app (signed in to a new one): revoked there; picked again for this one before a new one here', async () => {
  const s = await setup({ fake: { orgs: [{ slug: 'acme' }, { slug: 'labs' }], apps: [{ org: 'acme', slug: 'tether', url: APP }, { org: 'labs', slug: 'tether', url: 'http://127.0.0.1:2' }] } });
  await onWeb(s);
  const old = read(s.state).mac.token;
  await s.mac.signOut({ takeOff: false });
  // A full login (no address: it may revoke in either app), then the other web app picked.
  await s.f.signIn('');
  await until('asked to pick', () => s.f.state === 'needsApp');
  await s.f.chooseApp('labs/tether');
  // The pick was for acme/tether: off that one, and asked again here (nothing made before).
  await until('off the old web app', () => !existsSync(s.file) && !s.fake.svc.has(old.id) && !s.mac.busy);
  assert.equal(s.f.status().mac.undecided, true);
  assert.equal(reqs(s.fake, 'POST', /\/service-tokens$/).length, 1);
  await s.mac.setWant(true);
  await until('on the new web app', () => existsSync(s.file) && read(s.file).url === 'http://127.0.0.1:2' && !s.mac.busy);
  assert.ok(!s.fake.svc.has(old.id), 'the old web app\'s token is revoked');
  assert.deepEqual([...s.fake.svc.values()].map((x) => x.app), ['labs/tether']);
});

test('Foliation lists revoked tokens for 30 days (status revoked): never taken for live; a rotate leaves the old one revoked', async () => {
  const s = await setup();
  await onWeb(s);
  const t = read(s.state).mac.token;
  const r = await s.f.authed('POST', `/orgs/acme/apps/tether/service-tokens/${t.id}/rotate`, { body: { expires_in_days: 365 } });
  assert.equal(r.status, 201);
  assert.equal(r.json.name, t.name);
  const list = (await s.f.authed('GET', '/orgs/acme/apps/tether/service-tokens')).json;
  assert.deepEqual(list.map((x) => [x.id, x.status]), [[r.json.id, 'live'], [t.id, 'revoked']]);
  assert.equal(await s.mac.live(t), false, 'the revoked row is not live');
  assert.equal(await s.mac.live({ ...t, id: r.json.id }), true);
  s.fake.revokeService(t.name);
  assert.equal(await s.mac.live({ ...t, id: r.json.id }), false);
  // A name is free again once its token is revoked.
  const again = await s.f.authed('POST', '/orgs/acme/apps/tether/service-tokens', { body: { name: t.name, role: 'editor', expires_in_days: 365 } });
  assert.equal(again.status, 201);
});

test('nothing happens signed out, or before a web app is chosen', async () => {
  const s = await setup({ signIn: false });
  await s.mac.kick();
  assert.ok(!existsSync(s.file));
  assert.equal(s.f.status().mac.state, 'off');
  assert.equal(s.fake.requests.length, 0);
  await assert.rejects(s.mac.setWant(true), /Sign in to Foliation first/);
});

test('sign out while a token is being made: the mint finishes first and is taken off; nothing is left on Foliation', async () => {
  const s = await setup({ signIn: false, fake: { svcDelayMs: 300 } });
  await s.f.signIn('https://tether--acme.localhost');
  await until('the create under way', () => reqs(s.fake, 'POST', /\/service-tokens$/).length === 1);
  assert.ok(!existsSync(s.file), 'not there yet');
  await s.mac.signOut();
  assert.equal(s.f.state, 'signedOut');
  assert.ok(!existsSync(s.file));
  assert.deepEqual(live(s.fake), []);
  const order = s.fake.requests.filter((r) => r.method === 'DELETE').map((r) => r.path.replace(/[0-9a-f-]{36}$/, '<id>'));
  assert.deepEqual(order, ['/api/v1/orgs/acme/apps/tether/service-tokens/<id>', '/api/v1/cli/token']);
  // Nothing queued after the sign-out puts it back.
  await s.mac.kick();
  assert.ok(!existsSync(s.file));
});

test('the file doesn\'t hold the saved token (a crash between a rotation\'s save and the file): replaced, the saved one revoked', async () => {
  const s = await setup();
  await onWeb(s);
  const before = read(s.file).token;
  const t = read(s.state).mac.token;
  assert.match(t.hash, /^[0-9a-f]{16}$/);
  s.mac.save({ token: { ...t, hash: '0123456789abcdef' } });
  await s.mac.kick();
  assert.notEqual(read(s.file).token, before);
  assert.equal(read(s.file).runnerId, NAME);
  assert.ok(!s.fake.svc.has(t.id), 'the saved one is revoked');
  assert.deepEqual(live(s.fake), [NAME]);
});

test('a create whose answer was lost: its token is found by name and time and revoked; the name stays this Mac\'s, one token left', async () => {
  const s = await setup({ signIn: false, fake: { loseAnswer: 1 } });
  await s.f.signIn('https://tether--acme.localhost');
  await until('on the web', () => existsSync(s.file) && !s.mac.busy && !read(s.state).mac.pending, 5000);
  assert.equal(read(s.file).runnerId, NAME);
  assert.deepEqual(live(s.fake), [NAME]);
  assert.deepEqual(s.fake.svcValid(read(s.file).token), { name: NAME, app: 'acme/tether' });
  // Someone else's token of that name made at another time is never taken for this Mac's.
  const t = await setup({ signIn: false });
  t.fake.svc.set('other', { app: 'acme/tether', name: NAME, role: 'editor', createdAt: t.fake.now() - DAY, expiresAt: t.fake.now() + DAY, token: 'fol_svc_otherotherotherother' });
  t.mac.save({ pending: { name: NAME, org: 'acme', slug: 'tether', at: t.fake.now() } });
  await t.f.signIn('https://tether--acme.localhost');
  await until('on the web', () => existsSync(t.file) && !t.mac.busy);
  assert.equal(read(t.file).runnerId, `${NAME}-2`);
  assert.ok(t.fake.svc.has('other'));
});

test('a rotation whose answer was lost: the token it made is found and revoked, one token left under the name', async () => {
  const s = await setup();
  await onWeb(s);
  s.mac.save({ token: { ...read(s.state).mac.token, expiresAt: s.fake.now() + 29 * DAY } });
  s.fake.options.loseAnswer = 1;
  await s.mac.kick();
  await until('settled', () => !s.mac.busy && !read(s.state).mac.pending && read(s.state).mac.token.expiresAt > s.fake.now() + 300 * DAY, 5000);
  assert.equal(read(s.file).runnerId, NAME);
  assert.deepEqual(live(s.fake), [NAME]);
  assert.deepEqual(s.fake.svcValid(read(s.file).token), { name: NAME, app: 'acme/tether' });
});

test('toggled off with a lost create pending: that token is found and revoked too', async () => {
  const s = await setup({ signIn: false, fake: { loseAnswer: 1 }, mac: { retryMinMs: 60_000 } });
  await s.f.signIn('https://tether--acme.localhost');
  await until('the lost create', () => existsSync(s.state) && !!read(s.state).mac?.pending && /Trying again/.test(s.mac.status().message ?? ''));
  assert.deepEqual(live(s.fake), [NAME], 'made, its answer lost');
  await s.mac.setWant(false);
  assert.deepEqual(live(s.fake), []);
  assert.equal(read(s.state).mac.pending, undefined);
});

test('Foliation unreachable before the first token: the toggle can still be turned off, and stays off', async () => {
  const s = await setup({ signIn: false, mac: { retryMinMs: 100, retryMaxMs: 200 } });
  s.fake.options.serviceTokens = 'allowed';
  s.fake.options.down = false;
  await s.f.signIn('https://tether--acme.localhost');
  await until('signed in', () => s.f.state === 'signedIn');
  // From here Foliation answers nothing for service tokens.
  s.fake.options.status = 503;
  await s.mac.setWant(false);
  await s.mac.setWant(true).catch(() => {});
  await until('trying again', () => /Trying again/.test(s.mac.status().message ?? ''));
  assert.equal(s.mac.status().busy, false, 'nothing under way between tries: the toggle works');
  await s.mac.setWant(false);
  s.fake.options.status = 0;
  await sleep(500);
  assert.ok(!existsSync(s.file));
  assert.deepEqual(live(s.fake), []);
});

test('a token revoked while the runner was away (refused at the upgrade, no 4401): Foliation is asked, and it shows as revoked', async () => {
  const s = await setup({ mac: { deadCheckMs: 50 } });
  await onWeb(s);
  const label = read(s.file).label;
  s.fake.advance(5 * 60_000);
  s.mac.runnerInfo(hello(label, { connected: false }));
  await sleep(300);
  assert.equal(s.mac.status().state, 'connecting', 'still live: just down');
  s.fake.revokeService(NAME);
  s.fake.advance(6 * 60_000);
  s.mac.runnerInfo(undefined);
  s.mac.runnerInfo(hello(label, { connected: false }));
  await until('revoked', () => s.mac.status().state === 'revoked');
  await s.mac.retry();
  assert.equal(s.mac.status().state, 'connecting');
  assert.deepEqual(live(s.fake), [NAME]);
});

test('near its end and revoked elsewhere: not rotated into a new one without the person', async () => {
  const s = await setup();
  await onWeb(s);
  s.mac.save({ token: { ...read(s.state).mac.token, expiresAt: s.fake.now() + 29 * DAY } });
  s.fake.revokeService(NAME);
  await s.mac.kick();
  assert.deepEqual(live(s.fake), [], 'nothing new made');
  s.mac.runnerInfo(hello(read(s.file).label, { connected: false }));
  assert.equal(s.mac.status().state, 'revoked');
});

test('a token kept from another Foliation is not reused for this one', async () => {
  const s = await setup();
  await onWeb(s);
  const t = read(s.state).mac.token;
  assert.equal(t.baseUrl, s.fake.url);
  s.mac.save({ token: { ...t, baseUrl: 'https://other.foliation.example' } });
  await s.mac.kick();
  assert.notEqual(read(s.state).mac.token.id, t.id);
  assert.equal(read(s.state).mac.token.baseUrl, s.fake.url);
});
