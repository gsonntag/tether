// Own-mode hosts on Foliation (PR T6, docs/notes/foliation-signin.md §5 rows "Own mode, no other
// runner" and "Own mode plus tether-runner"): the host scripts' text (no systemctl change of
// tether-runner outside the guided move's assisted terminals; the token on stdin only), ids that can
// name a web app token (never runner-mac-…), hosts' service tokens against the fake Foliation, and
// HostManager.moveOwn / leaveWebApp / the guided steps' gating with a fake SSH host and app client.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const scripts = require('../electron/host-scripts.cjs');
const assist = require('../electron/host-assist.cjs');
const { HostManager, runnerIdFor, webRunnerIdFor } = require('../electron/hosts.cjs');
const { HostWebTokens, webTokenName } = require('../electron/host-web.cjs');
const { Foliation } = require('../electron/foliation.cjs');
const { ensureToken } = require('../electron/secrets.cjs');
const { startFakeFoliation } = require('./helpers/fake-foliation.cjs');

const INSTANCE = 'a'.repeat(32);
const OWN = 'h_00000000000000c1';
const WEB = 'tether--acme.foliation.dev';
const SECRET = 'fol_svc_0123456789abcdef0123';

// ---- the scripts' text -----------------------------------------------------------------------

/** systemctl changing a unit (not just asking whether it is active). */
const SYSTEMCTL_CHANGE = /systemctl[^\n]*\b(stop|start|restart|reload|enable|disable|kill|daemon-reload|mask|try-restart)\b/;

/** Every script this app sends to a host outside the assisted terminals, built with valid values. */
function everyHostScript() {
  const home = '/home/t';
  const endpoint = { url: 'https://x.example', token: SECRET, kind: 'cloud', label: 'x.example' };
  return {
    probe: scripts.PROBE_SCRIPT,
    ownerCheck: scripts.ownerCheck(INSTANCE),
    bunFinalize: scripts.bunFinalizeScript(INSTANCE),
    runtimeFinalize: scripts.runtimeFinalizeScript(INSTANCE),
    endpoint: scripts.endpointScript({ socket: `${home}/.tether/run/app.sock`, token: 't' }, INSTANCE),
    installService: scripts.installServiceScript({ home, runtimeId: 'dev-1', bun: `${home}/.tether/bun/1.2.3/bun`, mode: 'systemd', runnerId: 'runner-own', name: 'Own', env: scripts.runnerEnvFor({ home, runnerId: 'runner-own', path: '/usr/bin', upstreams: true }), instance: INSTANCE }),
    ensure: scripts.ensureScript(INSTANCE, { clear: true }),
    remove: scripts.removeScript(INSTANCE),
    join: scripts.joinScript({ instance: INSTANCE, endpoint: { socket: 's', token: 't', kind: 'desktop', label: 'l', instance: INSTANCE } }),
    guestCheck: scripts.guestCheckScript(INSTANCE, { clear: true }),
    leave: scripts.leaveScript(INSTANCE),
    retireOwn: scripts.retireOwnScript(INSTANCE),
    cloudUpstream: scripts.cloudUpstreamScript({ instance: INSTANCE, endpoint }),
    cloudLeave: scripts.cloudLeaveScript(INSTANCE),
    log: scripts.LOG_SCRIPT,
  };
}

test('no host script outside the guided move changes tether-runner or ~/tether-prod; only the move steps do, behind Enter', () => {
  for (const [name, text] of Object.entries(everyHostScript())) {
    for (const line of text.split('\n')) {
      // This app's own unit (tether-desktop-runner) is its to start and stop; the web app's tether-runner never.
      if (SYSTEMCTL_CHANGE.test(line)) assert.ok(!/tether-runner(?![-\w])/.test(line.replace(/tether-desktop-runner/g, '')) && !/\$svc|"\$\{?svc/.test(line), `${name}: ${line}`);
      if (/systemctl/.test(line) && /tether-runner(?!-)/.test(line.replace(/tether-desktop-runner/g, ''))) assert.match(line, /is-active --quiet/, `${name}: only asks: ${line}`);
    }
    assert.ok(!/tether-prod/.test(text), `${name}: never ~/tether-prod`);
  }
  // The web app's own scripts that write its token there: no systemctl, launchctl or kill at all.
  for (const name of ['cloudUpstream', 'cloudLeave']) {
    const text = everyHostScript()[name];
    assert.ok(!/systemctl|launchctl|\bkill\b/.test(text), `${name}: starts and stops nothing`);
  }
  // The guided move: these are the scripts that do touch tether-runner, each only in an assisted terminal.
  for (const [step, text] of Object.entries(assist.MOVE_SCRIPTS)) {
    assert.ok(/systemctl --user (stop|start) tether-runner/.test(text) || /tether-prod/.test(text), `${step} is a tether-runner or ~/tether-prod step`);
    const c = assist.assistedCommand(step, { alias: 'devbox' });
    assert.equal(c.file, '/bin/sh');
    assert.equal(c.args[0], '-c');
    assert.equal(c.args[1], assist.ENTER_WRAPPER);
    // The wrapper prints the script (as data, $2) and waits for Enter before it runs anything.
    assert.ok(assist.ENTER_WRAPPER.indexOf('read -r answer || exit 130') < assist.ENTER_WRAPPER.indexOf('exec "$@"'));
    assert.ok(!/systemctl/.test(assist.ENTER_WRAPPER));
    assert.equal(c.args[4], text, 'the script shown is the one sent');
    assert.equal(c.args[5], 'ssh');
    assert.equal(c.args.at(-3), 'sh');
    assert.equal(c.args.at(-2), '-c');
    assert.equal(c.args.at(-1), `'${text.replace(/'/g, "'\\''")}'`);
    assert.ok(c.args.includes('devbox'));
    assert.equal(c.script, text);
  }
  assert.throws(() => assist.assistedCommand('move_stop', { alias: '-oProxyCommand=x' }));
  assert.throws(() => assist.assistedCommand('move_everything', { alias: 'devbox' }), /Invalid fix/);
});

test("the web app's file goes on stdin through mktemp, chmod 600 and a checked rename; the probe sees TETHER_UPSTREAMS_DIR", () => {
  const t = everyHostScript().cloudUpstream;
  // Ownership first (another computer's install: nothing written), then the runner must say it takes more apps.
  assert.ok(t.indexOf('result=other') < t.indexOf('nodiscovery'));
  assert.ok(t.indexOf('nodiscovery') < t.indexOf('mktemp'));
  assert.match(t, /tmp=\$\(mktemp "\.\/cloud\.tmp\.XXXXXX"\)/);
  assert.match(t, /chmod 600 "\$tmp"/);
  assert.ok(t.lastIndexOf('\nhere\n') < t.indexOf('mv -f "$tmp" "./cloud.json"'), 'the folder checked again right before the rename');
  assert.ok(t.includes(SECRET), 'the token is in the script (stdin), never an argument');
  assert.throws(() => scripts.cloudUpstreamScript({ instance: INSTANCE, endpoint: { token: "x'; rm -rf ~; '" } }), /invalid endpoint/);
  assert.equal(scripts.ownUpstreamsDir('/home/t'), '/home/t/.tether/config/upstreams.d');
  assert.match(scripts.PROBE_SCRIPT, /grep -q '\^TETHER_UPSTREAMS_DIR=' "\$d\/runner\.env".*installedUpstreams=yes/);
  // runner.env: TETHER_UPSTREAMS_DIR only when asked (a restart is a person's choice).
  const env = (upstreams) => scripts.runnerEnvFor({ home: '/home/t', runnerId: 'runner-own', path: '/usr/bin', upstreams });
  assert.equal(env(true).TETHER_UPSTREAMS_DIR, '1');
  assert.equal(env(false).TETHER_UPSTREAMS_DIR, undefined);
});

test('ids: never runner-mac-… for a host; an old one gets runner-host-…; every id names a Foliation token', () => {
  assert.equal(runnerIdFor('mac-mini.lan', new Set()), 'runner-host-mac-mini');
  assert.equal(runnerIdFor('Mac', new Set()), 'runner-host-mac');
  assert.equal(runnerIdFor('macbox', new Set()), 'runner-macbox');
  assert.equal(webRunnerIdFor('runner-mac-mini', new Set()), 'runner-host-mac-mini');
  assert.equal(webRunnerIdFor('runner-mac', new Set()), 'runner-host-mac');
  assert.equal(webRunnerIdFor('runner-mac-mini', new Set(['runner-host-mac-mini'])), 'runner-host-mac-mini-2');
  const long = webRunnerIdFor(`runner-${'a'.repeat(32)}-2`, new Set());
  assert.ok(long.length <= 40 && webTokenName(long), long);
  for (const id of ['runner-mac-x', 'runner-mac', 'runner-local', 'runner', `runner-${'b'.repeat(34)}`, 'Runner-x']) assert.equal(webTokenName(id), false, id);
  for (const id of ['runner-devbox', 'runner-host-mac-mini', 'runner-macbox']) assert.equal(webTokenName(id), true, id);
});

// ---- hosts' tokens against the fake Foliation ------------------------------------------------

const safe = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.concat([Buffer.from('ENC1'), Buffer.from(Buffer.from(s, 'utf8').map((b) => b ^ 0x5a))]),
  decryptString: (b) => Buffer.from(b.subarray(4).map((x) => x ^ 0x5a)).toString('utf8'),
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function signedIn(t) {
  const fake = await startFakeFoliation({ interval: 0, apps: [{ org: 'acme', slug: 'tether', url: 'https://tether--acme.foliation.dev' }] });
  const userData = mkdtempSync(join(tmpdir(), 'tether-hostweb-'));
  const f = new Foliation({ userData, safeStorage: safe, env: { TETHER_FOLIATION_URL: fake.url }, now: fake.now, clientName: 'Tether', deviceLabel: 'Test Mac', minPollMs: 10, retryMinMs: 50, retryMaxMs: 200, bridgeRemintGapMs: 0 });
  t.after(async () => {
    f.stop();
    await fake.close();
    rmSync(userData, { recursive: true, force: true });
  });
  f.start();
  await f.signIn('https://tether--acme.localhost');
  const logs = [];
  const web = new HostWebTokens({ foliation: f, now: fake.now, log: (l) => logs.push(l) });
  await until('signed in with the web app', () => f.state === 'signedIn' && web.signedIn());
  return { fake, f, userData, web, logs };
}

test("a host's token: named exactly after its runner id (editor, 365 days); someone else's name is said, never worked around; revoked, or remembered until it can be", async (t) => {
  const s = await signedIn(t);
  assert.equal(s.web.signedIn(), true);
  assert.deepEqual(s.web.where(), { app: { org: 'acme', slug: 'tether' }, url: 'https://tether--acme.foliation.dev', label: 'tether--acme.foliation.dev', baseUrl: s.f.rec.baseUrl });
  const tok = await s.web.mint('runner-devbox');
  assert.equal(tok.name, 'runner-devbox');
  assert.match(tok.token, /^fol_svc_/);
  const created = s.fake.requests.filter((r) => r.method === 'POST' && /service-tokens$/.test(r.path));
  assert.deepEqual(created.at(-1).body, { name: 'runner-devbox', role: 'editor', expires_in_days: 365 });
  // Nothing secret kept by the app (the pending request is gone once answered).
  const state = readFileSync(join(s.userData, 'foliation-state.json'), 'utf8');
  assert.ok(!state.includes(tok.token));
  assert.ok(!JSON.parse(state).hostTokens?.pending);
  // The same name again: someone's token has it. Never runner-devbox-2: the id must be the runner's.
  await assert.rejects(s.web.mint('runner-devbox'), /already has a runner token named runner-devbox that this Mac didn't make/);
  assert.equal(s.fake.requests.filter((r) => r.method === 'POST' && /service-tokens$/.test(r.path) && r.body?.name !== 'runner-devbox').length, 0);
  await assert.rejects(s.web.mint('runner-mac-mini'), /can't be a web app runner's name/);
  // Revoked: gone from the fake.
  assert.equal(await s.web.revoke(tok), true);
  assert.ok(![...s.fake.svc.values()].some((x) => x.name === 'runner-devbox'), 'revoked');
});

test('a lost answer: the token Foliation made is found by name and time, revoked, and the name used again', async (t) => {
  const s = await signedIn(t);
  // A request saved as pending whose answer never came: Foliation made the token.
  const lost = await s.web.mint('runner-devbox');
  s.web.save({ pending: [{ name: 'runner-devbox', org: 'acme', slug: 'tether', at: s.fake.now() }] });
  const again = await s.web.mint('runner-devbox');
  assert.notEqual(again.id, lost.id);
  assert.ok(s.logs.some((l) => /made by a request of this Mac's whose answer was lost/.test(l)));
});

test('a lost answer: a token Foliation still lists as revoked is never taken for it', async (t) => {
  const s = await signedIn(t);
  // This Mac's earlier token of that name, revoked a moment ago (Foliation lists it for 30 days),
  // and someone else's live one made yesterday.
  const old = await s.web.mint('runner-devbox');
  assert.equal(await s.web.revoke(old), true);
  s.fake.svc.set('theirs', { app: 'acme/tether', name: 'runner-devbox', role: 'editor', createdAt: s.fake.now() - 86_400_000, expiresAt: s.fake.now() + 86_400_000, token: 'fol_svc_theirstheirstheirstheirs' });
  s.web.save({ pending: [{ name: 'runner-devbox', org: 'acme', slug: 'tether', at: s.fake.now() }] });
  const deletes = () => s.fake.requests.filter((r) => r.method === 'DELETE').length;
  const before = deletes();
  await assert.rejects(s.web.mint('runner-devbox'), /that this Mac didn't make/);
  assert.equal(deletes(), before, 'the revoked row is not "found again" and deleted');
  assert.ok(s.fake.svc.has('theirs'));
});

test("signed out: a host's token can't be revoked now, so it is remembered and revoked at the next sign-in", async (t) => {
  const s = await signedIn(t);
  const tok = await s.web.mint('runner-devbox');
  const rec = s.f.rec;
  s.f.rec = undefined;
  assert.equal(await s.web.revoke(tok), false);
  assert.deepEqual(s.web.unrevoked(), ['runner-devbox']);
  s.f.rec = rec;
  await s.web.retry();
  assert.deepEqual(s.web.unrevoked(), []);
  assert.ok(s.fake.requests.some((r) => r.method === 'DELETE' && r.path.endsWith(`/service-tokens/${encodeURIComponent(tok.id)}`)));
});

// ---- HostManager: moveOwn, leaveWebApp, the guided steps ------------------------------------

function manager({ host = {}, busy = [], probe = {}, existing } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tether-own-test-'));
  const file = join(dir, 'hosts.json');
  const tokensFile = join(dir, 'runner-tokens.json');
  const h = { id: OWN, alias: 'own', name: 'Own box', setupDone: true, home: '/home/t', addedAt: 1, use: 'own', runnerId: 'runner-own', always: true, runtimeId: 'dev-1', ...host };
  writeFileSync(file, JSON.stringify({ hosts: [h] }), { mode: 0o600 });
  ensureToken(tokensFile, h.runnerId);
  const sessions = busy.map((title) => ({ id: title, title, status: 'running' }));
  const rpcs = [];
  const client = Object.assign(new EventEmitter(), {
    runners: new Map(),
    rpc: async (runnerId, op, args) => {
      rpcs.push([runnerId, op, args]);
      if (op === 'listSessions') return { sessions };
      return {};
    },
  });
  const calls = [];
  const web = {
    minted: [],
    revoked: [],
    signedIn: () => true,
    where: () => ({ app: { org: 'acme', slug: 'tether' }, url: `https://${WEB}`, label: WEB }),
    mint: async (name) => {
      web.minted.push(name);
      return { id: `st_${name}`, name, org: 'acme', slug: 'tether', expiresAt: 2e12, issuedAt: 1, token: SECRET };
    },
    revoke: async (tk) => {
      web.revoked.push(tk.name);
      return true;
    },
  };
  const hm = new HostManager({ file, tokensFile, localSocket: '/tmp/x.sock', client, runtime: { root: dir, dev: true }, cacheDirs: [], instance: INSTANCE, web, moveWaitMs: 300 });
  hm.runtimeCache = { id: 'dev-1' };
  const tunnel = { wanted: true, starts: 0, stops: 0, start() { this.wanted = true; this.starts++; }, stop() { this.wanted = false; this.stops++; }, retryNow() {} };
  hm.tunnelFor = () => tunnel;
  hm.liveOf(OWN).tunnel = tunnel;
  const ssh = {
    probe: async () => ({ runnersFound: [], ...probe }),
    writeCloudUpstream: async (...a) => calls.push(['write', ...a]),
    removeCloudUpstream: async (...a) => calls.push(['remove', ...a]),
    assistedCommand: async (fix) => assist.assistedCommand(fix, { alias: 'own' }),
  };
  hm.ssh = () => ssh;
  // An update run: what the restart does there (its runner comes back with the new env and id).
  hm.setup = async (id, o) => {
    // An update run; the idle hook right before the restart is there and passes (nothing runs).
    assert.equal(typeof o.beforeRestart, 'function');
    await o.beforeRestart();
    calls.push(['setup', { update: o.update }, hm.host(id).runnerId, hm.host(id).upstreams]);
    return { ok: true };
  };
  if (existing) hm.liveOf(OWN).existing = existing;
  /** The host's runner over SSH: `cloud` false (not on the web app), 'listed' (the web app lists it), 'vouched' (and it says so over SSH). */
  const runner = (cloud) => {
    const id = hm.host(OWN).runnerId;
    client.runners.clear();
    client.runners.set(id, { id, name: id, ...(cloud ? { alsoVia: 'cloud' } : {}), upstreams: cloud === 'vouched' ? [{ kind: 'cloud', label: WEB, connected: true }] : [] });
    client.emit('runners', client.runners);
  };
  client.emit('cloud', 'connected', WEB);
  runner(false);
  const saved = () => JSON.parse(readFileSync(file, 'utf8')).hosts[0];
  return { hm, client, web, calls, rpcs, ssh, tunnel, runner, saved, file, tokensFile, dir };
}

test('Move to Foliation (own mode, no other runner): restart only when idle, token named after the id on stdin, then the tunnel ends', async (t) => {
  const s = manager({ busy: ['Fix the build'] });
  t.after(() => s.hm.shutdown());
  // Something runs there: nothing restarted, nothing minted.
  await assert.rejects(s.hm.moveOwn(OWN), (e) => e.code === 'not_idle' && /Fix the build/.test(e.message));
  assert.deepEqual(s.web.minted, []);
  assert.equal(s.calls.length, 0);

  const ok = manager();
  t.after(() => ok.hm.shutdown());
  assert.deepEqual(ok.hm.list()[0].ownMove, { update: false, restart: true, newId: null });
  const moving = ok.hm.moveOwn(OWN);
  // The runner reads its folder: the web app lists it, and its hello over SSH says it is connected there.
  await until('the file written', () => ok.calls.some((c) => c[0] === 'write'));
  ok.runner('vouched');
  await moving;
  const [setup] = ok.calls.filter((c) => c[0] === 'setup');
  assert.deepEqual(setup, ['setup', { update: true }, 'runner-own', true], 'an update run with TETHER_UPSTREAMS_DIR asked for');
  assert.deepEqual(ok.web.minted, ['runner-own']);
  const [, runnerId, dir, endpoint, instance] = ok.calls.find((c) => c[0] === 'write');
  assert.equal(runnerId, 'runner-own');
  assert.equal(dir, '/home/t/.tether/config/upstreams.d');
  assert.deepEqual(endpoint, { url: `https://${WEB}`, token: SECRET, kind: 'cloud', label: WEB });
  assert.equal(instance, INSTANCE);
  const v = ok.hm.list()[0];
  assert.equal(v.via, 'foliation');
  assert.deepEqual(v.web, { name: 'runner-own', expiresAt: 2e12, label: WEB });
  assert.equal(ok.tunnel.wanted, false, 'the SSH tunnel ended');
  assert.equal(ok.saved().alwaysBefore, true);
  assert.ok(!readFileSync(ok.file, 'utf8').includes('fol_svc_'), 'no secret in hosts.json');
  assert.equal(ok.rpcs.filter(([, op]) => op === 'listSessions').length, 2, 'idle checked before the move and again right before the restart');

  // A runner already taking more apps: no restart, no idle check needed.
  const ready = manager({ probe: { installedUpstreams: 'yes' }, busy: ['Busy'] });
  t.after(() => ready.hm.shutdown());
  const p = ready.hm.moveOwn(OWN);
  await until('written', () => ready.calls.some((c) => c[0] === 'write'));
  ready.runner('vouched');
  await p;
  assert.equal(ready.calls.filter((c) => c[0] === 'setup').length, 0);
});

test('Move to Foliation fails after the token: the file goes, the token is revoked, the tunnel stays', async (t) => {
  const s = manager({ probe: { installedUpstreams: 'yes' } });
  t.after(() => s.hm.shutdown());
  // Listed by the web app, but its runner over SSH never says it is connected there.
  s.runner('listed');
  await assert.rejects(s.hm.moveOwn(OWN), (e) => e.code === 'move_not_online');
  assert.deepEqual(s.calls.map((c) => c[0]), ['write', 'remove']);
  assert.equal(s.calls[1][1], '/home/t/.tether/config/upstreams.d');
  assert.deepEqual(s.web.revoked, ['runner-own']);
  const v = s.hm.list()[0];
  assert.equal(v.via, 'ssh');
  assert.equal(v.web, null);
  assert.equal(s.tunnel.stops, 0);
  assert.match(v.error, /didn't show up on the web app/);

  // Writing the file failed: rolled back the same way.
  const w = manager({ probe: { installedUpstreams: 'yes' } });
  t.after(() => w.hm.shutdown());
  w.ssh.writeCloudUpstream = async () => {
    throw Object.assign(new Error('folder unsafe'), { code: 'guest_unsafe_folder' });
  };
  await assert.rejects(w.hm.moveOwn(OWN), /folder unsafe/);
  assert.deepEqual(w.web.revoked, ['runner-own']);
  assert.equal(w.hm.list()[0].web, null);
});

test('Move to Foliation refuses: two runners (guided only), an older runner (Update first), not over SSH, not signed in', async (t) => {
  const two = manager({ probe: { legacyUnit: 'active', legacyConfig: 'yes', legacyId: 'runner-x' } });
  t.after(() => two.hm.shutdown());
  await assert.rejects(two.hm.moveOwn(OWN), (e) => e.code === 'two_runners' && /follow the steps on its page/.test(e.message));
  assert.deepEqual(two.web.minted, []);
  const v = two.hm.list()[0];
  assert.equal(v.twoRunners, true);
  assert.equal(v.ownMove, null);
  assert.deepEqual(Object.keys(v.oneRunner.commands).sort(), ['move_dry_run', 'move_merge', 'move_start', 'move_stop', 'move_update']);

  const old = manager({ host: { runtimeId: 'dev-0' } });
  t.after(() => old.hm.shutdown());
  await assert.rejects(old.hm.moveOwn(OWN), (e) => e.code === 'needs_update');

  const away = manager();
  t.after(() => away.hm.shutdown());
  away.client.runners.clear();
  await assert.rejects(away.hm.moveOwn(OWN), (e) => e.code === 'not_connected');

  const out = manager();
  t.after(() => out.hm.shutdown());
  out.web.signedIn = () => false;
  await assert.rejects(out.hm.moveOwn(OWN), (e) => e.code === 'not_signed_in');
  // setVia never moves an own host that isn't on the web app.
  await assert.rejects(out.hm.setVia(OWN, 'foliation'), (e) => e.code === 'needs_host_change');
});

test("a host with a runner-mac-… id: a new id first (runner-host-…), in the same restart; the old token goes", async (t) => {
  const s = manager({ host: { runnerId: 'runner-mac-mini' } });
  t.after(() => s.hm.shutdown());
  assert.equal(s.hm.list()[0].ownMove.newId, 'runner-host-mac-mini');
  const p = s.hm.moveOwn(OWN);
  await until('written', () => s.calls.some((c) => c[0] === 'write'));
  s.runner('vouched');
  await p;
  assert.deepEqual(s.calls.find((c) => c[0] === 'setup'), ['setup', { update: true }, 'runner-host-mac-mini', true]);
  assert.deepEqual(s.web.minted, ['runner-host-mac-mini'], 'never a runner-mac-… token for a host');
  assert.equal(s.saved().runnerId, 'runner-host-mac-mini');
  const tokens = JSON.parse(readFileSync(s.tokensFile, 'utf8'));
  assert.ok(!JSON.stringify(tokens).includes('runner-mac-mini'), 'the old id has no token here any more');
});

test('Take off the web app: back on SSH, the file removed there, the token revoked; Remove revokes too', async (t) => {
  const s = manager({ probe: { installedUpstreams: 'yes' } });
  t.after(() => s.hm.shutdown());
  const p = s.hm.moveOwn(OWN);
  await until('written', () => s.calls.some((c) => c[0] === 'write'));
  s.runner('vouched');
  await p;
  assert.equal(s.tunnel.wanted, false);
  await s.hm.leaveWebApp(OWN);
  assert.deepEqual(s.calls.at(-1), ['remove', '/home/t/.tether/config/upstreams.d', INSTANCE]);
  assert.deepEqual(s.web.revoked, ['runner-own']);
  const v = s.hm.list()[0];
  assert.equal(v.via, 'ssh');
  assert.equal(v.web, null);
  assert.equal(s.tunnel.wanted, true, 'the tunnel is back');
  assert.equal(s.saved().always, true, 'Always connect as it was');
  await assert.rejects(s.hm.leaveWebApp(OWN), (e) => e.code === 'not_on_web');

  const r = manager({ probe: { installedUpstreams: 'yes' } });
  t.after(() => r.hm.shutdown());
  const q = r.hm.moveOwn(OWN);
  await until('written', () => r.calls.some((c) => c[0] === 'write'));
  r.runner('vouched');
  await q;
  r.ssh.removeAll = async () => {};
  await r.hm.remove(OWN);
  assert.deepEqual(r.web.revoked, ['runner-own']);
});

test('signing out: a moved own host goes back to SSH and keeps its token (it is a web app runner now)', async (t) => {
  const s = manager({ probe: { installedUpstreams: 'yes' } });
  t.after(() => s.hm.shutdown());
  const p = s.hm.moveOwn(OWN);
  await until('written', () => s.calls.some((c) => c[0] === 'write'));
  s.runner('vouched');
  await p;
  s.hm.signedOut();
  assert.equal(s.hm.list()[0].via, 'ssh');
  assert.deepEqual(s.web.revoked, []);
  assert.ok(s.hm.list()[0].web);
  // Back to Foliation later without changing the host: as a guest moves.
  await s.hm.setVia(OWN, 'foliation');
  assert.equal(s.hm.list()[0].via, 'foliation');
});

test("signed out, a moved host's page can still take it off: the file goes over SSH, the token waits for the next sign-in (said), which revokes it", async (t) => {
  // The real hosts' tokens against the fake Foliation, in place of the stand-in.
  const real = await signedIn(t);
  const s = manager({ probe: { installedUpstreams: 'yes' } });
  t.after(() => s.hm.shutdown());
  s.hm.o.web = real.web;
  const p = s.hm.moveOwn(OWN);
  await until('written', () => s.calls.some((c) => c[0] === 'write'));
  s.runner('vouched');
  await p;
  const tok = s.saved().web;
  assert.equal(tok.name, 'runner-own');
  assert.equal(s.hm.list()[0].signedIn, true);
  assert.equal(s.hm.list()[0].webTokenLeft, null);

  // Sign out: back on SSH, still on the web app (its own token), and the page knows it's signed out.
  await real.f.signOut();
  s.hm.signedOut();
  let v = s.hm.list()[0];
  assert.equal(v.via, 'ssh');
  assert.equal(v.signedIn, false);
  assert.equal(v.web.name, 'runner-own');

  // A file that can't be removed (SSH down): nothing changes, so the page still offers it.
  const remove = s.ssh.removeCloudUpstream;
  s.ssh.removeCloudUpstream = async () => {
    throw new Error('ssh: connect to host own port 22: Connection refused');
  };
  await assert.rejects(s.hm.leaveWebApp(OWN), (e) => e.code === 'web_remove' && /may still be in ~\/\.tether\/config\/upstreams\.d\/cloud\.json/.test(e.message));
  assert.equal(s.hm.list()[0].web.name, 'runner-own', 'still on the web app: kept');
  assert.deepEqual(real.web.unrevoked(), []);
  s.ssh.removeCloudUpstream = remove;

  // Taken off: the file goes over SSH, no error (revoking needs a sign-in); the token is still valid.
  await s.hm.leaveWebApp(OWN);
  assert.deepEqual(s.calls.at(-1), ['remove', '/home/t/.tether/config/upstreams.d', INSTANCE]);
  v = s.hm.list()[0];
  assert.equal(v.web, null);
  assert.equal(v.webTokenLeft, 'runner-own');
  assert.equal(v.error, null);
  assert.ok(real.fake.svc.has(tok.id), 'valid until revoked');

  // Signed in again: the token is revoked, and the page stops saying it waits.
  await real.f.signIn('https://tether--acme.localhost');
  await until('signed in', () => real.f.state === 'signedIn' && real.web.signedIn());
  await real.web.retry();
  assert.ok(!real.fake.svc.has(tok.id));
  v = s.hm.list()[0];
  assert.equal(v.webTokenLeft, null);
  assert.equal(v.signedIn, true);
});

test('the guided move: each step only after its confirm (used once), in order, nothing while work runs; how each ended is kept', async (t) => {
  const legacy = { state: 'legacy', runnerId: 'runner-x', service: 'tether-runner' };
  const busy = manager({ busy: ['Long task'], existing: legacy });
  t.after(() => busy.hm.shutdown());
  await assert.rejects(busy.hm.confirmMoveStep(OWN, 'move_stop'), (e) => e.code === 'not_idle' && /Long task/.test(e.message));

  const s = manager({ existing: legacy });
  t.after(() => s.hm.shutdown());
  // No terminal without a confirm, and a confirm opens one terminal only.
  await assert.rejects(s.hm.assistedCommand(OWN, 'move_stop'), (e) => e.code === 'not_confirmed');
  await assert.rejects(s.hm.confirmMoveStep(OWN, 'move_update'), (e) => e.code === 'order');
  await assert.rejects(s.hm.confirmMoveStep(OWN, 'move_dry_run'), (e) => e.code === 'order');
  await assert.rejects(s.hm.confirmMoveStep(OWN, 'nope'), /Invalid step/);
  await s.hm.confirmMoveStep(OWN, 'move_stop');
  await assert.rejects(s.hm.assistedCommand(OWN, 'move_update'), (e) => e.code === 'not_confirmed', 'the confirm was for another step');
  await s.hm.confirmMoveStep(OWN, 'move_stop');
  const c = await s.hm.assistedCommand(OWN, 'move_stop');
  assert.equal(c.file, '/bin/sh');
  assert.equal(c.script, assist.MOVE_SCRIPTS.move_stop);
  await assert.rejects(s.hm.assistedCommand(OWN, 'move_stop'), (e) => e.code === 'not_confirmed', 'used once');
  // The terminal ended: kept (no check of the host: tether-runner is meant to be stopped now).
  let checks = 0;
  s.hm.setup = async () => (checks++, { ok: true });
  s.hm.afterAssist(OWN, 'move_stop', 1);
  assert.deepEqual(s.hm.list()[0].oneRunner.done, { move_stop: 1 });
  await assert.rejects(s.hm.confirmMoveStep(OWN, 'move_update'), (e) => e.code === 'order');
  s.hm.afterAssist(OWN, 'move_stop', 0);
  await s.hm.confirmMoveStep(OWN, 'move_update');
  assert.equal(checks, 0);
  s.hm.afterAssist(OWN, 'move_start', 0);
  assert.equal(checks, 1, 'after starting tether-runner the host is checked again');
  assert.equal(s.saved().oneRunner.done.move_stop, 0, 'kept across launches');

  // Switched (a guest now): the merge, its dry run first.
  const g = manager({ host: { use: 'guest', guest: { name: 'dev', service: 'tether-runner', upstreamsDir: '/home/t/.config/tether/upstreams.d' }, oneRunner: { at: 1, done: { move_stop: 0, move_update: 0, move_start: 0 } } } });
  t.after(() => g.hm.shutdown());
  await assert.rejects(g.hm.confirmMoveStep(OWN, 'move_merge'), (e) => e.code === 'order' && /dry run first/.test(e.message));
  await g.hm.confirmMoveStep(OWN, 'move_dry_run');
  g.hm.afterAssist(OWN, 'move_dry_run', 0);
  await g.hm.confirmMoveStep(OWN, 'move_merge');
  const m = await g.hm.assistedCommand(OWN, 'move_merge');
  assert.match(m.script, /merge-runner-state\.ts" --apply/);
  // A new dry run means the merge is to be done after it again.
  g.hm.afterAssist(OWN, 'move_merge', 0);
  g.hm.afterAssist(OWN, 'move_dry_run', 0);
  assert.equal(g.hm.list()[0].oneRunner.done.move_merge, undefined);
});

// ---- the cloud file's scripts, run for real on a fake ssh host (helpers/fake-ssh.cjs) ---------

const { SshHost } = require('../electron/ssh-host.cjs');
const { chmodSync, mkdirSync, readdirSync, statSync } = require('node:fs');

/** A fake host whose ~/.tether is this app's own install, its runner saying it takes more apps (discovery). */
function ownHost(t, { discovery = true, instance = INSTANCE, folderMode = 0o700 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tether-own-ssh-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'calls.log'), '');
  const env = { PATH: process.env.PATH, HOME: join(root, 'local-home'), TETHER_FAKE_SSH_ROOT: root };
  const home = join(root, 'own', 'home');
  const T = join(home, '.tether');
  const U = join(T, 'config', 'upstreams.d');
  mkdirSync(U, { recursive: true, mode: 0o700 });
  for (const d of [T, join(T, 'config')]) chmodSync(d, 0o700);
  chmodSync(U, folderMode);
  writeFileSync(join(T, 'state'), `runtime=dev-1\nmode=detached\nrunnerId=runner-own\ninstance=${instance}\n`);
  writeFileSync(join(T, 'runner.env'), "TETHER_RUNNER_ID='runner-own'\n", { mode: 0o600 });
  if (discovery) {
    const dir = join(home, '.local', 'state', 'tether', 'runners');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'runner-own.json'), `${JSON.stringify({ runnerId: 'runner-own', name: 'own', pid: process.pid, version: '0.1.0', protocol: 2, configDir: join(T, 'config'), upstreamsDir: U, multiHome: 1, desktop: true }, null, 2)}\n`, { mode: 0o600 });
  }
  const ssh = new SshHost({ alias: 'own', sshPath: join(__dirname, 'helpers', 'fake-ssh.cjs'), env });
  return { root, home, T, U, ssh };
}

test("the cloud file on the host: only this app's install, only once its runner takes more apps, mode 600, the token never in an argument; removed again", async (t) => {
  const h = ownHost(t);
  const endpoint = { url: `https://${WEB}`, token: SECRET, kind: 'cloud', label: WEB };
  assert.equal((await h.ssh.probe()).installedUpstreams, undefined);
  await h.ssh.writeCloudUpstream('runner-own', h.U, endpoint, INSTANCE);
  const file = join(h.U, 'cloud.json');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), endpoint);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(h.U), ['cloud.json'], 'no temp file left');
  const calls = readFileSync(join(h.root, 'calls.log'), 'utf8');
  assert.ok(!calls.includes(SECRET), 'the token went on stdin, never in an argument');
  // Written again (a new token): replaced in place.
  await h.ssh.writeCloudUpstream('runner-own', h.U, { ...endpoint, token: `${SECRET}x` }, INSTANCE);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).token, `${SECRET}x`);
  // The probe sees TETHER_UPSTREAMS_DIR in this app's runner.env.
  writeFileSync(join(h.T, 'runner.env'), "TETHER_RUNNER_ID='runner-own'\nTETHER_UPSTREAMS_DIR='1'\n", { mode: 0o600 });
  assert.equal((await h.ssh.probe()).installedUpstreams, 'yes');
  await h.ssh.removeCloudUpstream(h.U, INSTANCE);
  assert.equal(existsSync(file), false);
  await h.ssh.removeCloudUpstream(h.U, INSTANCE);
  // Nothing was asked of a service manager on the way.
  const shims = existsSync(join(h.root, 'shims.log')) ? readFileSync(join(h.root, 'shims.log'), 'utf8') : '';
  for (const line of shims.split('\n')) assert.ok(!SYSTEMCTL_CHANGE.test(line) && !/launchctl|kill/.test(line), `only reads: ${line}`);

  // Its runner doesn't say it takes more apps (no restart with TETHER_UPSTREAMS_DIR yet): nothing written.
  const nd = ownHost(t, { discovery: false });
  await assert.rejects(nd.ssh.writeCloudUpstream('runner-own', nd.U, endpoint, INSTANCE), (e) => e.code === 'web_not_ready');
  assert.deepEqual(readdirSync(nd.U), []);
  // Another computer's install there: nothing written.
  const other = ownHost(t, { instance: 'b'.repeat(32) });
  await assert.rejects(other.ssh.writeCloudUpstream('runner-own', other.U, endpoint, INSTANCE), (e) => e.code === 'other_instance');
  assert.deepEqual(readdirSync(other.U), []);
  // A folder others can read: the token isn't put there.
  const open = ownHost(t, { folderMode: 0o755 });
  await assert.rejects(open.ssh.writeCloudUpstream('runner-own', open.U, endpoint, INSTANCE), (e) => e.code === 'guest_unsafe_folder');
  assert.deepEqual(readdirSync(open.U), []);
});

test('one move at a time per host: a second Move while the first restarts the runner is refused', async (t) => {
  const s = manager();
  t.after(() => s.hm.shutdown());
  let release;
  s.hm.setup = () => new Promise((r) => (release = () => r({ ok: true })));
  const first = s.hm.moveOwn(OWN);
  await until('restarting', () => !!release);
  await assert.rejects(s.hm.moveOwn(OWN), (e) => e.code === 'busy');
  release();
  await until('written', () => s.calls.some((c) => c[0] === 'write'));
  s.runner('vouched');
  await first;
  assert.deepEqual(s.web.minted, ['runner-own']);
});

test('a restart that fails keeps the host as it was (saved and here); one that got through is kept', async (t) => {
  // Failed before anything changed there: the old id, no TETHER_UPSTREAMS_DIR asked for, the new token gone.
  const s = manager({ host: { runnerId: 'runner-mac-mini' } });
  t.after(() => s.hm.shutdown());
  let savedDuring;
  s.hm.setup = async () => {
    savedDuring = s.saved();
    return { ok: false };
  };
  ensureToken(s.tokensFile, 'runner-host-mac-mini');
  await assert.rejects(s.hm.moveOwn(OWN), (e) => e.code === 'move_restart');
  assert.equal(savedDuring.runnerId, 'runner-mac-mini', 'hosts.json kept the old id during the restart');
  assert.equal(savedDuring.upstreams, undefined);
  assert.equal(s.saved().runnerId, 'runner-mac-mini');
  assert.equal(s.saved().upstreams, undefined);
  assert.equal(s.hm.host(OWN).runnerId, 'runner-mac-mini');
  assert.deepEqual(s.hm.list()[0].ownMove, { update: false, restart: true, newId: 'runner-host-mac-mini' }, 'the page still says it restarts');
  const tokens = JSON.parse(readFileSync(s.tokensFile, 'utf8'));
  assert.ok(JSON.stringify(tokens).includes('runner-mac-mini') && !JSON.stringify(tokens).includes('runner-host-mac-mini'));
  assert.deepEqual(s.web.minted, []);
  // A setup that throws: the same.
  s.hm.setup = async () => {
    throw new Error('ssh dropped');
  };
  await assert.rejects(s.hm.moveOwn(OWN), /ssh dropped/);
  assert.equal(s.saved().runnerId, 'runner-mac-mini');

  // Failed after the host got the new id and TETHER_UPSTREAMS_DIR (a later step failed): that is kept.
  const g = manager({ host: { runnerId: 'runner-mac-mini' } });
  t.after(() => g.hm.shutdown());
  g.hm.setup = async () => {
    g.ssh.probe = async () => ({ runnersFound: [], installedRunnerId: 'runner-host-mac-mini', installedUpstreams: 'yes' });
    return { ok: false };
  };
  await assert.rejects(g.hm.moveOwn(OWN), (e) => e.code === 'move_restart');
  assert.equal(g.saved().runnerId, 'runner-host-mac-mini');
  assert.equal(g.saved().upstreams, true);
});

test('the step prompt runs only on a bare Enter; the merge steps wait for work on tether-runner too', async (t) => {
  const { spawnSync } = require('node:child_process');
  const run = (input) => spawnSync('/bin/sh', ['-c', assist.ENTER_WRAPPER, 'x', 'On x:', 'script', 'echo', 'RAN'], { input });
  assert.match(String(run('\n').stdout), /RAN/);
  for (const answer of ['n\n', 'no\n', 'y\n', '']) {
    const r = run(answer);
    assert.ok(!/RAN/.test(String(r.stdout)), JSON.stringify(answer));
    assert.equal(r.status, 130);
  }
  const g = manager({ busy: ['Deploy'], host: { use: 'guest', guest: { name: 'dev', service: 'tether-runner', upstreamsDir: '/home/t/.config/tether/upstreams.d' }, oneRunner: { at: 1, done: { move_dry_run: 0 } } } });
  t.after(() => g.hm.shutdown());
  await assert.rejects(g.hm.confirmMoveStep(OWN, 'move_dry_run'), (e) => e.code === 'not_idle' && /Deploy/.test(e.message));
  await assert.rejects(g.hm.confirmMoveStep(OWN, 'move_merge'), (e) => e.code === 'not_idle');
});

test("hosts' tokens: a create under way is never taken for a lost one; another Foliation's token isn't 'revoked' by a 404; refusals are named", async (t) => {
  const s = await signedIn(t);
  // retry() while a create is under way: its pending entry is left alone.
  s.web.inflight.add('runner-devbox');
  s.web.save({ pending: [{ name: 'runner-devbox', org: 'acme', slug: 'tether', at: s.fake.now() }] });
  const before = s.fake.requests.length;
  await s.web.retry();
  assert.equal(s.web.pending().length, 1);
  assert.equal(s.fake.requests.slice(before).filter((r) => r.method === 'GET' && /service-tokens$/.test(r.path)).length, 0);
  s.web.inflight.delete('runner-devbox');
  s.web.save({ pending: undefined });
  await assert.rejects(Promise.all([s.web.mint('runner-a'), s.web.mint('runner-a')]), /being made already/);
  // A token of another Foliation: kept to revoke, never counted as gone.
  assert.equal(await s.web.revoke({ id: 'st_x', name: 'runner-x', org: 'acme', slug: 'tether', baseUrl: 'https://other.foliation.example' }), false);
  assert.deepEqual(s.web.status().unrevoked, ['runner-x']);
  assert.ok(!s.fake.requests.some((r) => r.method === 'DELETE' && r.path.includes('st_x')));
});

test('a runner that takes more apps already: no restart, and its page stops saying it restarts', async (t) => {
  const s = manager({ probe: { installedUpstreams: 'yes' } });
  t.after(() => s.hm.shutdown());
  assert.equal(s.hm.list()[0].ownMove.restart, true, 'not known before a look');
  s.runner('listed');
  await assert.rejects(s.hm.moveOwn(OWN), (e) => e.code === 'move_not_online');
  assert.equal(s.calls.filter((c) => c[0] === 'setup').length, 0);
  assert.equal(s.hm.list()[0].ownMove.restart, false);
});

test("round 3: the merge's steps refuse while Tether can't see what runs on tether-runner; a declined step isn't recorded; work started during the restart's checklist stops it", async (t) => {
  const g = manager({ host: { use: 'guest', guest: { name: 'dev', service: 'tether-runner', upstreamsDir: '/home/t/.config/tether/upstreams.d' }, oneRunner: { at: 1, done: { move_dry_run: 0 } } } });
  t.after(() => g.hm.shutdown());
  g.client.runners.clear();
  await assert.rejects(g.hm.confirmMoveStep(OWN, 'move_dry_run'), (e) => e.code === 'not_connected');
  await assert.rejects(g.hm.confirmMoveStep(OWN, 'move_merge'), (e) => e.code === 'not_connected');
  g.runner(false);
  g.hm.setup = async () => ({ ok: true });
  g.hm.afterAssist(OWN, 'move_dry_run', 130);
  assert.equal(g.hm.list()[0].oneRunner.done.move_dry_run, 0, 'a declined dry run leaves the earlier one as it was');

  // Busy by the time the restart comes: the setup's hook refuses it.
  const s = manager({ host: { runnerId: 'runner-mac-mini' } });
  t.after(() => s.hm.shutdown());
  let hooked;
  s.hm.setup = async (id, o) => {
    s.client.rpc = async () => ({ sessions: [{ id: 'x', title: 'Started meanwhile', status: 'running' }] });
    try {
      await o.beforeRestart();
    } catch (e) {
      hooked = e;
      return { ok: false };
    }
    return { ok: true };
  };
  await assert.rejects(s.hm.moveOwn(OWN), (e) => e.code === 'move_restart');
  assert.equal(hooked?.code, 'not_idle');
  assert.equal(s.saved().runnerId, 'runner-mac-mini');
  assert.equal(s.hm.list()[0].ownMove.restart, true, 'a new id means a restart, said so');
});
