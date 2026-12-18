// Hosts reached through Foliation (hosts.cjs `via`, docs/notes/foliation-signin.md §4.2, §5 rows
// "Guest/joined" and "Plain cloud runner"): Connect through, the fallback to SSH with hysteresis,
// Sign out back to SSH, and the web app's runners hidden on this Mac. A fake app client (its runner
// list as the cloud bridge merges it), a stubbed tunnel and a clock the tests move.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtempSync, readFileSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { HostManager, FALLBACK_MS, RECOVER_MS } = require('../electron/hosts.cjs');

const INSTANCE = 'a'.repeat(32);
const GUEST = 'h_00000000000000b1';
const OWN = 'h_00000000000000b2';
const PLAIN = 'h_00000000000000b3';
const WEB = 'tether--acme.foliation.dev';

/** A manager with a guest host (devbox, runner-devbox) and an own-mode host (own, runner-own). */
function setup({ hosts, hiddenCloud } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tether-via-test-'));
  const file = join(dir, 'hosts.json');
  const base = { setupDone: true, home: '/home/t', addedAt: 1 };
  writeFileSync(
    file,
    JSON.stringify({
      hosts: hosts ?? [
        { id: GUEST, alias: 'devbox', name: 'Dev box', ...base, use: 'guest', runnerId: 'runner-devbox', always: true, guest: { name: 'dev', service: 'tether-runner', upstreamsDir: '/home/t/.config/tether/upstreams.d' } },
        { id: OWN, alias: 'own', name: 'Own box', ...base, use: 'own', runnerId: 'runner-own', always: false },
      ],
      ...(hiddenCloud ? { hiddenCloud } : {}),
    }),
    { mode: 0o600 },
  );
  const client = Object.assign(new EventEmitter(), { runners: new Map() });
  let now = 1_000_000;
  const hm = new HostManager({ file, tokensFile: join(dir, 'runner-tokens.json'), localSocket: '/tmp/x.sock', client, runtime: { root: dir, dev: true }, cacheDirs: [], instance: INSTANCE, now: () => now });
  const tunnels = [];
  hm.tunnelFor = (h) => {
    const l = hm.liveOf(h.id);
    if (!l.tunnel) {
      const t = {
        alias: h.alias,
        wanted: false,
        starts: 0,
        stops: 0,
        retries: 0,
        start() {
          this.wanted = true;
          this.starts++;
          l.tunnelState = 'connecting';
        },
        stop() {
          this.wanted = false;
          this.stops++;
          l.tunnelState = 'stopped';
        },
        retryNow() {
          this.retries++;
        },
      };
      tunnels.push(t);
      l.tunnel = t;
    }
    return l.tunnel;
  };
  /**
   * The runner list as the bridge merges it: `side` local (over SSH), cloud (web app only), both (here,
   * and the web app too), or gone. Over SSH its hello says which web app it is connected to (`vouch`:
   * the web app's host, false for none).
   */
  const runner = (id, side, vouch = WEB) => {
    if (side === 'gone') client.runners.delete(id);
    else if (side === 'cloud') client.runners.set(id, { id, name: id, via: 'cloud' });
    else client.runners.set(id, { id, name: id, ...(side === 'both' ? { alsoVia: 'cloud' } : {}), upstreams: [{ kind: 'cloud', label: vouch || WEB, connected: vouch !== false }, { kind: 'desktop', label: 'Tether on other-mac', connected: true }] });
    client.emit('runners', client.runners);
  };
  // Signed in: the bridge's link to the web app at WEB.
  client.emit('cloud', 'connected', WEB);
  const advance = (ms) => {
    now += ms;
    hm.evaluatePaths();
  };
  const view = (id = GUEST) => hm.list().find((v) => v.id === id);
  const saved = (id = GUEST) => JSON.parse(readFileSync(file, 'utf8')).hosts.find((h) => h.id === id);
  const tunnel = (alias = 'devbox') => tunnels.find((t) => t.alias === alias);
  return { hm, client, runner, advance, view, saved, tunnel, file, dir };
}

test('moving a guest to Foliation: only once the web app lists it; Always connect kept, tunnel off, nothing on the host', async (t) => {
  const s = setup();
  t.after(() => s.hm.shutdown());
  s.hm.startAll();
  assert.equal(s.tunnel().starts, 1, 'Always connect: over SSH at launch');
  s.runner('runner-devbox', 'local');
  assert.equal(s.view().via, 'ssh');
  assert.equal(s.view().path, 'ssh');

  // The web app doesn't list it: it stays on SSH, nothing changes.
  s.client.emit('cloud', 'connected', WEB);
  await assert.rejects(s.hm.setVia(GUEST, 'foliation'), (e) => e.code === 'not_on_web_app' && /doesn't list it/.test(e.message));
  assert.equal(s.saved().via, undefined);
  assert.equal(s.tunnel().stops, 0);

  // An own-mode host needs changes on the host (T6): refused, said so.
  await assert.rejects(s.hm.setVia(OWN, 'foliation'), (e) => e.code === 'needs_host_change' && /needs changes on own/.test(e.message));
  await assert.rejects(s.hm.setVia(GUEST, 'cloud'), /Invalid choice/);

  // Listed on the web app, but the runner over SSH doesn't say it's connected there (or to another
  // web app): the one the web app lists may be another runner with the same id. Refused.
  s.runner('runner-devbox', 'both', false);
  assert.equal(s.view().onWebApp, true);
  assert.equal(s.view().webAppChecked, false);
  await assert.rejects(s.hm.setVia(GUEST, 'foliation'), (e) => e.code === 'not_checked' && /doesn't say it is connected to tether--acme/.test(e.message));
  s.runner('runner-devbox', 'both', 'tether--other.foliation.dev');
  await assert.rejects(s.hm.setVia(GUEST, 'foliation'), (e) => e.code === 'not_checked');
  // Not over SSH at all: nothing can vouch for the web app's one.
  s.runner('runner-devbox', 'cloud');
  await assert.rejects(s.hm.setVia(GUEST, 'foliation'), (e) => e.code === 'not_checked' && /Connect Dev box over SSH first/.test(e.message));
  assert.equal(s.saved().via, undefined);
  // Listed here and on the web app (the bridge marks it), and its runner says it's connected there: moved.
  s.runner('runner-devbox', 'both');
  assert.equal(s.view().webAppChecked, true);
  assert.equal(s.view().onWebApp, true);
  await s.hm.setVia(GUEST, 'foliation');
  assert.equal(s.tunnel().wanted, false, 'the tunnel ends');
  assert.deepEqual([s.saved().via, s.saved().alwaysBefore, s.saved().always], ['foliation', true, false]);
  // The bridge now shows it from the web app.
  s.runner('runner-devbox', 'cloud');
  const v = s.view();
  assert.deepEqual([v.state, v.path, v.fallback, v.via], ['connected', 'foliation', false, 'foliation']);
  // Nothing to connect or disconnect through Foliation; Always connect is kept for SSH.
  assert.throws(() => s.hm.disconnect(GUEST), (e) => e.code === 'via_foliation');
  await s.hm.connect(GUEST);
  assert.equal(s.tunnel().wanted, false);
  s.hm.setAlways(GUEST, false);
  assert.deepEqual([s.saved().alwaysBefore, s.saved().always], [false, false]);

  // The next launch: no tunnel for it.
  const again = new HostManager({ file: s.file, tokensFile: join(s.dir, 'runner-tokens.json'), localSocket: '/tmp/x.sock', client: Object.assign(new EventEmitter(), { runners: new Map() }), runtime: { root: s.dir, dev: true }, cacheDirs: [], instance: INSTANCE });
  let started = 0;
  again.tunnelFor = () => ({ start: () => started++, stop() {}, wanted: false });
  again.startAll();
  assert.equal(started, 0);
  assert.equal(again.list().find((x) => x.id === GUEST).state, 'connecting', 'waiting for the web app');
  again.shutdown();
});

test('the fallback: Foliation down 30 s → SSH; back to Foliation only after 2 minutes listed without a break', async (t) => {
  const s = setup();
  t.after(() => s.hm.shutdown());
  s.runner('runner-devbox', 'both');
  await s.hm.setVia(GUEST, 'foliation');
  s.runner('runner-devbox', 'cloud');

  // The web app drops it (Foliation down): nothing for 30 s, then the tunnel.
  s.runner('runner-devbox', 'gone');
  assert.equal(s.view().state, 'connecting');
  assert.equal(s.view().path, null);
  s.advance(FALLBACK_MS - 1000);
  assert.equal(s.tunnel(), undefined, 'not before 30 s');
  // A short blip that comes back doesn't count.
  s.runner('runner-devbox', 'cloud');
  s.runner('runner-devbox', 'gone');
  s.advance(FALLBACK_MS - 1000);
  assert.equal(s.tunnel(), undefined, 'the 30 s start again after a blip');
  s.advance(1000);
  const tn = s.tunnel();
  assert.equal(tn.starts, 1, 'over SSH now');
  assert.equal(tn.wanted, true);
  assert.equal(s.view().fallback, true);
  // Its runner comes through the tunnel.
  s.runner('runner-devbox', 'local');
  assert.deepEqual([s.view().state, s.view().path, s.view().fallback], ['connected', 'ssh', true]);

  // Foliation back (the bridge marks it as on both): SSH stays for 2 minutes...
  s.runner('runner-devbox', 'both');
  s.advance(RECOVER_MS - 1000);
  assert.equal(tn.wanted, true);
  // ...a drop restarts that clock...
  s.runner('runner-devbox', 'local');
  s.advance(1000);
  s.runner('runner-devbox', 'both');
  s.advance(RECOVER_MS - 1000);
  assert.equal(tn.wanted, true, 'the 2 minutes start again after a drop');
  // ...then the tunnel ends.
  s.advance(1000);
  assert.equal(tn.wanted, false);
  assert.equal(s.view().fallback, false);
  s.runner('runner-devbox', 'cloud');
  assert.equal(s.view().path, 'foliation');
  // Falling back again, the web app lists the id but the host's runner (here over SSH) says it isn't
  // connected there: that listing may be another runner, so SSH stays.
  s.runner('runner-devbox', 'gone');
  s.advance(FALLBACK_MS);
  assert.equal(tn.wanted, true);
  s.runner('runner-devbox', 'both', false);
  s.advance(RECOVER_MS * 3);
  assert.equal(tn.wanted, true, 'not vouched for: no return');
  // Its runner over SSH says so again: the 2 minutes count from then.
  s.runner('runner-devbox', 'both');
  s.advance(RECOVER_MS - 1000);
  assert.equal(tn.wanted, true);
  s.advance(1000);
  assert.equal(tn.wanted, false);
  s.runner('runner-devbox', 'cloud');
  // Retry while falling back pokes the tunnel; it never starts one by itself otherwise.
  s.runner('runner-devbox', 'gone');
  s.advance(FALLBACK_MS);
  await s.hm.connect(GUEST);
  assert.equal(tn.retries, 1);
});

test('Foliation only: never SSH; after 30 s its page says why; set back to the fallback, SSH comes in', async (t) => {
  const s = setup();
  t.after(() => s.hm.shutdown());
  s.client.emit('cloud', 'connected', WEB);
  s.runner('runner-devbox', 'both');
  await s.hm.setVia(GUEST, 'foliation-only');
  s.runner('runner-devbox', 'gone');
  s.advance(FALLBACK_MS * 10);
  assert.equal(s.tunnel(), undefined, 'no tunnel at all');
  const v = s.view();
  assert.equal(v.state, 'connecting');
  assert.match(v.failure, /doesn't list runner-devbox now.*Foliation only/);
  s.client.emit('cloud', 'unreachable', WEB);
  assert.match(s.view().failure, /Foliation can't be reached/);
  // Foliation (SSH if down): it's been down long enough already.
  await s.hm.setVia(GUEST, 'foliation');
  assert.equal(s.tunnel().wanted, true);
  assert.equal(s.view().failure, null);
  // And Foliation only again ends a fallback's tunnel.
  await s.hm.setVia(GUEST, 'foliation-only');
  assert.equal(s.tunnel().wanted, false);
});

test('back to SSH: from the host page, or by signing out: connected now, Always connect as it was', async (t) => {
  const s = setup({
    hosts: [
      { id: GUEST, alias: 'devbox', name: 'Dev box', setupDone: true, home: '/h', use: 'guest', runnerId: 'runner-devbox', always: true, guest: {} },
      { id: PLAIN, alias: 'other', name: 'Other', setupDone: true, home: '/h', use: 'guest', runnerId: 'runner-other', always: false, guest: {} },
      { id: OWN, alias: 'own', name: 'Own', setupDone: true, home: '/h', use: 'own', runnerId: 'runner-own', always: true },
    ],
  });
  t.after(() => s.hm.shutdown());
  s.runner('runner-devbox', 'both');
  s.runner('runner-other', 'both');
  await s.hm.setVia(GUEST, 'foliation');
  await s.hm.setVia(PLAIN, 'foliation-only');
  assert.deepEqual([s.saved(GUEST).always, s.saved(PLAIN).always], [false, false]);

  // Set back to SSH on its page.
  await s.hm.setVia(GUEST, 'ssh');
  assert.deepEqual([s.saved(GUEST).via, s.saved(GUEST).alwaysBefore, s.saved(GUEST).always, s.saved(GUEST).connect], [undefined, undefined, true, true]);
  assert.equal(s.tunnel('devbox').wanted, true);
  assert.equal(s.view(GUEST).via, 'ssh');

  // Sign out: every host on Foliation goes back to SSH, connected now, its Always connect as before.
  s.runner('runner-devbox', 'both');
  await s.hm.setVia(GUEST, 'foliation');
  s.hm.signedOut();
  for (const id of [GUEST, PLAIN]) assert.equal(s.saved(id).via, undefined);
  assert.deepEqual([s.saved(GUEST).always, s.saved(PLAIN).always, s.saved(OWN).always], [true, false, true]);
  assert.equal(s.tunnel('devbox').wanted, true);
  assert.equal(s.tunnel('other').wanted, true, 'connected now even without Always connect: it was in use');
  assert.equal(s.tunnel('own'), undefined, 'a host on SSH all along is left as it was');
});

test('the runner a host uses is never taken from the web app for an SSH check; a fallback survives Check again', async (t) => {
  const s = setup();
  t.after(() => s.hm.shutdown());
  s.runner('runner-devbox', 'cloud');
  // runnerOf is only ever the runner here (over SSH): Connect's wait and the switch's check rely on it.
  assert.equal(s.hm.runnerOf(s.hm.host(GUEST)), undefined);
  s.runner('runner-devbox', 'both');
  assert.ok(s.hm.runnerOf(s.hm.host(GUEST)));
  await s.hm.setVia(GUEST, 'foliation');
  s.runner('runner-devbox', 'gone');
  s.advance(FALLBACK_MS);
  assert.equal(s.tunnel().wanted, true);
  // A setup that fails while falling back leaves the fallback's tunnel alone.
  assert.equal(s.hm.wantsTunnel(s.hm.host(GUEST)), true);
  const l = s.hm.liveOf(GUEST);
  l.fallback = false;
  assert.equal(s.hm.wantsTunnel(s.hm.host(GUEST)), false, 'through Foliation and not falling back: no tunnel wanted');
});

test("the web app's runners hidden here: kept, never a host's, and only their notifications through the web app stay quiet", (t) => {
  // A saved id that is a host's runner now is never hidden.
  const s = setup({ hiddenCloud: ['runner-old', 'runner-devbox', 7, ''] });
  t.after(() => s.hm.shutdown());
  assert.deepEqual(s.hm.cloudHidden(), ['runner-old']);
  const seen = [];
  s.hm.on('hidden', (ids) => seen.push(ids));
  s.hm.setCloudHidden('runner-build', true);
  assert.deepEqual(seen.at(-1), ['runner-old', 'runner-build']);
  assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf8')).hiddenCloud, ['runner-old', 'runner-build']);
  assert.throws(() => s.hm.setCloudHidden('runner-devbox', true), (e) => e.code === 'is_host');
  assert.throws(() => s.hm.setCloudHidden('runner-local', true), /Invalid runner/);
  assert.throws(() => s.hm.setCloudHidden('x\n', true), /Invalid runner/);
  s.runner('runner-build', 'cloud');
  assert.equal(s.hm.hiddenNow('runner-build'), true);
  // The same id connected here (not through the web app): not hidden.
  s.runner('runner-build', 'local');
  assert.equal(s.hm.hiddenNow('runner-build'), false);
  s.hm.setCloudHidden('runner-build', false);
  assert.deepEqual(s.hm.cloudHidden(), ['runner-old']);
  // A hidden id that becomes a host's (joined later): no longer hidden, and the window is told.
  s.hm.setCloudHidden('runner-joined', true);
  s.hm.patch(s.hm.host(OWN), { runnerId: 'runner-joined' });
  assert.deepEqual(s.hm.cloudHidden(), ['runner-old']);
  assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf8')).hiddenCloud, ['runner-old']);
});

test('the window bridge: every hosts channel the preload uses is handled in main, through the checked handler', () => {
  const preload = readFileSync(join(__dirname, '..', 'electron', 'preload.cjs'), 'utf8');
  const main = readFileSync(join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
  const used = [...preload.matchAll(/invoke\('(hosts:[a-z-]+)'/g)].map((m) => m[1]);
  assert.ok(used.includes('hosts:set-via') && used.includes('hosts:set-cloud-hidden') && used.includes('hosts:cloud-hidden'));
  for (const ch of used) assert.ok(main.includes(`handle('${ch}'`), `${ch} handled through the checked handler`);
});
