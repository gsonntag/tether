// Guest mode (docs/notes/desktop-plan.md, "Guest mode"): a host that already runs a Tether runner taking
// more than one app is joined instead of getting a second runner. Over the fake ssh
// (test/helpers/fake-ssh.cjs), with a stand-in "cloud runner" in the host's home: a live process
// whose command runs a runner/src/index.ts, its discovery file, config folder and service unit. Every
// test checks that nothing of that runner is stopped, restarted, changed or removed.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { prepareTokens, ensureToken, dropToken, hostTokenName } = require('../electron/secrets.cjs');
const { HostError } = require('../electron/host-common.cjs');
const scripts = require('../electron/host-scripts.cjs');
const { SshHost, parseDiscovery } = require('../electron/ssh-host.cjs');
const { tunnelArgs } = require('../electron/host-tunnel.cjs');
const { runSetup, existingRunner, STEPS } = require('../electron/host-setup.cjs');
const { HostManager } = require('../electron/hosts.cjs');

const shortTmp = () => (process.platform === 'darwin' ? '/tmp' : tmpdir());
const tmp = () => mkdtempSync(join(process.env.TEST_TMP || shortTmp(), 'tether-guest-test-'));
const mode = (p) => statSync(p).mode & 0o777;
const FAKE_SSH = join(__dirname, 'helpers', 'fake-ssh.cjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const which = (cmd) => execFileSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).trim();
const INSTANCE = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const CLOUD_ID = 'instance-20260403-0633';
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A fake host (fake ssh), as hosts.test.cjs's, with a tiny runtime to upload. */
function fakeHost() {
  const root = tmp();
  writeFileSync(join(root, 'calls.log'), '');
  const env = { PATH: process.env.PATH, HOME: join(root, 'local-home'), TETHER_FAKE_SSH_ROOT: root };
  const runtime = join(root, 'runtime-src');
  mkdirSync(join(runtime, 'runner', 'src'), { recursive: true });
  mkdirSync(join(runtime, 'shared'), { recursive: true });
  writeFileSync(join(runtime, 'runner', 'package.json'), '{"name":"fake-runner"}');
  writeFileSync(join(runtime, 'runner', 'bun.lock'), '{}');
  writeFileSync(join(runtime, 'runner', 'src', 'index.ts'), 'setInterval(() => {}, 1000);\n');
  writeFileSync(join(runtime, 'shared', 'protocol.ts'), 'export const PROTOCOL_VERSION = 2;\n');
  const bun = Buffer.from(`#!/bin/sh\nif [ "$1" = --version ]; then echo 1.4.2; exit 0; fi\nif [ "$1" = install ]; then echo "fake install $*"; exit 0; fi\nexec ${which('bun')} "$@"\n`);
  const homeOf = (alias = 'devbox') => {
    const h = join(root, alias, 'home');
    mkdirSync(h, { recursive: true });
    return h;
  };
  return { root, env, runtime, bun, homeOf, ssh: (alias = 'devbox') => new SshHost({ alias, sshPath: FAKE_SSH, env }) };
}

/**
 * A stand-in cloud runner in `home`: a live process running …/runner/src/index.ts (as the real one's
 * `bun src/index.ts`), ~/.config/tether (runner.json, runner.env), the tether-runner unit, and with
 * `upstreams` its discovery file (runner/src/discovery.ts's shape) and a 700 upstreams.d.
 */
function cloudRunner(t, home, { upstreams = true, protocol = 2, active = true, id = CLOUD_ID, desktop = false } = {}) {
  const code = join(home, 'tether-prod', 'runner', 'src');
  mkdirSync(code, { recursive: true });
  writeFileSync(join(code, 'index.ts'), 'setInterval(() => {}, 1000);\n');
  const proc = spawn(which('bun'), [join(code, 'index.ts')], { stdio: 'ignore', detached: true });
  t.after(() => {
    try {
      process.kill(proc.pid, 'SIGKILL');
    } catch {}
  });
  const config = join(home, '.config', 'tether');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'runner.json'), `${JSON.stringify({ runnerId: id, name: 'dev' }, null, 2)}\n`);
  writeFileSync(join(config, 'runner.env'), 'TETHER_URL=https://tether.example\nTETHER_TOKEN=secret-cloud-token\n', { mode: 0o600 });
  const units = join(home, '.config', 'systemd', 'user');
  mkdirSync(units, { recursive: true });
  writeFileSync(join(units, 'tether-runner.service'), '[Service]\nExecStart=%h/.bun/bin/bun src/index.ts\n');
  if (active) writeFileSync(join(home, '.fake-active-units'), 'tether-runner.service\n');
  const upstreamsDir = join(config, 'upstreams.d');
  let discovery;
  if (upstreams) {
    mkdirSync(upstreamsDir, { mode: 0o700 });
    chmodSync(upstreamsDir, 0o700);
    writeFileSync(join(upstreamsDir, 'other-app.json'), '{"url":"https://x.example","token":"other-app-token"}\n', { mode: 0o600 });
    const dir = join(home, '.local', 'state', 'tether', 'runners');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    discovery = join(dir, `${id}.json`);
    writeFileSync(discovery, `${JSON.stringify({ runnerId: id, name: 'dev', pid: proc.pid, version: '0.1.0', protocol, configDir: config, upstreamsDir, multiHome: 1, service: 'tether-runner', desktop }, null, 2)}\n`, { mode: 0o600 });
  }
  return { proc, config, upstreamsDir, discovery, unit: join(units, 'tether-runner.service') };
}

/** Every file of the cloud runner's (config, unit, discovery) with its content hash: must not change. */
function cloudSnapshot(home, c) {
  const files = {};
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else files[p] = `${mode(p).toString(8)} ${createHash('sha256').update(readFileSync(p)).digest('hex')}`;
    }
  };
  walk(c.config);
  walk(join(home, '.config', 'systemd'));
  walk(join(home, '.local', 'state', 'tether'));
  walk(join(home, 'tether-prod'));
  return files;
}

/** What was asked of the shims (systemctl, launchctl…): nothing that changes the cloud runner's unit. */
function assertCloudUnitUntouched(root) {
  const log = existsSync(join(root, 'shims.log')) ? readFileSync(join(root, 'shims.log'), 'utf8') : '';
  for (const line of log.split('\n').filter((l) => /tether-runner(\.service)?\b/.test(l) && !/tether-desktop-runner/.test(l))) {
    assert.match(line, /systemctl --user is-active --quiet tether-runner(\.service)?$/, `only read: ${line}`);
  }
}

const discoveryLine = (alive, d) => `${alive ? 'yes' : 'no'} ${JSON.stringify(d)}`;
const DISC = { runnerId: CLOUD_ID, name: 'dev', pid: 42, version: '0.1.0', protocol: 2, configDir: '/home/t/.config/tether', upstreamsDir: '/home/t/.config/tether/upstreams.d', multiHome: 1, service: 'tether-runner', desktop: false };

test("tokens: a guest's token is named after the runner's own id; never app, runner or This computer's", () => {
  const f = join(tmp(), 'runner-tokens.json');
  prepareTokens(f);
  const t = ensureToken(f, CLOUD_ID);
  assert.equal(ensureToken(f, CLOUD_ID), t);
  assert.equal(prepareTokens(f, [CLOUD_ID, 'runner-devbox']).app.length > 20, true);
  assert.equal(JSON.parse(readFileSync(f, 'utf8'))[CLOUD_ID], t, 'kept across launches');
  for (const bad of ['app', 'runner', 'runner-local', 'a:b', 'x'.repeat(81), '', 'a/b', 'é', '.', '..', '.hidden', '-x', '_x']) {
    assert.equal(hostTokenName(bad), false, bad);
    assert.throws(() => ensureToken(f, bad));
  }
  dropToken(f, 'runner');
  dropToken(f, CLOUD_ID);
  assert.ok(!(CLOUD_ID in JSON.parse(readFileSync(f, 'utf8'))));
  assert.equal(scripts.hostRunnerId(CLOUD_ID), true);
  assert.equal(scripts.hostRunnerId('runner-local'), false);
  for (const bad of ['.x', '..', '-x', '_x']) assert.equal(scripts.hostRunnerId(bad), false, bad);
  assert.equal(scripts.hostRunnerId('x'.repeat(80)), true);
});

test('the tunnel: a guest forwards to its own socket, ~/.tether/run/<instance>.sock; nothing else', () => {
  const args = tunnelArgs({ alias: 'devbox', remoteSocket: `/home/t/.tether/run/${INSTANCE}.sock`, localSocket: '/x/app.sock' });
  assert.equal(args[args.indexOf('-R') + 1], `/home/t/.tether/run/${INSTANCE}.sock:/x/app.sock`);
  assert.throws(() => tunnelArgs({ alias: 'devbox', remoteSocket: '/home/t/.tether/run/other.sock', localSocket: '/x' }), /remote socket/);
  assert.throws(() => tunnelArgs({ alias: 'devbox', remoteSocket: '/home/t/.config/tether/upstreams.d/x.sock', localSocket: '/x' }), /remote socket/);
  assert.equal(scripts.guestSocket('/home/t', INSTANCE), `/home/t/.tether/run/${INSTANCE}.sock`);
  assert.equal(scripts.guestFileName(INSTANCE), `desktop-${INSTANCE}.json`);
  assert.throws(() => scripts.guestFileName('c'.repeat(60)), 'desktop-<instance> must fit the runner\'s 64-character names');
});

test('detection: a runner that takes more apps, one from before that, or none', () => {
  const p = (d, a = true) => parseDiscovery(discoveryLine(a, d));
  assert.deepEqual(existingRunner({}, 2), { state: 'none' });
  assert.equal(existingRunner({ runnersFound: [p(DISC)] }, 2).state, 'capable');
  assert.equal(existingRunner({ runnersFound: [p(DISC)] }, 2).runnerId, CLOUD_ID);
  assert.equal(existingRunner({ runnersFound: [p(DISC, false)] }, 2).state, 'stopped');
  const old = existingRunner({ runnersFound: [p({ ...DISC, protocol: 1 })] }, 2);
  assert.deepEqual([old.state, old.newer], ['mismatch', 'app']);
  assert.equal(existingRunner({ runnersFound: [p({ ...DISC, protocol: 3 })] }, 2).newer, 'runner');
  assert.equal(existingRunner({ runnersFound: [p({ ...DISC, desktop: true })] }, 2).state, 'none', "a desktop app's own runner is not offered");
  const legacy = existingRunner({ legacyConfig: 'yes', legacyId: CLOUD_ID, legacyUnit: 'active' }, 2);
  assert.deepEqual([legacy.state, legacy.runnerId, legacy.service], ['legacy', CLOUD_ID, 'tether-runner']);
  assert.equal(existingRunner({ legacyUnit: 'installed', legacyId: 'runner' }, 2).runnerId, null);
  // What isn't usable in a discovery file never reaches a script.
  for (const bad of [{ ...DISC, runnerId: 'runner' }, { ...DISC, runnerId: '../x' }, { ...DISC, upstreamsDir: 'rel/dir' }, { ...DISC, upstreamsDir: '/a b' }, { ...DISC, multiHome: 0 }]) assert.equal(p(bad), null, JSON.stringify(bad));
  assert.equal(parseDiscovery('yes not json'), null);
  const odd = p({ ...DISC, service: 'x;rm -rf /', name: 'dev\u0007é', version: '$(x)' });
  assert.deepEqual([odd.service, odd.name, odd.version], [null, 'dev', null]);
});

test('the probe over the fake ssh: finds the stand-in runner, a stopped or old one, and only reads', async (t) => {
  const f = fakeHost();
  const ssh = f.ssh();
  const home = f.homeOf();
  assert.deepEqual((await ssh.probe()).runnersFound, []);
  assert.equal(existingRunner(await ssh.probe(), 2).state, 'none');
  // From before discovery files: the config folder and an active tether-runner unit.
  const c = cloudRunner(t, home, { upstreams: false });
  const legacy = await ssh.probe();
  assert.deepEqual([legacy.legacyConfig, legacy.legacyId, legacy.legacyEnv, legacy.legacyUnit], ['yes', CLOUD_ID, 'yes', 'active']);
  assert.equal(existingRunner(legacy, 2).state, 'legacy');
  // With TETHER_UPSTREAMS_DIR: its discovery file, alive.
  const c2 = cloudRunner(t, f.homeOf('cloudbox'), {});
  const v = await f.ssh('cloudbox').probe();
  assert.equal(v.runnersFound.length, 1);
  assert.deepEqual([v.runnersFound[0].runnerId, v.runnersFound[0].alive, v.runnersFound[0].upstreamsDir, v.runnersFound[0].service], [CLOUD_ID, true, c2.upstreamsDir, 'tether-runner']);
  assert.equal(existingRunner(v, 2).state, 'capable');
  // A discovery file that is a link, or names a dead pid.
  const link = join(f.homeOf('cloudbox'), '.local', 'state', 'tether', 'runners', 'linked.json');
  symlinkSync(c2.discovery, link);
  assert.equal((await f.ssh('cloudbox').probe()).runnersFound.length, 1, 'links are skipped');
  process.kill(c2.proc.pid, 'SIGKILL');
  await sleep(200);
  assert.equal(existingRunner(await f.ssh('cloudbox').probe(), 2).state, 'stopped');
  assert.ok(alive(c.proc.pid), 'the legacy one runs on');
  assertCloudUnitUntouched(f.root);
});

/** A setup context over a stub ssh, as hosts.test.cjs's stubCtx, with the guest methods. */
function stubCtx(values, { host: hostOver = {}, ...over } = {}) {
  const calls = [];
  const ssh = {
    probe: async () => ({ ...values }),
    prepareFolder: async () => calls.push(['prepareFolder']),
    prepareGuestFolder: async () => calls.push(['prepareGuestFolder']),
    joinRunner: async (found, ep, instance) => calls.push(['joinRunner', found.runnerId, found.upstreamsDir, ep.socket, instance]),
    installBun: async () => calls.push(['installBun']),
    installRuntime: async (id) => (calls.push(['installRuntime']), (values.runtimesReady = [id])),
    writeEndpoint: async () => calls.push(['writeEndpoint']),
    ensureRunning: async () => (calls.push(['ensureRunning']), { running: true }),
    installService: async (o) => (calls.push(['installService']), Object.assign(values, { installedRuntime: o.runtimeId, installedMode: o.mode, installedBun: o.bun, installedRunnerId: o.runnerId, installedInstance: o.instance })),
  };
  const host = { alias: 'devbox', name: 'Dev box', runnerId: 'runner-devbox', home: '/home/t', setupDone: false, ...hostOver };
  const ctx = {
    ssh,
    alias: 'devbox',
    host,
    bunVersion: '1.4.2',
    instance: INSTANCE,
    runtimeId: '0.1.0-aaaaaaaaaaaa',
    archive: () => ({}),
    pinnedBun: async () => ({ version: '1.4.2', binary: Buffer.from('x'), sha256: 'a'.repeat(64) }),
    record: (v) => Object.assign(host, v),
    endpoint: () => ({ socket: '/home/t/.tether/run/app.sock', token: 't' }),
    guestEndpoint: () => ({ socket: `/home/t/.tether/run/${INSTANCE}.sock`, token: 't', kind: 'desktop', label: 'Tether on mac', instance: INSTANCE }),
    runnerEnv: () => ({ HOME: '/home/t' }),
    connect: async () => calls.push(['connect']),
    harnesses: async () => ({ list: ['Claude Code 2.0.0'], links: [] }),
    appProtocol: 2,
    ...over,
    found: (x) => (ctx.lastFound = x),
  };
  return { ctx, calls, host };
}
const LINUX = { os: 'Linux', arch: 'x86_64', osVersion: 'Ubuntu 24.04', home: '/home/t', hostname: 'devbox', git: 'git version 2.43.0', bunFound: [{ version: '1.4.2', path: '/home/t/.bun/bin/bun' }], runtimesReady: [], logind: 'yes', systemdUser: 'yes', linger: 'yes', killUserProcesses: 'b false' };
const CAPABLE = { ...LINUX, runnersFound: [parseDiscovery(discoveryLine(true, DISC))] };

test('the existing step: asks once, with the owner-rights consent, and changes nothing until answered', async () => {
  const { ctx, calls } = stubCtx({ ...CAPABLE });
  const r = await runSetup(ctx);
  assert.equal(r.ok, false);
  const step = r.steps.find((s) => s.id === 'existing');
  assert.equal(step.status, 'action');
  assert.equal(step.code, 'existing_runner');
  assert.equal(step.action.id, 'use_existing');
  assert.equal(step.action.label, 'Use the runner already on devbox');
  assert.equal(step.action.recommended, true);
  assert.match(step.action.description, /full owner rights/);
  assert.match(step.action.description, /never updates, restarts or removes that runner/);
  assert.match(step.action.description, /dev \(instance-20260403-0633\), as the tether-runner service/);
  assert.equal(step.action.secondary.id, 'install_separate');
  assert.match(step.action.secondary.description, /tether-desktop-runner/);
  assert.deepEqual(calls, [], 'nothing written, installed or connected before the answer');
  assert.equal(r.steps.findIndex((s) => s.id === 'existing'), r.steps.findIndex((s) => s.id === 'git') + 1, 'after git, before the owner step');
  assert.equal(ctx.lastFound.state, 'capable');
});

test('a guest skips the owner, Bun, runtime and service steps and joins instead; Check again never asks again', async () => {
  const { ctx, calls, host } = stubCtx({ ...CAPABLE }, { host: { use: 'guest', runnerId: CLOUD_ID } });
  const r = await runSetup(ctx);
  assert.equal(r.ok, true, JSON.stringify(r.steps.filter((s) => s.status !== 'ok')));
  assert.deepEqual(r.steps.map((s) => s.id), ['reach', 'host_key', 'sign_in', 'platform', 'git', 'existing', 'folder', 'linger', 'join', 'connect', 'harnesses']);
  assert.deepEqual(calls, [['prepareGuestFolder'], ['joinRunner', CLOUD_ID, DISC.upstreamsDir, `/home/t/.tether/run/${INSTANCE}.sock`, INSTANCE], ['connect']]);
  assert.match(r.steps.find((s) => s.id === 'existing').note, /^Uses dev \(instance-20260403-0633\), run by tether-runner/);
  assert.deepEqual(host.guest, { name: 'dev', service: 'tether-runner', upstreamsDir: DISC.upstreamsDir, configDir: DISC.configDir, version: '0.1.0' });
  // An own host never sees the join step; one already set up isn't asked (it may switch on its page).
  const own = stubCtx({ ...CAPABLE }, { host: { use: 'own' } });
  const r2 = await runSetup(own.ctx);
  assert.equal(r2.ok, true);
  assert.ok(!r2.steps.some((s) => s.id === 'join'));
  assert.ok(own.calls.some((c) => c[0] === 'installService'));
  assert.match(r2.steps.find((s) => s.id === 'existing').note, /switch this computer to it/);
  const done = stubCtx({ ...CAPABLE, installedInstance: INSTANCE }, { host: { setupDone: true } });
  assert.equal((await runSetup(done.ctx)).steps.find((s) => s.id === 'existing').status, 'ok');
  assert.deepEqual(STEPS.filter((s) => s.only === 'own').map((s) => s.id), ['owner', 'bun', 'runtime', 'service']);
});

test('a runner too old, not opted in, stopped or of another protocol: the person\'s own steps, and a separate runner', async () => {
  const legacy = await runSetup(stubCtx({ ...LINUX, legacyConfig: 'yes', legacyId: CLOUD_ID, legacyEnv: 'yes', legacyUnit: 'active' }).ctx);
  const s = legacy.steps.find((x) => x.id === 'existing');
  assert.equal(s.status, 'action');
  assert.match(s.message, /add TETHER_UPSTREAMS_DIR=1 to ~\/\.config\/tether\/runner\.env and restart it \(systemctl --user restart tether-runner\)/);
  assert.match(s.message, /never changes, starts or restarts it for you/);
  assert.match(s.message, /update it if it's older/);
  assert.equal(s.action.id, 'install_separate');
  const stopped = await runSetup(stubCtx({ ...LINUX, runnersFound: [parseDiscovery(discoveryLine(false, DISC))] }).ctx);
  assert.match(stopped.steps.find((x) => x.id === 'existing').message, /isn't running now.*systemctl --user start tether-runner/);
  const older = await runSetup(stubCtx({ ...LINUX, runnersFound: [parseDiscovery(discoveryLine(true, { ...DISC, protocol: 1 }))] }).ctx);
  assert.match(older.steps.find((x) => x.id === 'existing').message, /older than this app \(protocol 1; this app has 2\)/);
  const newer = await runSetup(stubCtx({ ...LINUX, runnersFound: [parseDiscovery(discoveryLine(true, { ...DISC, protocol: 3 }))] }).ctx);
  assert.match(newer.steps.find((x) => x.id === 'existing').message, /Update Tether on this computer/);
  // Already used as another host of this app's.
  const taken = await runSetup(stubCtx({ ...CAPABLE }, { runnerIdTaken: () => 'Cloud box' }).ctx);
  assert.match(taken.steps.find((x) => x.id === 'existing').message, /already uses as Cloud box/);
  assert.equal(taken.steps.find((x) => x.id === 'existing').action.id, 'install_separate');
  // A guest whose runner went away: no action, the steps to take there.
  const lost = await runSetup(stubCtx({ ...LINUX, legacyUnit: 'active', legacyConfig: 'yes' }, { host: { use: 'guest', runnerId: CLOUD_ID, guest: { name: 'dev', service: 'tether-runner', configDir: '/home/t/.config/tether' } } }).ctx);
  const ls = lost.steps.find((x) => x.id === 'existing');
  assert.equal(ls.status, 'failed');
  assert.match(ls.message, /doesn't take another app any more.*TETHER_UPSTREAMS_DIR=1 to ~\/\.config\/tether\/runner\.env/);
  const down = await runSetup(stubCtx({ ...LINUX, runnersFound: [parseDiscovery(discoveryLine(false, DISC))] }, { host: { use: 'guest', runnerId: CLOUD_ID } }).ctx);
  assert.equal(down.steps.find((x) => x.id === 'existing').code, 'guest_runner_stopped');
  const other = await runSetup(stubCtx({ ...LINUX, runnersFound: [parseDiscovery(discoveryLine(true, { ...DISC, runnerId: 'instance-other' }))] }, { host: { use: 'guest', runnerId: CLOUD_ID } }).ctx);
  assert.equal(other.steps.find((x) => x.id === 'existing').code, 'guest_other_runner');
});

test('the guest scripts only read the runner\'s things: no systemctl change, launchctl or kill in them', () => {
  const texts = { join: scripts.joinScript({ instance: INSTANCE, endpoint: { socket: '/s', token: 't' } }), leave: scripts.leaveScript(INSTANCE), check: scripts.guestCheckScript(INSTANCE, { clear: true }), probe: scripts.PROBE_SCRIPT };
  for (const [name, text] of Object.entries(texts)) {
    assert.ok(!/systemctl[^\n]*\b(stop|start|restart|reload|enable|disable|kill|daemon-reload|mask)\b/.test(text.replace(/is-active --quiet/g, '')), `${name}: no systemctl change`);
    assert.ok(!/launchctl/.test(text), `${name}: no launchctl`);
    assert.ok(!/\bkill\b(?! -0)/.test(text), `${name}: no kill but kill -0`);
    assert.ok(!/\brm -r/.test(text), `${name}: no recursive rm`);
    const f = join(tmp(), `${name}.sh`);
    writeFileSync(f, text);
    execFileSync('sh', ['-n', f]);
  }
  assert.ok(!/tether-runner/.test(texts.leave + texts.join), "they don't name the cloud runner's service at all");
  // Switching an own host stops only the app's own runner.
  const retire = scripts.retireOwnScript(INSTANCE);
  assert.ok(!/\btether-runner\.service/.test(retire) && retire.includes('tether-desktop-runner.service'));
  assert.ok(!/rm -rf/.test(retire), 'its files stay');
  // Its own tmux server goes with it (only the app's private socket), so no terminal or agent TUI is left unmanaged.
  assert.match(retire, /TMUX_TMPDIR="\$T\/tmux" tmux -L tether-desktop kill-server/);
  assert.ok(!/tmux -L tether kill-server|tmux kill-server/.test(retire), "never the default or the cloud runner's tmux");
});

test('join replaces a link at the guest file name instead of writing through it', () => {
  const text = scripts.joinScript({ instance: INSTANCE, endpoint: { socket: '/s', token: 't' } });
  const link = text.indexOf('if [ -L "./');
  const mv = text.indexOf('mv -f "$tmp"');
  assert.ok(link > 0 && link < mv, 'the link check comes right before the move');
});

test('join over the fake ssh: its file, mode 600 through mktemp and mv, in the folder the runner names; and leave takes only it', async (t) => {
  const f = fakeHost();
  const ssh = f.ssh();
  const home = f.homeOf();
  const c = cloudRunner(t, home);
  const before = cloudSnapshot(home, c);
  const found = existingRunner(await ssh.probe(), 2);
  assert.equal(found.state, 'capable');
  const token = 'z'.repeat(43);
  await ssh.prepareGuestFolder();
  assert.equal(mode(join(home, '.tether')), 0o700);
  assert.equal(mode(join(home, '.tether', 'run')), 0o700);
  assert.deepEqual(readdirSync(join(home, '.tether')), ['run'], 'only ~/.tether/run: nothing installed');
  const socket = scripts.guestSocket(home, INSTANCE);
  await ssh.joinRunner(found, { socket, token, kind: 'desktop', label: 'Tether on mac', instance: INSTANCE }, INSTANCE);
  const file = join(c.upstreamsDir, `desktop-${INSTANCE}.json`);
  assert.equal(mode(file), 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { socket, token, kind: 'desktop', label: 'Tether on mac', instance: INSTANCE });
  assert.deepEqual(readdirSync(c.upstreamsDir).sort(), [`desktop-${INSTANCE}.json`, 'other-app.json'], 'no temporary file left');
  assert.ok(!readFileSync(join(f.root, 'calls.log'), 'utf8').includes(token), 'the token never goes in an argument');
  // Joining again rewrites it in place; a link where the file goes is replaced, its target untouched.
  const victim = join(f.root, 'victim');
  writeFileSync(victim, 'keep me');
  execFileSync('rm', [file]);
  symlinkSync(victim, file);
  await ssh.joinRunner(found, { socket, token, kind: 'desktop', label: 'Tether on mac', instance: INSTANCE }, INSTANCE);
  assert.ok(lstatSync(file).isFile() && !lstatSync(file).isSymbolicLink());
  assert.equal(readFileSync(victim, 'utf8'), 'keep me');
  // A second computer: its own file and socket, beside the first.
  await ssh.joinRunner(found, { socket: scripts.guestSocket(home, OTHER), token: 'y'.repeat(43), kind: 'desktop', label: 'Tether on other', instance: OTHER }, OTHER);
  assert.ok(existsSync(join(c.upstreamsDir, `desktop-${OTHER}.json`)));
  // Leave: its file and socket, nothing else (the other computer's file, the runner's own, its folder).
  execFileSync('python3', ['-c', `import socket; s=socket.socket(socket.AF_UNIX); s.bind(${JSON.stringify(socket)})`]);
  await ssh.leaveRunner(c.upstreamsDir, INSTANCE);
  assert.ok(!existsSync(file) && !existsSync(socket));
  assert.deepEqual(readdirSync(c.upstreamsDir).sort(), [`desktop-${OTHER}.json`, 'other-app.json']);
  await ssh.leaveRunner(c.upstreamsDir, OTHER);
  assert.deepEqual(readdirSync(c.upstreamsDir), ['other-app.json']);
  assert.ok(!existsSync(join(home, '.tether')), '~/.tether goes once empty');
  await ssh.leaveRunner(c.upstreamsDir, INSTANCE);
  // An install of the app's own beside it (a state file): ~/.tether/run stays.
  mkdirSync(join(home, '.tether', 'run'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, '.tether', 'state'), `instance=${OTHER}\n`);
  await ssh.leaveRunner(c.upstreamsDir, INSTANCE);
  assert.ok(existsSync(join(home, '.tether', 'run')));
  // The cloud runner: running, every file as it was, its unit only ever read.
  assert.ok(alive(c.proc.pid));
  delete before[file];
  const after = cloudSnapshot(home, c);
  assert.deepEqual(after, before);
  assertCloudUnitUntouched(f.root);
});

test('join refuses an unsafe or unnamed folder and writes nothing', async (t) => {
  const f = fakeHost();
  const ssh = f.ssh();
  const home = f.homeOf();
  const c = cloudRunner(t, home);
  const found = existingRunner(await ssh.probe(), 2);
  const ep = { socket: scripts.guestSocket(home, INSTANCE), token: 'z'.repeat(43), kind: 'desktop', label: 'x', instance: INSTANCE };
  const none = () => assert.ok(!readdirSync(c.upstreamsDir).some((n) => n.startsWith('desktop-')), 'nothing written');
  chmodSync(c.upstreamsDir, 0o755);
  await assert.rejects(ssh.joinRunner(found, ep, INSTANCE), (e) => e.code === 'guest_unsafe_folder' && /drwxr-xr-x/.test(e.message) && /chmod 700/.test(e.message));
  none();
  chmodSync(c.upstreamsDir, 0o700);
  // A link in place of the folder (pointing somewhere 700 of this user's): refused, nothing written there.
  const elsewhere = join(f.root, 'elsewhere');
  mkdirSync(elsewhere, { mode: 0o700 });
  execFileSync('mv', [c.upstreamsDir, `${c.upstreamsDir}.real`]);
  symlinkSync(elsewhere, c.upstreamsDir);
  await assert.rejects(ssh.joinRunner(found, ep, INSTANCE), (e) => e.code === 'guest_unsafe_folder' && /is a link/.test(e.message));
  assert.deepEqual(readdirSync(elsewhere), []);
  await assert.rejects(ssh.leaveRunner(c.upstreamsDir, INSTANCE), (e) => e.code === 'guest_unsafe_folder');
  execFileSync('rm', [c.upstreamsDir]);
  execFileSync('mv', [`${c.upstreamsDir}.real`, c.upstreamsDir]);
  // The discovery file names another folder now, or is gone (the runner restarted without it).
  await assert.rejects(ssh.joinRunner({ ...found, upstreamsDir: elsewhere }, ep, INSTANCE), (e) => e.code === 'guest_moved');
  assert.deepEqual(readdirSync(elsewhere), []);
  execFileSync('mv', [c.discovery, `${c.discovery}.away`]);
  await assert.rejects(ssh.joinRunner(found, ep, INSTANCE), (e) => e.code === 'guest_no_discovery');
  none();
  execFileSync('mv', [`${c.discovery}.away`, c.discovery]);
  // ~/.tether/run a link: refused before anything (the folder checks).
  assert.ok(!existsSync(join(home, '.tether')), 'a refused join makes nothing either');
  mkdirSync(join(home, '.tether'), { mode: 0o700 });
  symlinkSync(elsewhere, join(home, '.tether', 'run'));
  await assert.rejects(ssh.joinRunner(found, ep, INSTANCE), (e) => e.code === 'tether_not_folder');
  none();
  // Values that would change the script are refused before ssh runs.
  await assert.rejects(ssh.joinRunner({ ...found, runnerId: 'a;b' }, ep, INSTANCE), /invalid runner id/);
  await assert.rejects(ssh.joinRunner({ ...found, upstreamsDir: '/a b' }, ep, INSTANCE), /invalid upstreams folder/);
  assert.throws(() => scripts.joinScript({ instance: INSTANCE, endpoint: { socket: "/x'y", token: 't' } }), /invalid endpoint/);
  assert.ok(alive(c.proc.pid));
  assertCloudUnitUntouched(f.root);
});

test('the guest check before each connect only checks: runner down, file gone, service on without the folder', async (t) => {
  const f = fakeHost();
  const ssh = f.ssh();
  const home = f.homeOf();
  const c = cloudRunner(t, home);
  const g = { runnerId: CLOUD_ID, upstreamsDir: c.upstreamsDir, service: 'tether-runner.service' };
  assert.deepEqual(await ssh.guestCheck(g, INSTANCE), { running: true, joined: false, discovery: true, serviceActive: true });
  const found = existingRunner(await ssh.probe(), 2);
  await ssh.joinRunner(found, { socket: scripts.guestSocket(home, INSTANCE), token: 'z'.repeat(43), kind: 'desktop', label: 'x', instance: INSTANCE }, INSTANCE);
  // A stale socket of its own is cleared before the tunnel starts; another computer's stays.
  for (const i of [INSTANCE, OTHER]) execFileSync('python3', ['-c', `import socket; s=socket.socket(socket.AF_UNIX); s.bind(${JSON.stringify(scripts.guestSocket(home, i))})`]);
  assert.equal((await ssh.guestCheck(g, INSTANCE, { clearSocket: true })).joined, true);
  assert.ok(!existsSync(scripts.guestSocket(home, INSTANCE)) && existsSync(scripts.guestSocket(home, OTHER)));
  process.kill(c.proc.pid, 'SIGKILL');
  await sleep(200);
  assert.equal((await ssh.guestCheck(g, INSTANCE)).running, false, 'down: and nothing started it');
  assert.ok(!alive(c.proc.pid));
  assertCloudUnitUntouched(f.root);
});

/** The fake ssh's calls so far (argument arrays). */
const sshCalls = (f) => readFileSync(join(f.root, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
/** Like the real runner: once its file is in the folder and the app's tunnel is up, it connects. */
async function connectsWhenJoined(f, file, online, id = CLOUD_ID) {
  while (!existsSync(file) || !sshCalls(f).some((a) => a.includes('-R'))) await sleep(50);
  online(id);
}

/** A HostManager over the fake ssh with a stand-in local server client: runners appear when told. */
function manager(f, o = {}) {
  const dir = tmp();
  const tokensFile = join(dir, 'runner-tokens.json');
  prepareTokens(tokensFile);
  const client = Object.assign(new EventEmitter(), { runners: new Map(), rpc: async () => ({ state: 'signedIn' }) });
  const hm = new HostManager({ file: join(dir, 'hosts.json'), tokensFile, localSocket: join(dir, 's.sock'), client, runtime: { root: f.runtime, dev: true }, cacheDirs: [], env: f.env, sshPath: FAKE_SSH, instance: INSTANCE, runnerWaitMs: 15_000, tunnelBackoff: [200, 400], ...o });
  const online = (id) => {
    client.runners.set(id, { id, name: 'dev', harnesses: [{ id: 'claude', version: '2.0.0' }], upstreams: [{ kind: 'cloud', label: 'tether.example', connected: true }] });
    client.emit('runners');
  };
  return { hm, client, tokensFile, dir, online };
}
const settle = async (hm) => {
  await sleep(50);
  while (hm.locks.size) await sleep(50);
};

test('a host with the cloud runner, end to end: consent, use it, join, connect, Check again, Remove; the cloud runner untouched', async (t) => {
  const f = fakeHost();
  const home = f.homeOf();
  const c = cloudRunner(t, home);
  const before = cloudSnapshot(home, c);
  const { hm, tokensFile, online, dir } = manager(f);
  t.after(() => hm.shutdown());
  const v = hm.add('devbox', 'Dev box');
  await settle(hm);
  let view = hm.list()[0];
  const step = view.steps.find((s) => s.id === 'existing');
  assert.equal(step.status, 'action', JSON.stringify(view.steps.filter((s) => s.status !== 'ok')));
  assert.equal(step.action.id, 'use_existing');
  assert.equal(view.use, null);
  assert.deepEqual(view.existing, { state: 'capable', runnerId: CLOUD_ID, name: 'dev', service: 'tether-runner', upstreamsDir: c.upstreamsDir });
  assert.ok(!existsSync(join(home, '.tether')), 'nothing made before the answer');
  // Use it: the token is named after the runner's id, the file appears, the runner (stand-in) connects.
  const file = join(c.upstreamsDir, `desktop-${INSTANCE}.json`);
  const joined = connectsWhenJoined(f, file, online);
  await hm.chooseRunner(v.id, 'guest');
  await joined;
  await settle(hm);
  view = hm.list()[0];
  assert.equal(view.state, 'connected', JSON.stringify(view.steps.filter((s) => s.status !== 'ok')));
  assert.equal(view.use, 'guest');
  assert.equal(view.runnerId, CLOUD_ID);
  assert.deepEqual(view.guest, { name: 'dev', service: 'tether-runner', upstreamsDir: c.upstreamsDir });
  assert.equal(view.updateAvailable, false);
  assert.equal(view.runtimeId, null);
  const tokens = JSON.parse(readFileSync(tokensFile, 'utf8'));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).token, tokens[CLOUD_ID]);
  assert.ok(!('runner-devbox' in tokens));
  assert.deepEqual(HostManager.tokenNames(join(dir, 'hosts.json')), [CLOUD_ID]);
  assert.equal(JSON.parse(readFileSync(join(dir, 'hosts.json'), 'utf8')).hosts[0].use, 'guest');
  const tunnel = sshCalls(f).find((a) => a.includes('-R'));
  assert.equal(tunnel[tunnel.indexOf('-R') + 1].split(':')[0], `${home}/.tether/run/${INSTANCE}.sock`);
  assert.deepEqual(readdirSync(join(home, '.tether')), ['run'], 'no runtime, Bun, config or service of its own');
  // No Update runner or Take over for a guest; Check again doesn't ask again.
  await assert.rejects(hm.update(v.id), (e) => e.code === 'guest_no_update');
  await assert.rejects(hm.takeOver(v.id), (e) => e.code === 'guest_no_update');
  const again = await hm.check(v.id);
  assert.equal(again.ok, true, JSON.stringify(again.steps.filter((s) => s.status !== 'ok')));
  assert.throws(() => hm.chooseRunner(v.id, 'own'), /set up already/);
  // Remove: only its file and socket; the token goes; the cloud runner and all its files stay.
  await hm.remove(v.id);
  assert.ok(!existsSync(file));
  assert.ok(!(CLOUD_ID in JSON.parse(readFileSync(tokensFile, 'utf8'))));
  assert.equal(hm.hosts.length, 0);
  assert.ok(alive(c.proc.pid), 'the cloud runner runs on');
  assert.deepEqual(cloudSnapshot(home, c), before);
  assertCloudUnitUntouched(f.root);
});

test('a guest whose runner is down is told so before connecting; nothing starts it', async (t) => {
  const f = fakeHost();
  const home = f.homeOf();
  const c = cloudRunner(t, home, { active: false });
  const { hm } = manager(f, { runnerWaitMs: 1500 });
  t.after(() => hm.shutdown());
  const h = { id: 'h_00000000000000d1', alias: 'devbox', name: 'Dev box', runnerId: CLOUD_ID, home, setupDone: true, always: false, connect: false, use: 'guest', guest: { name: 'dev', service: 'tether-runner', upstreamsDir: c.upstreamsDir } };
  hm.hosts.push(h);
  process.kill(c.proc.pid, 'SIGKILL');
  await sleep(200);
  await hm.connect(h.id);
  await sleep(600);
  assert.match(hm.list()[0].error ?? '', /isn't running.*systemctl --user start tether-runner.*never starts it/);
  hm.disconnect(h.id);
  assertCloudUnitUntouched(f.root);
  assert.ok(!existsSync(join(f.root, 'shims.log')) || !/ (start|restart) /.test(readFileSync(join(f.root, 'shims.log'), 'utf8')), 'nothing was started');
});

test('the person picks a separate runner: today\'s install, and the question isn\'t asked again', async (t) => {
  const f = fakeHost();
  const home = f.homeOf();
  const c = cloudRunner(t, home);
  const { hm } = manager(f);
  t.after(() => hm.shutdown());
  const v = hm.add('devbox', '');
  await settle(hm);
  const r = hm.chooseRunner(v.id, 'own');
  await r.catch(() => {});
  await settle(hm);
  assert.equal(hm.hosts[0].use, 'own');
  assert.ok(existsSync(join(home, '.tether', 'runtime')), "today's install (its folders at least)");
  assert.ok(!readdirSync(c.upstreamsDir).some((n) => n.startsWith('desktop-')));
  assert.throws(() => hm.chooseRunner(v.id, 'guest'), /set up already/);
  assert.throws(() => hm.chooseRunner(v.id, 'both'), /Invalid choice/);
  // Stop the own runner the setup may have started (detached under the fake host).
  try {
    const pid = Number(readFileSync(join(home, '.tether', 'runner.pid'), 'utf8'));
    process.kill(pid, 'SIGKILL');
  } catch {}
  assert.ok(alive(c.proc.pid));
  assertCloudUnitUntouched(f.root);
});

/**
 * This computer's own install on the fake host, running (detached), as hosts.test.cjs makes it, and
 * a HostManager with that host in its list (set up, connected wanted). `ownPid()`: its runner now.
 */
async function ownHost(t, f, home, o = {}) {
  const ssh = f.ssh();
  const sha = createHash('sha256').update(f.bun).digest('hex');
  const bun = await ssh.installBun('1.4.2', f.bun, sha, INSTANCE);
  await ssh.installRuntime('0.1.0-test', scripts.runtimeArchive(f.runtime), bun, INSTANCE);
  const env = scripts.runnerEnvFor({ home, runnerId: 'runner-devbox', path: '/usr/bin:/bin' });
  await ssh.installService({ home, runtimeId: '0.1.0-test', bun, mode: 'detached', runnerId: 'runner-devbox', name: 'Dev box', env, instance: INSTANCE });
  const ownPid = () => Number(readFileSync(join(home, '.tether', 'runner.pid'), 'utf8'));
  const pids = new Set([ownPid()]);
  writeFileSync(join(home, '.tether', 'config', 'keys.json'), '{"kept":true}');
  const m = manager(f, o);
  // The manager first (its tunnel's check before each start would start the runner again), then
  // every runner of its that ran.
  t.after(async () => {
    m.hm.shutdown();
    await sleep(500);
    try {
      pids.add(ownPid());
    } catch {}
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  });
  const h = { id: 'h_00000000000000e1', alias: 'devbox', name: 'Dev box', runnerId: 'runner-devbox', home, setupDone: true, always: false, connect: true, use: 'own', mode: 'detached', runtimeId: '0.1.0-test', bun };
  m.hm.hosts.push(h);
  m.hm.save();
  ensureToken(m.tokensFile, 'runner-devbox');
  return { ...m, h, ownPid, pids };
}

test('Switch: a host this computer set up moves to the runner already there; its own runner stops, its files stay', async (t) => {
  const f = fakeHost();
  const home = f.homeOf();
  const c = cloudRunner(t, home);
  const before = cloudSnapshot(home, c);
  const { hm, tokensFile, online, h, ownPid } = await ownHost(t, f, home);
  const own = ownPid();
  const file = join(c.upstreamsDir, `desktop-${INSTANCE}.json`);
  // Its own runner runs on until the runner there has connected here (the switch is verified first).
  let ownAliveWhenJoined;
  const joined = (async () => {
    while (!existsSync(file) || !sshCalls(f).some((a) => a.includes('-R') && a[a.indexOf('-R') + 1].includes(`${INSTANCE}.sock`))) await sleep(50);
    ownAliveWhenJoined = alive(own);
    online(CLOUD_ID);
  })();
  await hm.switchToExisting(h.id);
  await joined;
  assert.equal(ownAliveWhenJoined, true, "this computer's own runner ran until the switch was verified");
  await settle(hm);
  await sleep(300);
  assert.ok(!alive(own), "this computer's own runner stopped");
  assert.ok(existsSync(join(home, '.tether', 'config', 'keys.json')) && existsSync(join(home, '.tether', 'runtime', '0.1.0-test')), 'its files stay');
  const view = hm.list()[0];
  assert.equal(view.use, 'guest');
  assert.equal(view.runnerId, CLOUD_ID);
  assert.equal(view.state, 'connected', JSON.stringify(view.steps.filter((s) => s.status !== 'ok')));
  const tokens = JSON.parse(readFileSync(tokensFile, 'utf8'));
  assert.ok(!('runner-devbox' in tokens) && CLOUD_ID in tokens, 'the old token went, the adopted one is there');
  await assert.rejects(hm.switchToExisting(h.id), /already uses/);
  assert.ok(alive(c.proc.pid));
  assert.deepEqual(Object.fromEntries(Object.entries(cloudSnapshot(home, c)).filter(([p]) => p !== file)), before);
  assertCloudUnitUntouched(f.root);
});

/** What a failed Switch must leave: the host as it was (own runner running, its token, hosts.json), nothing of it in the runner's folder, the error on its page. */
async function assertRolledBack(f, { hm, h, tokensFile, dir, ownPid }, c, error) {
  await settle(hm);
  const view = hm.list()[0];
  assert.equal(view.use, 'own');
  assert.equal(view.runnerId, 'runner-devbox');
  assert.equal(view.busy, null);
  assert.match(view.error ?? '', error);
  assert.match(view.error ?? '', /Nothing was switched: devbox keeps this computer's own runner/);
  assert.equal(h.mode, 'detached');
  const saved = JSON.parse(readFileSync(join(dir, 'hosts.json'), 'utf8')).hosts[0];
  assert.equal(saved.use, 'own');
  assert.equal(saved.runnerId, 'runner-devbox');
  const tokens = JSON.parse(readFileSync(tokensFile, 'utf8'));
  assert.ok('runner-devbox' in tokens && !(CLOUD_ID in tokens), 'its own token stays; the adopted one goes');
  assert.ok(!readdirSync(c.upstreamsDir).some((n) => n.startsWith('desktop-')), "nothing of this computer's left in the runner's folder");
  assert.ok(alive(ownPid()), "this computer's own runner runs");
  assert.ok(existsSync(join(h.home, '.tether', 'config', 'keys.json')));
  assert.ok(alive(c.proc.pid));
  assertCloudUnitUntouched(f.root);
}

test('Switch, joining fails: nothing changes; its own runner runs on and the error is shown', async (t) => {
  const f = fakeHost();
  const home = f.homeOf();
  const c = cloudRunner(t, home);
  const m = await ownHost(t, f, home);
  const own = m.ownPid();
  chmodSync(c.upstreamsDir, 0o755);
  await assert.rejects(m.hm.switchToExisting(m.h.id), (e) => e.code === 'guest_unsafe_folder');
  await assertRolledBack(f, m, c, /can be read by others/);
  assert.equal(m.ownPid(), own, 'never stopped');
});

test('Switch, the runner there never connects: its file goes again, its own runner runs on and connects again', async (t) => {
  const f = fakeHost();
  const home = f.homeOf();
  const c = cloudRunner(t, home);
  const m = await ownHost(t, f, home, { runnerWaitMs: 1500 });
  const own = m.ownPid();
  const file = join(c.upstreamsDir, `desktop-${INSTANCE}.json`);
  let joinedSeen = false;
  const watch = (async () => {
    while (!existsSync(file)) await sleep(20);
    joinedSeen = true;
    // A change saved meanwhile (Always connect) saves the host as it was, not as a guest on trial.
    m.hm.setAlways(m.h.id, true);
    const saved = JSON.parse(readFileSync(join(m.dir, 'hosts.json'), 'utf8')).hosts[0];
    assert.deepEqual([saved.use, saved.runnerId, saved.mode, saved.always], ['own', 'runner-devbox', 'detached', true]);
  })();
  await assert.rejects(m.hm.switchToExisting(m.h.id), (e) => e.code === 'runner_not_connected');
  await watch;
  assert.ok(joinedSeen, 'it had joined');
  await assertRolledBack(f, m, c, /didn't connect to this computer within 2 seconds/);
  assert.equal(m.ownPid(), own, 'never stopped');
  // Its own tunnel is back (the guest's ended).
  const l = m.hm.liveOf(m.h.id);
  assert.ok(l.tunnel?.wanted && l.tunnelFor.startsWith(`${home}/.tether/run/app.sock`));
  m.hm.disconnect(m.h.id);
});

test('Switch, stopping its own runner fails: rolled back, its own runner started again, the error shown', async (t) => {
  const f = fakeHost();
  const home = f.homeOf();
  const c = cloudRunner(t, home);
  const m = await ownHost(t, f, home);
  const own = m.ownPid();
  // A service file there that can't be removed: the retire stops the runner, then fails.
  const units = join(home, '.config', 'systemd', 'user');
  writeFileSync(join(units, 'tether-desktop-runner.service'), '[Service]\n');
  chmodSync(units, 0o555);
  t.after(() => chmodSync(units, 0o755));
  const file = join(c.upstreamsDir, `desktop-${INSTANCE}.json`);
  const joined = connectsWhenJoined(f, file, m.online);
  await assert.rejects(m.hm.switchToExisting(m.h.id), (e) => e.code === 'retire');
  await joined;
  await assertRolledBack(f, m, c, /could not stop its own runner on devbox/);
  assert.ok(!alive(own), 'the retire had stopped it');
  assert.notEqual(m.ownPid(), own, 'started again');
  m.pids.add(m.ownPid());
  m.hm.disconnect(m.h.id);
});

test('join and leave: a linked folder above the runner\'s is followed once, every folder on the way checked', async (t) => {
  const f = fakeHost();
  const ssh = f.ssh();
  const home = f.homeOf();
  const c = cloudRunner(t, home);
  const found = existingRunner(await ssh.probe(), 2);
  const ep = { socket: scripts.guestSocket(home, INSTANCE), token: 'z'.repeat(43), kind: 'desktop', label: 'x', instance: INSTANCE };
  const name = `desktop-${INSTANCE}.json`;
  const config = join(home, '.config', 'tether');
  // ~/.config/tether a link to a folder of this user's that only it may change: joined there.
  const safe = join(home, 'dotfiles');
  mkdirSync(safe, { mode: 0o755 });
  execFileSync('mv', [config, join(safe, 'tether')]);
  symlinkSync(join(safe, 'tether'), config);
  await ssh.joinRunner(found, ep, INSTANCE);
  assert.ok(existsSync(join(safe, 'tether', 'upstreams.d', name)));
  await ssh.leaveRunner(c.upstreamsDir, INSTANCE);
  assert.ok(!existsSync(join(safe, 'tether', 'upstreams.d', name)));
  // The same link to a folder inside one anybody may write to: refused, nothing written or removed.
  const open = join(f.root, 'open');
  mkdirSync(open);
  chmodSync(open, 0o777);
  execFileSync('mv', [join(safe, 'tether'), join(open, 'tether')]);
  execFileSync('rm', [config]);
  symlinkSync(join(open, 'tether'), config);
  await assert.rejects(ssh.joinRunner(found, ep, INSTANCE), (e) => e.code === 'guest_unsafe_folder' && /folder above/.test(e.message));
  assert.ok(!readdirSync(join(open, 'tether', 'upstreams.d')).some((n) => n.startsWith('desktop-')));
  writeFileSync(join(open, 'tether', 'upstreams.d', name), '{}', { mode: 0o600 });
  await assert.rejects(ssh.leaveRunner(c.upstreamsDir, INSTANCE), (e) => e.code === 'guest_unsafe_folder');
  assert.ok(existsSync(join(open, 'tether', 'upstreams.d', name)), 'left alone');
  execFileSync('rm', [join(open, 'tether', 'upstreams.d', name), config]);
  execFileSync('mv', [join(open, 'tether'), config]);
  // A real folder on the way that others may write to (not a link): refused too.
  chmodSync(join(home, '.config'), 0o777);
  await assert.rejects(ssh.joinRunner(found, ep, INSTANCE), (e) => e.code === 'guest_unsafe_folder' && /folder above/.test(e.message));
  chmodSync(join(home, '.config'), 0o755);
  await ssh.joinRunner(found, ep, INSTANCE);
  assert.ok(existsSync(join(c.upstreamsDir, name)));
  assert.ok(alive(c.proc.pid));
});

test('join: a folder moved or replaced while the file is being written gets nothing, and neither does the old one', async (t) => {
  const f = fakeHost();
  const ssh = f.ssh();
  const home = f.homeOf();
  const c = cloudRunner(t, home);
  const found = existingRunner(await ssh.probe(), 2);
  const ep = { socket: scripts.guestSocket(home, INSTANCE), token: 'z'.repeat(43), kind: 'desktop', label: 'x', instance: INSTANCE };
  // mktemp on the host swaps the folder first (once): moved away, and a new one (700, this user's) in its place.
  const shims = join(f.root, 'shims');
  mkdirSync(shims, { recursive: true });
  writeFileSync(join(shims, 'mktemp'), `#!/bin/sh\nif [ -f "$FAKE_SSH_ROOT/swap" ]; then U=$(cat "$FAKE_SSH_ROOT/swap"); rm -f "$FAKE_SSH_ROOT/swap"; mv "$U" "$U.moved" && mkdir -m 700 "$U"; fi\nexec ${which('mktemp')} "$@"\n`, { mode: 0o755 });
  writeFileSync(join(f.root, 'swap'), c.upstreamsDir);
  await assert.rejects(ssh.joinRunner(found, ep, INSTANCE), (e) => e.code === 'guest_folder_changed');
  assert.deepEqual(readdirSync(c.upstreamsDir), [], 'nothing in the new folder');
  assert.deepEqual(readdirSync(`${c.upstreamsDir}.moved`), ['other-app.json'], 'nor in the old one (its temp file went)');
  assert.ok(!existsSync(join(f.root, 'swap')), 'the swap happened');
  // Without a swap, the same join works.
  await ssh.joinRunner(found, ep, INSTANCE);
  assert.ok(existsSync(join(c.upstreamsDir, `desktop-${INSTANCE}.json`)));
});

test('a guest moved to Foliation: nothing on the host changes; the tunnel ends, its file stays for the fallback, which comes back over SSH', async (t) => {
  const f = fakeHost();
  const home = f.homeOf();
  const c = cloudRunner(t, home);
  let now = 5_000_000;
  const { hm, client, online } = manager(f, { now: () => now });
  t.after(() => hm.shutdown());
  const v = hm.add('devbox', 'Dev box');
  await settle(hm);
  const file = join(c.upstreamsDir, `desktop-${INSTANCE}.json`);
  const joined = connectsWhenJoined(f, file, online);
  await hm.chooseRunner(v.id, 'guest');
  await joined;
  await settle(hm);
  assert.equal(hm.list()[0].state, 'connected');
  const tunnelUp = () => hm.liveOf(v.id).tunnel?.wanted === true;
  assert.ok(tunnelUp());
  const calls = sshCalls(f).length;
  // Everything of the runner's (and this computer's file in its folder) from here on: never changed.
  const before = cloudSnapshot(home, c);
  // The web app lists it too (the bridge marks it), and its runner says it's connected to that web app
  // (manager()'s stand-in hello: tether.example): moved. No ssh call touches the host for that.
  client.emit('cloud', 'connected', 'tether.example');
  client.runners.set(CLOUD_ID, { ...client.runners.get(CLOUD_ID), alsoVia: 'cloud' });
  client.emit('runners');
  await hm.setVia(v.id, 'foliation');
  assert.equal(tunnelUp(), false, 'the tunnel ends');
  assert.equal(sshCalls(f).length, calls, 'nothing run on the host');
  assert.ok(existsSync(file), "this computer's file stays in the runner's folder");
  // The bridge shows it from the web app now.
  client.runners.set(CLOUD_ID, { id: CLOUD_ID, name: 'dev', via: 'cloud' });
  client.emit('runners');
  assert.deepEqual([hm.list()[0].state, hm.list()[0].path], ['connected', 'foliation']);
  // Foliation goes down: after 30 s the tunnel connects again, to the same socket, and its runner comes here.
  client.runners.delete(CLOUD_ID);
  client.emit('runners');
  now += 30_000;
  hm.evaluatePaths();
  assert.ok(tunnelUp(), 'the fallback');
  while (!sshCalls(f).slice(calls).some((a) => a.includes('-R'))) await sleep(50);
  const tunnel = sshCalls(f).slice(calls).find((a) => a.includes('-R'));
  assert.equal(tunnel[tunnel.indexOf('-R') + 1].split(':')[0], `${home}/.tether/run/${INSTANCE}.sock`);
  online(CLOUD_ID);
  assert.deepEqual([hm.list()[0].state, hm.list()[0].path, hm.list()[0].fallback], ['connected', 'ssh', true]);
  assert.ok(alive(c.proc.pid), 'the cloud runner runs on');
  assert.deepEqual(cloudSnapshot(home, c), before);
  assertCloudUnitUntouched(f.root);
});
