// SSH hosts (docs/notes/desktop-plan.md, PR 4): the pieces, with a fake ssh (test/helpers/fake-ssh.cjs)
// that runs "remote" commands locally in a temporary home per alias. Nothing real is reached, and
// no service is ever started under this machine's user manager (the fake's systemctl always fails).

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
// macOS's $TMPDIR (/var/folders/…) is too long for the Unix sockets the tests make (104 bytes).
const shortTmp = () => (process.platform === 'darwin' ? '/tmp' : tmpdir());
const { join } = require('node:path');
const { prepareTokens, ensureToken, dropToken, randomSecret } = require('../electron/secrets.cjs');
const { validateAlias, parseKeyValues, HostError } = require('../electron/host-common.cjs');
const assist = require('../electron/host-assist.cjs');
const scripts = require('../electron/host-scripts.cjs');
const { SshHost } = require('../electron/ssh-host.cjs');
const { HostTunnel, tunnelArgs } = require('../electron/host-tunnel.cjs');
const { runSetup, serviceMode, needsLinger } = require('../electron/host-setup.cjs');
const { HostManager, runnerIdFor, cleanName, validateHostId } = require('../electron/hosts.cjs');
const { hostTarget } = require('../electron/host-bun.cjs');
const { checkArgs } = require('../electron/bridge-guard.cjs');

const tmp = () => mkdtempSync(join(process.env.TEST_TMP || shortTmp(), 'tether-hosts-test-'));
const mode = (p) => statSync(p).mode & 0o777;
const FAKE_SSH = join(__dirname, 'helpers', 'fake-ssh.cjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REQUIRED = ['StrictHostKeyChecking=yes', 'UpdateHostKeys=no', 'RemoteCommand=none', 'ControlMaster=no', 'ControlPath=none'];
const hasHostKeyOptions = (a) => REQUIRED.every((o) => a.some((x, i) => x === o && a[i - 1] === '-o'));
const INSTANCE = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const which = (cmd) => execFileSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).trim();

test('tokens: hosts keep theirs across launches; added and dropped one at a time', () => {
  const f = join(tmp(), 'runner-tokens.json');
  const first = prepareTokens(f);
  const host = ensureToken(f, 'runner-devbox');
  assert.equal(ensureToken(f, 'runner-devbox'), host, 'kept once made');
  const saved = JSON.parse(readFileSync(f, 'utf8'));
  assert.equal(saved.app, first.app, "the app's token didn't change");
  assert.equal(mode(f), 0o600);
  // The next launch keeps the hosts hosts.json names, and only those.
  ensureToken(f, 'runner-gone');
  const next = prepareTokens(f, ['runner-devbox']);
  const after = JSON.parse(readFileSync(f, 'utf8'));
  assert.equal(after['runner-devbox'], host);
  assert.ok(!('runner-gone' in after));
  assert.equal(next.runner, first.runner);
  dropToken(f, 'runner-devbox');
  assert.ok(!('runner-devbox' in JSON.parse(readFileSync(f, 'utf8'))));
  dropToken(f, 'runner-local');
  dropToken(f, 'app');
  assert.ok(JSON.parse(readFileSync(f, 'utf8'))['runner-local'], "This computer's and the app's tokens are never dropped");
  assert.throws(() => ensureToken(f, 'runner-local'));
  assert.throws(() => ensureToken(f, 'app'));
  assert.throws(() => ensureToken(f, 'runner-a:b'));
});

test('aliases, names, ids and bridge arguments are checked', () => {
  for (const ok of ['devbox', 'me@devbox.example.com', 'host:2222', 'a_b-c.d']) assert.equal(validateAlias(ok), ok);
  for (const bad of ['-oProxyCommand=x', 'a b', 'a;b', '', 'x'.repeat(254), 'a$(b)', 'a\nb']) assert.throws(() => validateAlias(bad), HostError);
  assert.equal(cleanName('  Dev\nbox ', 'me@devbox'), 'Dev box');
  assert.equal(cleanName('', 'me@devbox'), 'devbox');
  assert.equal(runnerIdFor('DevBox.example.com', new Set()), 'runner-devbox');
  assert.equal(runnerIdFor('devbox', new Set(['runner-devbox'])), 'runner-devbox-2');
  assert.equal(runnerIdFor('local', new Set()), 'runner-local-2', "never This computer's id");
  assert.equal(runnerIdFor('é!', new Set()), 'runner-host');
  // Never the prefix a cloud web app reserves for the person's Mac (shared/peerLink.ts MAC_CLOUD_ID), suffixes included.
  assert.equal(runnerIdFor('mac-mini.lan', new Set()), 'runner-host-mac-mini');
  assert.equal(runnerIdFor('Mac', new Set()), 'runner-host-mac');
  assert.equal(runnerIdFor('mac', new Set(['runner-host-mac'])), 'runner-host-mac-2');
  assert.equal(runnerIdFor('macbox', new Set()), 'runner-macbox');
  assert.throws(() => validateHostId('../x'));
  assert.equal(validateHostId('h_0123456789abcdef'), 'h_0123456789abcdef');
  checkArgs(['a', undefined], ['string', 'string?']);
  checkArgs(['a', true, 3, ['x']], ['string', 'boolean', 'int', 'string[]']);
  assert.throws(() => checkArgs(['a', 'b'], ['string']), /Invalid/);
  assert.throws(() => checkArgs([{}], ['string']), /Invalid/);
  assert.throws(() => checkArgs([1.5], ['int']), /Invalid/);
  assert.throws(() => checkArgs(['x'.repeat(5000)], ['string']), /Invalid/);
  assert.equal(hostTarget('Linux', 'x86_64'), 'linux-x64');
  assert.equal(hostTarget('Darwin', 'arm64'), 'darwin-arm64');
  assert.equal(hostTarget('Linux', 'riscv64'), null);
  assert.deepEqual(parseKeyValues('a=1\nnot a line\nb=x\u0007y\nloginPath=' + 'p'.repeat(1000), ['loginPath']), { a: '1', b: 'xy', loginPath: 'p'.repeat(1000) });
});

test('assisted commands: exact argument arrays from checked values', () => {
  const copy = assist.assistedCommand('copy_ssh_key', { alias: 'devbox', configFile: '/tmp/x config' });
  assert.deepEqual([copy.file, ...copy.args], ['ssh-copy-id', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no', '-o', 'RemoteCommand=none', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-F', '/tmp/x config', 'devbox']);
  assert.ok(copy.display.startsWith('ssh-copy-id -o StrictHostKeyChecking=yes') && copy.display.endsWith("-F '/tmp/x config' devbox"));
  const sudo = assist.assistedCommand('sudo_linger', { alias: 'devbox', user: 'tester' });
  assert.equal(sudo.file, 'ssh');
  assert.deepEqual(sudo.args.slice(-4), ['sudo', 'loginctl', 'enable-linger', 'tester']);
  assert.ok(sudo.args.includes('-t') && !sudo.args.includes('BatchMode=yes'), 'a terminal, prompts allowed');
  assert.ok(hasHostKeyOptions(sudo.args), 'never accepts another host key, even in a terminal');
  assert.ok(hasHostKeyOptions(assist.assistedCommand('install_git', { alias: 'd', os: 'Darwin' }).args));
  assert.throws(() => assist.assistedCommand('sudo_linger', { alias: 'devbox', user: 'a;rm' }));
  assert.throws(() => assist.assistedCommand('rm_rf', { alias: 'devbox' }));
  assert.deepEqual(assist.assistedCommand('install_git', { alias: 'd', os: 'Linux', osVersion: 'Ubuntu 24.04 LTS' }).args.slice(-4), ['sudo', 'apt-get', 'install', 'git']);
  assert.throws(() => assist.assistedCommand('install_git', { alias: 'd', os: 'Linux', osVersion: 'Plan 9' }), HostError);
  assert.equal(assist.assistedCommand('remove_host_key', { alias: 'd', knownHostsName: '[127.0.0.1]:2222' }).display, "ssh-keygen -R '[127.0.0.1]:2222'");
  assert.deepEqual(assist.signInPlan({ methods: ['publickey', 'password'], keys: true, agent: 'empty' }), { primary: 'copy_ssh_key', secondary: 'add_ssh_key', explain: null });
  assert.equal(assist.signInPlan({ methods: ['keyboard-interactive'], keys: true, agent: 'keys' }).explain, 'no_keys_accepted');
  assert.equal(assist.signInPlan({ methods: null, keys: false, agent: 'none' }).primary, 'create_ssh_key');
});

test('the tunnel: a Unix socket forward to the server socket, with the plan\'s options', () => {
  const args = tunnelArgs({ alias: 'devbox', remoteSocket: '/home/me/.tether/run/app.sock', localSocket: '/Users/me/.tether-desktop/run/app.sock' });
  for (const o of ['StreamLocalBindUnlink=yes', 'ExitOnForwardFailure=yes', 'ServerAliveInterval=15', 'BatchMode=yes']) assert.ok(args.includes(o), o);
  assert.ok(hasHostKeyOptions(args));
  const { sshArgs } = require('../electron/ssh-host.cjs');
  assert.ok(hasHostKeyOptions(sshArgs('devbox', 'true', undefined)));
  assert.ok(args.includes('-N'));
  assert.equal(args[args.indexOf('-R') + 1], '/home/me/.tether/run/app.sock:/Users/me/.tether-desktop/run/app.sock');
  assert.equal(args.at(-1), 'devbox');
  assert.ok(!args.includes('ClearAllForwardings=yes'), 'that would clear the -R too (checked with OpenSSH 9.6)');
  assert.throws(() => tunnelArgs({ alias: 'devbox', remoteSocket: '/home/%u/.tether/run/app.sock', localSocket: '/x' }), /remote socket/, 'no systemd specifiers');
  assert.throws(() => tunnelArgs({ alias: 'devbox', remoteSocket: '~/.tether/run/app.sock', localSocket: '/x' }), /remote socket/);
  assert.throws(() => tunnelArgs({ alias: 'devbox', remoteSocket: '/home/me/other.sock', localSocket: '/x' }), /remote socket/);
  assert.throws(() => tunnelArgs({ alias: 'devbox', remoteSocket: '/home/me/.tether/run/app.sock', localSocket: 'rel/x' }), /local socket/);
});

test('scripts: valid sh, values checked, the runner\'s environment follows the separation rule', () => {
  const dir = tmp();
  const check = (name, text) => {
    const f = join(dir, `${name}.sh`);
    writeFileSync(f, text);
    execFileSync('sh', ['-n', f]);
  };
  check('probe', scripts.PROBE_SCRIPT);
  check('bun', scripts.bunFinalizeScript(INSTANCE));
  check('runtime', scripts.runtimeFinalizeScript(INSTANCE, { takeOver: true }));
  check('ensure', scripts.ensureScript(INSTANCE, { clear: true }));
  check('remove', scripts.removeScript(INSTANCE));
  check('owner', scripts.ownerCheck(INSTANCE, { takeOver: true }));
  assert.throws(() => scripts.ensureScript('nope'));
  const env = scripts.runnerEnvFor({ home: '/home/me', runnerId: 'runner-devbox', path: '/usr/bin:/bin', extra: { TETHER_FAKE_HARNESS: '1', OPENAI_API_KEY: 'sk-x', TETHER_FAKE_X: 'a b;c' } });
  assert.equal(env.TETHER_RUNNER_ID, 'runner-devbox');
  assert.equal(env.TETHER_TMUX_SOCKET, 'tether-desktop');
  assert.notEqual(env.TETHER_TMUX_SOCKET, 'tether');
  assert.equal(env.TMUX_TMPDIR, '/home/me/.tether/tmux');
  assert.equal(env.TETHER_CONFIG_DIR, '/home/me/.tether/config');
  assert.equal(env.TETHER_DATA_DIR, '/home/me/.tether/data');
  assert.equal(env.TETHER_URL_FILE, '/home/me/.tether/config/endpoint.json');
  assert.equal(env.TETHER_DESKTOP_RUNNER, '1');
  assert.equal(env.TETHER_FAKE_HARNESS, '1');
  assert.ok(!('OPENAI_API_KEY' in env) && !('TETHER_FAKE_X' in env), 'only test knobs, and only plain values');
  const svc = scripts.installServiceScript({ home: '/home/me', runtimeId: '0.1.0-abc', bun: '/home/me/.tether/bun/1.4.2/bun', mode: 'systemd', runnerId: 'runner-devbox', name: "Dev 'box", env, instance: INSTANCE });
  check('service', svc);
  assert.ok(svc.includes('tether-desktop-runner.service') && !/\btether-runner\.service/.test(svc), "never the cloud runner's unit");
  assert.throws(() => scripts.installServiceScript({ home: '/home/me $(x)', runtimeId: 'a', bun: '/b/bun', mode: 'systemd', runnerId: 'runner-a', env }));
  assert.throws(() => scripts.installServiceScript({ home: '/home/me', runtimeId: '../a', bun: '/b/bun', mode: 'systemd', runnerId: 'runner-a', env }));
  assert.throws(() => scripts.installServiceScript({ home: '/home/me', runtimeId: 'a', bun: '/b/bun', mode: 'cron', runnerId: 'runner-a', env }));
  assert.throws(() => scripts.installServiceScript({ home: '/home/me', runtimeId: 'a', bun: '/b/bun', mode: 'systemd', runnerId: 'runner-local:x', env }));
  assert.throws(() => scripts.runtimeUploadCommand('a b'));
  assert.equal(scripts.runnerPathFor('/usr/bin:relative:/opt/x y:/home/me/.cargo/bin', '/home/me', '/home/me/.tether/bun/1.4.2').split(':')[0], '/usr/bin');
  assert.ok(!scripts.runnerPathFor('relative:/opt/x y', '/h', '/h/b').includes('relative'));
});

test('the runner upload: runner/ and shared/ sources only, deterministic, unpacks with tar', () => {
  const root = tmp();
  const put = (rel, text) => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  put('runner/package.json', '{}');
  put('runner/bun.lock', '{}');
  put('runner/src/index.ts', 'console.log(1)');
  put('runner/src/a.test.ts', 'test');
  put('runner/src/fixtures/x.json', '{}');
  put('runner/node_modules/z/index.js', '');
  put(`runner/src/${'deep/'.repeat(25)}long-file-name.ts`, 'x');
  put('shared/protocol.ts', 'export {}');
  put('shared/bun.lock', '{}');
  put('server/src/index.ts', 'no');
  const a = scripts.runtimeArchive(root);
  const b = scripts.runtimeArchive(root);
  assert.equal(a.sha256, b.sha256, 'the same sources make the same archive');
  const out = tmp();
  writeFileSync(join(out, 'a.tgz'), a.data);
  execFileSync('tar', ['-xzf', join(out, 'a.tgz'), '-C', out]);
  const files = execFileSync('find', ['.', '-type', 'f', '!', '-name', 'a.tgz'], { cwd: out, encoding: 'utf8' }).trim().split('\n').sort();
  assert.deepEqual(files, ['./runner/bun.lock', './runner/package.json', `./runner/src/${'deep/'.repeat(25)}long-file-name.ts`, './runner/src/index.ts', './shared/protocol.ts']);
  put('runner/src/index.ts', 'console.log(2)');
  assert.notEqual(scripts.runtimeArchive(root).contentHash, a.contentHash);
});

/** A setup context over a stub ssh whose probe answers `values`. */
function stubCtx(values, over = {}) {
  const calls = [];
  const ssh = {
    probe: async () => {
      if (values instanceof Error) throw values;
      return { ...values };
    },
    prepareFolder: async () => calls.push(['prepareFolder']),
    signInHelp: async () => ({ primary: 'copy_ssh_key', command: 'ssh-copy-id devbox', secondary: null, explain: null }),
    assistedCommand: async (fix) => ({ display: `cmd ${fix}` }),
    installBun: async (...a) => (calls.push(['installBun', a[0]]), (values.bunFound = [{ version: '1.4.2', path: '/home/t/.tether/bun/1.4.2/bun' }])),
    installRuntime: async (id) => (calls.push(['installRuntime', id]), (values.runtimesReady = [...(values.runtimesReady ?? []), id])),
    writeEndpoint: async (ep, instance) => calls.push(['writeEndpoint', ep.socket, instance]),
    ensureRunning: async (instance) => (calls.push(['ensureRunning', instance]), { running: true }),
    installService: async (o) => (calls.push(['installService', o.mode, o.runtimeId, o.instance]), Object.assign(values, { installedRuntime: o.runtimeId, installedMode: o.mode, installedBun: o.bun, installedRunnerId: o.runnerId, installedInstance: o.instance })),
  };
  const host = { alias: 'devbox', name: 'Dev box', runnerId: 'runner-devbox', home: '/home/t', setupDone: false };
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
    runnerEnv: () => ({ HOME: '/home/t' }),
    connect: async () => calls.push(['connect']),
    harnesses: async () => ({ list: ['Claude Code 2.0.0 signed in'], links: [] }),
    ...over,
  };
  return { ctx, calls, host };
}

const LINUX = { os: 'Linux', arch: 'x86_64', osVersion: 'Ubuntu 24.04', home: '/home/t', hostname: 'devbox', git: 'git version 2.43.0', bunFound: [], runtimesReady: [], logind: 'yes', systemdUser: 'yes', linger: 'yes', killUserProcesses: 'b false' };

test('setup: a fresh Linux host goes through every step, installing Bun and the runner', async () => {
  const values = { ...LINUX, bunFound: [{ version: '1.3.0', path: '/usr/local/bin/bun' }] };
  const { ctx, calls, host } = stubCtx(values);
  const progress = [];
  const r = await runSetup(ctx, { onProgress: (s) => progress.push(s) });
  assert.equal(r.ok, true, JSON.stringify(r.steps));
  assert.deepEqual(r.steps.map((s) => s.status), Array(r.steps.length).fill('ok'));
  assert.deepEqual(calls.map((c) => c[0]), ['prepareFolder', 'installBun', 'installRuntime', 'installService', 'writeEndpoint', 'connect']);
  assert.equal(calls.find((c) => c[0] === 'installService')[3], INSTANCE, 'the install stamps this computer');
  assert.deepEqual(calls.find((c) => c[0] === 'installService').slice(1), ['systemd', '0.1.0-aaaaaaaaaaaa', INSTANCE]);
  assert.equal(host.mode, 'systemd');
  assert.ok(progress.some((p) => p.find((s) => s.id === 'bun')?.status === 'running'));
  assert.match(r.steps.find((s) => s.id === 'bun').note, /Bun 1\.4\.2 \(~\/\.tether\/bun\/1\.4\.2\/bun\)/);
});

test('setup: a host already set up and running keeps its runner (no update) and just checks it', async () => {
  const values = { ...LINUX, bunFound: [{ version: '1.5.0', path: '/home/t/.bun/bin/bun' }], runtimesReady: ['0.0.9-old'], installedRuntime: '0.0.9-old', installedMode: 'systemd', installedBun: '/home/t/.bun/bin/bun', installedRunnerId: 'runner-devbox', installedInstance: INSTANCE };
  const { ctx, calls } = stubCtx(values);
  ctx.host.setupDone = true;
  const r = await runSetup(ctx);
  assert.equal(r.ok, true);
  assert.deepEqual(calls.map((c) => c[0]), ['prepareFolder', 'writeEndpoint', 'ensureRunning', 'connect']);
  assert.match(r.steps.find((s) => s.id === 'runtime').note, /update is available/);
  // Update runner installs the app's and restarts it.
  const u = stubCtx({ ...values }, { update: true });
  u.ctx.host.setupDone = true;
  assert.equal((await runSetup(u.ctx)).ok, true);
  assert.deepEqual(u.calls.map((c) => c[0]), ['prepareFolder', 'installRuntime', 'installService', 'writeEndpoint', 'connect']);
});

test('setup: failures stop at their step with the right fix', async () => {
  const unreachable = await runSetup(stubCtx(new HostError('could not reach', 'unreachable')).ctx);
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.steps[0].status, 'failed');
  assert.equal(unreachable.steps[1].status, 'pending');

  const key = await runSetup(stubCtx(new HostError('not trusted', 'host_key')).ctx);
  const hk = key.steps.find((s) => s.id === 'host_key');
  assert.equal(key.steps[0].status, 'ok', 'ssh reached it');
  assert.equal(hk.status, 'action');
  assert.equal(hk.action.id, 'accept_host_key');

  const changed = await runSetup(stubCtx(new HostError('CHANGED', 'host_key_changed')).ctx);
  assert.equal(changed.steps.find((s) => s.id === 'host_key').action.id, 'remove_host_key');
  assert.equal(changed.steps.find((s) => s.id === 'host_key').action.command, 'cmd remove_host_key');

  const auth = await runSetup(stubCtx(Object.assign(new HostError('refused', 'auth'), { methods: ['publickey', 'password'] })).ctx);
  const si = auth.steps.find((s) => s.id === 'sign_in');
  assert.equal(si.action.id, 'copy_ssh_key');
  assert.equal(si.action.kind, 'assisted');
  assert.equal(si.action.command, 'ssh-copy-id devbox');

  const win = await runSetup(stubCtx({ ...LINUX, os: 'Windows_NT' }).ctx);
  assert.equal(win.steps.find((s) => s.id === 'platform').status, 'failed');
  const musl = await runSetup(stubCtx({ ...LINUX, libc: 'musl' }).ctx);
  assert.match(musl.steps.find((s) => s.id === 'platform').message, /musl/);

  const nogit = await runSetup(stubCtx({ ...LINUX, git: '' }).ctx);
  assert.equal(nogit.steps.find((s) => s.id === 'git').action.id, 'install_git');

  const linger = await runSetup(stubCtx({ ...LINUX, linger: 'no' }).ctx);
  const ls = linger.steps.find((s) => s.id === 'linger');
  assert.equal(ls.action.id, 'enable_linger');
  const refused = await runSetup(stubCtx({ ...LINUX, linger: 'no' }, { lingerRefused: 'ssh -t devbox sudo loginctl enable-linger t' }).ctx);
  assert.equal(refused.steps.find((s) => s.id === 'linger').action.id, 'sudo_linger');

  const noharness = await runSetup(stubCtx({ ...LINUX }, { harnesses: async () => ({ list: [], links: [] }) }).ctx);
  assert.equal(noharness.steps.at(-1).status, 'failed');
  assert.match(noharness.steps.at(-1).message, /no harness/);

  const notConnected = await runSetup(stubCtx({ ...LINUX }, { connect: async () => Promise.reject(Object.assign(new HostError("didn't connect", 'runner_not_connected'), { log: ['boom'] })) }).ctx);
  const c = notConnected.steps.find((s) => s.id === 'connect');
  assert.equal(c.status, 'failed');
  assert.deepEqual(c.log, ['boom']);
});

test('service mode and linger: systemd only where linger keeps it; macOS launchd; else detached', () => {
  assert.equal(serviceMode({ os: 'Darwin' }), 'launchd');
  assert.equal(serviceMode({ os: 'Linux', systemdUser: 'yes', linger: 'yes' }), 'systemd');
  assert.equal(serviceMode({ os: 'Linux', systemdUser: 'yes', linger: 'no' }), 'detached');
  assert.equal(serviceMode({ os: 'Linux' }), 'detached');
  assert.equal(needsLinger({ os: 'Linux', logind: 'yes', systemdUser: 'yes', linger: 'no' }), true);
  assert.equal(needsLinger({ os: 'Linux', logind: 'yes', killUserProcesses: 'b true', linger: 'no' }), true);
  assert.equal(needsLinger({ os: 'Linux', logind: 'yes', killUserProcesses: 'b false', linger: 'no' }), false);
  assert.equal(needsLinger({ os: 'Linux' }), false);
  assert.equal(needsLinger({ os: 'Darwin', logind: 'yes', systemdUser: 'yes' }), false);
});

/** A fake host: ssh is the fake, the "runtime" a tiny runner that just stays up, Bun a wrapper. */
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
  writeFileSync(join(runtime, 'shared', 'protocol.ts'), 'export {};\n');
  // "Bun" on the host: says its version, fakes `install`, runs the real Bun otherwise.
  const bun = Buffer.from(`#!/bin/sh\nif [ "$1" = --version ]; then echo 1.4.2; exit 0; fi\nif [ "$1" = install ]; then echo "fake install $*"; exit 0; fi\nexec ${which('bun')} "$@"\n`);
  return { root, env, runtime, bun, ssh: (alias = 'devbox') => new SshHost({ alias, sshPath: FAKE_SSH, env }) };
}

test('a host over the fake ssh: probe, Bun, upload, endpoint, service (detached), ensure, remove', async (t) => {
  const f = fakeHost();
  const ssh = f.ssh();
  const home = join(f.root, 'devbox', 'home');
  let pid;
  t.after(() => {
    try {
      if (pid) process.kill(pid, 'SIGKILL');
    } catch {}
  });
  const v = await ssh.probe();
  assert.equal(v.home, home);
  assert.equal(v.tetherDir, 'missing');
  assert.notEqual(v.systemdUser, 'yes', "the fake's systemctl fails: never this machine's user manager");
  assert.ok(v.loginPath.length > 0);

  const { createHash } = require('node:crypto');
  const sha = createHash('sha256').update(f.bun).digest('hex');
  await assert.rejects(ssh.installBun('1.4.2', f.bun, 'b'.repeat(64), INSTANCE), /checksum/);
  assert.ok(!existsSync(join(home, '.tether', 'bun', '1.4.2', 'bun.partial')), 'a bad upload is deleted');
  const bun = await ssh.installBun('1.4.2', f.bun, sha, INSTANCE);
  assert.equal(bun, join(home, '.tether', 'bun', '1.4.2', 'bun'));
  assert.equal(mode(join(home, '.tether')), 0o700);
  for (const d of ['bun', 'runtime', 'config', 'data', 'tmux', 'run', 'logs']) assert.equal(mode(join(home, '.tether', d)), 0o700, d);

  const archive = scripts.runtimeArchive(f.runtime);
  await assert.rejects(ssh.installRuntime('0.1.0-test', { ...archive, sha256: 'c'.repeat(64) }, bun, INSTANCE), /checksum/);
  await ssh.installRuntime('0.1.0-test', archive, bun, INSTANCE);
  assert.ok(existsSync(join(home, '.tether', 'runtime', '0.1.0-test', '.complete')));
  assert.ok(existsSync(join(home, '.tether', 'runtime', '0.1.0-test', 'shared', 'protocol.ts')), 'shared/ beside runner/');
  assert.match(readFileSync(join(home, '.tether', 'logs', 'install.log'), 'utf8'), /fake install install --frozen-lockfile --production/);
  const v2 = await ssh.probe();
  assert.deepEqual(v2.runtimesReady, ['0.1.0-test']);
  assert.ok(SshHost.pickBun(v2, '1.4.2').path.endsWith('/.tether/bun/1.4.2/bun'));

  const token = randomSecret();
  await ssh.writeEndpoint({ socket: `${home}/.tether/run/app.sock`, token }, INSTANCE);
  const ep = join(home, '.tether', 'config', 'endpoint.json');
  assert.equal(JSON.parse(readFileSync(ep, 'utf8')).token, token);
  assert.equal(mode(ep), 0o600);
  assert.ok(!readFileSync(join(f.root, 'calls.log'), 'utf8').includes(token), 'the token never goes in an argument');

  const env = scripts.runnerEnvFor({ home, runnerId: 'runner-devbox', path: '/usr/bin:/bin' });
  await ssh.installService({ home, runtimeId: '0.1.0-test', bun, mode: 'detached', runnerId: 'runner-devbox', name: 'Dev box', env, instance: INSTANCE });
  pid = Number(readFileSync(join(home, '.tether', 'runner.pid'), 'utf8'));
  assert.ok(pid > 0 && process.kill(pid, 0));
  assert.equal(readFileSync(join(home, '.tether', 'state'), 'utf8'), `runtime=0.1.0-test\nbun=${bun}\nmode=detached\nrunnerId=runner-devbox\ninstance=${INSTANCE}\n`);
  assert.ok(execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).includes(`${home}/.tether/runtime/0.1.0-test/runner/src/index.ts`), 'run by its absolute path');
  assert.equal((await ssh.probe()).installedInstance, INSTANCE);
  assert.equal(mode(join(home, '.tether', 'runner.env')), 0o600);
  assert.equal(mode(join(home, '.tether', 'runner.pid')), 0o600);
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.tether', 'config', 'runner.json'), 'utf8')), { runnerId: 'runner-devbox', name: 'Dev box' });
  const v3 = await ssh.probe();
  assert.equal(v3.installedRuntime, '0.1.0-test');
  assert.equal(v3.installedRunnerId, 'runner-devbox');

  // A stale tunnel socket is cleared; a running runner is left alone; a dead one is started again.
  execFileSync('python3', ['-c', `import socket; s=socket.socket(socket.AF_UNIX); s.bind(${JSON.stringify(join(home, '.tether', 'run', 'app.sock'))})`]);
  assert.deepEqual(await ssh.ensureRunning(INSTANCE), { running: true, started: false });
  assert.ok(existsSync(join(home, '.tether', 'run', 'app.sock')), "a setup check leaves a (maybe live) tunnel's socket alone");
  // Another computer's Tether: nothing cleared, rewritten, restarted or removed, and nothing made or
  // chmodded first either (the ownership check is read-only and comes before the folder checks).
  chmodSync(join(home, '.tether', 'data'), 0o755);
  execFileSync('mv', [join(home, '.tether', 'logs'), join(home, '.tether', 'logs.away')]);
  await assert.rejects(ssh.ensureRunning(OTHER, { clearSocket: true }), (e) => e.code === 'other_instance');
  assert.ok(existsSync(join(home, '.tether', 'run', 'app.sock')));
  await assert.rejects(ssh.writeEndpoint({ socket: '/x/.tether/run/app.sock', token: 'z'.repeat(40) }, OTHER), (e) => e.code === 'other_instance');
  assert.equal(JSON.parse(readFileSync(ep, 'utf8')).token, token, 'the endpoint was not rewritten');
  await assert.rejects(ssh.removeAll(OTHER), (e) => e.code === 'other_instance');
  assert.ok(process.kill(pid, 0) && existsSync(join(home, '.tether', 'state')), 'not stopped, not removed');
  assert.equal(mode(join(home, '.tether', 'data')), 0o755, 'no chmod');
  assert.ok(!existsSync(join(home, '.tether', 'logs')), 'no folder made');
  execFileSync('mv', [join(home, '.tether', 'logs.away'), join(home, '.tether', 'logs')]);
  // Another computer took the host over since this setup's probe: the install refuses before any
  // write or restart, unless this invocation is a Take over.
  const state = join(home, '.tether', 'state');
  const mine = readFileSync(state, 'utf8');
  writeFileSync(state, mine.replace(`instance=${INSTANCE}`, `instance=${OTHER}`));
  const envBefore = readFileSync(join(home, '.tether', 'runner.env'), 'utf8');
  await assert.rejects(ssh.installService({ home, runtimeId: '0.1.0-test', bun, mode: 'detached', runnerId: 'runner-devbox', name: 'Dev box', env: { ...env, TETHER_TEST_X: '1' }, instance: INSTANCE }), (e) => e.code === 'other_instance');
  assert.ok(readFileSync(state, 'utf8').includes(`instance=${OTHER}`), 'state untouched');
  assert.equal(readFileSync(join(home, '.tether', 'runner.env'), 'utf8'), envBefore, 'runner.env untouched');
  assert.equal(Number(readFileSync(join(home, '.tether', 'runner.pid'), 'utf8')), pid, 'not restarted');
  await ssh.installService({ home, runtimeId: '0.1.0-test', bun, mode: 'detached', runnerId: 'runner-devbox', name: 'Dev box', env, instance: INSTANCE, takeOver: true });
  assert.ok(readFileSync(state, 'utf8').includes(`instance=${INSTANCE}`), 'taken over');
  pid = Number(readFileSync(join(home, '.tether', 'runner.pid'), 'utf8'));
  await ssh.writeEndpoint({ socket: `${home}/.tether/run/app.sock`, token }, INSTANCE);
  assert.deepEqual(await ssh.ensureRunning(INSTANCE, { clearSocket: true }), { running: true, started: false });
  assert.ok(!existsSync(join(home, '.tether', 'run', 'app.sock')), 'cleared before a tunnel starts');
  process.kill(pid, 'SIGKILL');
  await sleep(200);
  const again = await ssh.ensureRunning(INSTANCE);
  assert.deepEqual(again, { running: true, started: true });
  pid = Number(readFileSync(join(home, '.tether', 'runner.pid'), 'utf8'));

  // Remove takes the app's own entries only: someone else's file and folder in ~/.tether stay.
  writeFileSync(join(home, '.tether', 'notes.txt'), 'mine');
  mkdirSync(join(home, '.tether', 'leader'));
  writeFileSync(join(home, '.tether', 'leader', 'x'), 'mine too');
  await ssh.removeAll(INSTANCE);
  assert.deepEqual(execFileSync('ls', ['-A', join(home, '.tether')], { encoding: 'utf8' }).trim().split('\n').sort(), ['leader', 'notes.txt']);
  assert.equal(readFileSync(join(home, '.tether', 'leader', 'x'), 'utf8'), 'mine too');
  execFileSync('rm', ['-rf', join(home, '.tether', 'leader'), join(home, '.tether', 'notes.txt')]);
  await ssh.removeAll(INSTANCE);
  assert.ok(!existsSync(join(home, '.tether')), '~/.tether goes once empty');
  // Every ssh on the way had the host key options (the fake refuses calls without them, too).
  const calls = readFileSync(join(f.root, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => !a.includes('-G'));
  assert.ok(calls.length >= 10);
  for (const a of calls) assert.ok(hasHostKeyOptions(a), JSON.stringify(a));
  await sleep(200);
  assert.throws(() => process.kill(pid, 0), 'the runner stopped');
  pid = undefined;
});

test('ssh failures become messages that say what to do; host keys of unknown hosts are not trusted', async () => {
  const f = fakeHost();
  await assert.rejects(f.ssh('unreachable-x').probe(), (e) => e.code === 'unreachable' && !/Name or service/.test(e.message));
  await assert.rejects(f.ssh('refused-x').probe(), (e) => e.code === 'auth' && e.methods.includes('password'));
  await assert.rejects(f.ssh('hostkey-x').probe(), (e) => e.code === 'host_key');
  assert.equal(await f.ssh('hostkey-x').hostKeyState(), 'unknown');
  await assert.rejects(f.ssh('changed-x').probe(), (e) => e.code === 'host_key_changed' && /CHANGED/.test(e.message) && /never accepts a changed host key/.test(e.message));
  assert.equal(await f.ssh('changed-x').hostKeyState(), 'changed');
  await assert.rejects(f.ssh('changed-x').scanHostKey(), (e) => e.code === 'host_key_changed');
  assert.equal(await f.ssh('devbox').hostKeyState(), 'trusted');
});

test('the tunnel keeps trying with backoff, and stops for good when told', async () => {
  const f = fakeHost();
  const states = [];
  let before = 0;
  const t = new HostTunnel({ alias: 'drop-me', remoteSocket: '/home/t/.tether/run/app.sock', localSocket: '/tmp/x.sock', sshPath: FAKE_SSH, env: f.env, backoff: [50, 100], upAfterMs: 100, beforeStart: async () => before++ });
  t.on('state', (s, d) => states.push([s, d]));
  t.start();
  await sleep(500);
  t.stop();
  assert.ok(before >= 3, `tried again (${before})`);
  assert.ok(states.some(([s, d]) => s === 'down' && /refused the connection's socket forward/.test(d) && /AllowStreamLocalForwarding/.test(d)));
  assert.equal(states.at(-1)[0], 'stopped');
  const n = before;
  await sleep(300);
  assert.equal(before, n, 'no more tries after stop');

  const up = new HostTunnel({ alias: 'devbox', remoteSocket: '/home/t/.tether/run/app.sock', localSocket: '/tmp/x.sock', sshPath: FAKE_SSH, env: f.env, upAfterMs: 100 });
  const seen = [];
  up.on('state', (s) => seen.push(s));
  up.start();
  await sleep(400);
  assert.deepEqual(seen, ['connecting', 'up']);
  const child = up.child;
  up.stop();
  await sleep(100);
  assert.ok(child.killed || child.exitCode !== null || child.signalCode);
  const changed = new HostTunnel({ alias: 'changed-x', remoteSocket: '/home/t/.tether/run/app.sock', localSocket: '/tmp/x.sock', sshPath: FAKE_SSH, env: f.env, backoff: [5000] });
  const why = new Promise((r) => changed.on('state', (s, d) => s === 'down' && r(d)));
  changed.start();
  assert.match(await why, /CHANGED, so Tether won't connect/);
  changed.stop();
  for (const a of readFileSync(join(f.root, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))) assert.ok(hasHostKeyOptions(a), JSON.stringify(a));
  const args = JSON.parse(readFileSync(join(f.root, 'calls.log'), 'utf8').trim().split('\n').filter((l) => l.includes('-R')).at(-2));
  assert.equal(args[args.indexOf('-R') + 1], '/home/t/.tether/run/app.sock:/tmp/x.sock');
});

test('a failed try is remembered while the next one runs; Retry tries now instead of after the wait', async () => {
  const f = fakeHost();
  let before = 0;
  const t = new HostTunnel({ alias: 'drop-me', remoteSocket: '/home/t/.tether/run/app.sock', localSocket: '/tmp/x.sock', sshPath: FAKE_SSH, env: f.env, backoff: [60_000], upAfterMs: 5000, beforeStart: async () => before++ });
  assert.equal(t.retryNow(), false, 'nothing to retry before it starts');
  const down = new Promise((r) => t.on('state', (s) => s === 'down' && r()));
  t.start();
  await down;
  assert.equal(t.state, 'down');
  assert.match(t.failure, /refused the connection's socket forward/);
  assert.equal(before, 1);
  // The wait is a minute: Retry starts the next try at once, and the failure stays until it ends.
  assert.equal(t.retryNow(), true);
  assert.equal(t.state, 'connecting');
  assert.match(t.failure, /refused/, 'still says why the last try failed');
  assert.equal(t.retryNow(), false, 'already trying');
  await sleep(50);
  assert.equal(before, 2);
  t.stop();
  assert.equal(t.failure, '', 'cleared when stopped');

  const up = new HostTunnel({ alias: 'devbox', remoteSocket: '/home/t/.tether/run/app.sock', localSocket: '/tmp/x.sock', sshPath: FAKE_SSH, env: f.env, upAfterMs: 50 });
  up.failure = 'old';
  up.start();
  await sleep(250);
  assert.equal(up.state, 'up');
  assert.equal(up.failure, '', 'cleared once up');
  up.stop();
});

test('the view: a host that keeps failing says why while it tries again; Connect on it tries now', async () => {
  const dir = tmp();
  const tokensFile = join(dir, 'runner-tokens.json');
  prepareTokens(tokensFile);
  const file = join(dir, 'hosts.json');
  writeFileSync(file, JSON.stringify({ hosts: [{ id: 'h_00000000000000b1', alias: 'away', name: 'away', runnerId: 'runner-x', home: '/home/t', setupDone: true, always: true, connect: true }] }));
  const { EventEmitter } = require('node:events');
  const client = Object.assign(new EventEmitter(), { runners: new Map() });
  const hm = new HostManager({ file, tokensFile, localSocket: '/tmp/x.sock', client, runtime: { root: dir, dev: true }, cacheDirs: [], instance: INSTANCE });
  const calls = [];
  const fake = { wanted: false, failure: '', start: () => ((fake.wanted = true), calls.push('start')), retryNow: () => calls.push('retryNow'), stop: () => {} };
  hm.tunnelFor = (h) => (hm.liveOf(h.id).tunnel = fake);
  const h = hm.hosts[0];
  const l = hm.liveOf(h.id);
  await hm.connect(h.id);
  assert.deepEqual(calls, ['start']);
  l.tunnelState = 'connecting';
  assert.equal(hm.view(h).failure, null, 'a first try is just connecting');
  fake.failure = 'The host could not be reached.';
  l.tunnelState = 'down';
  assert.equal(hm.view(h).state, 'reconnecting');
  assert.equal(hm.view(h).failure, 'The host could not be reached.');
  l.tunnelState = 'connecting';
  assert.equal(hm.view(h).state, 'connecting');
  assert.equal(hm.view(h).failure, 'The host could not be reached.', 'kept while the next try runs');
  await hm.connect(h.id);
  assert.deepEqual(calls, ['start', 'retryNow'], 'Connect on a host already trying: the next try now');
  l.tunnelState = 'stopped';
  assert.equal(hm.view(h).failure, null);
  hm.shutdown();
});

test('the host list: add starts setup, views carry no secrets, remove forgets the host and its token', async () => {
  const f = fakeHost();
  const dir = tmp();
  const tokensFile = join(dir, 'runner-tokens.json');
  prepareTokens(tokensFile);
  const { EventEmitter } = require('node:events');
  const client = Object.assign(new EventEmitter(), { runners: new Map() });
  const hm = new HostManager({ file: join(dir, 'hosts.json'), tokensFile, localSocket: '/tmp/x.sock', client, runtime: { root: f.runtime, dev: true }, cacheDirs: [join(dir, 'dl')], env: f.env, sshPath: FAKE_SSH });
  const changes = [];
  hm.on('changed', (l) => changes.push(l));
  const v = hm.add('unreachable-box', '');
  assert.equal(v.name, 'unreachable-box');
  assert.throws(() => hm.add('unreachable-box'), /already/);
  await sleep(50);
  while (hm.locks.size) await sleep(50);
  await sleep(60);
  const view = hm.list()[0];
  assert.equal(view.state, 'attention');
  assert.equal(view.steps[0].status, 'failed');
  assert.match(view.appRuntimeId, /^dev-[0-9a-f]{12}$/);
  assert.ok(changes.length > 0);
  assert.ok(!JSON.stringify(hm.list()).includes(JSON.parse(readFileSync(tokensFile, 'utf8')).app));
  assert.equal(mode(join(dir, 'hosts.json')), 0o600);
  // A host with a runner id and token, removed from the list only (it can't be reached).
  Object.assign(hm.hosts[0], { runnerId: 'runner-box', home: '/home/t' });
  ensureToken(tokensFile, 'runner-box');
  assert.deepEqual(HostManager.tokenNames(join(dir, 'hosts.json')), []);
  hm.save();
  assert.deepEqual(HostManager.tokenNames(join(dir, 'hosts.json')), ['runner-box']);
  await assert.rejects(hm.remove(v.id), /could not reach/);
  assert.equal(hm.hosts.length, 1, 'kept when removing on the host failed');
  await hm.remove(v.id, { forget: true });
  assert.equal(hm.hosts.length, 0);
  assert.ok(!('runner-box' in JSON.parse(readFileSync(tokensFile, 'utf8'))));
  hm.shutdown();
});

test('folders on the host: a link (or a file) where a folder of ~/.tether should be stops everything, changing nothing through it', async () => {
  const f = fakeHost();
  const ssh = f.ssh();
  const home = join(f.root, 'devbox', 'home');
  const { symlinkSync, lstatSync, chmodSync: chmod } = require('node:fs');
  await ssh.prepareFolder(INSTANCE);
  const outside = join(f.root, 'outside');
  mkdirSync(outside, { mode: 0o755 });
  chmod(outside, 0o755);
  // ~/.tether/run → elsewhere: refused, and elsewhere keeps its mode.
  execFileSync('rm', ['-rf', join(home, '.tether', 'run')]);
  symlinkSync(outside, join(home, '.tether', 'run'));
  execFileSync('python3', ['-c', `import socket; s=socket.socket(socket.AF_UNIX); s.bind(${JSON.stringify(join(outside, 'app.sock'))})`]);
  await assert.rejects(ssh.prepareFolder(INSTANCE), (e) => e.code === 'tether_not_folder' && e.message.startsWith('~/.tether/run on devbox is a link or a file'));
  writeFileSync(join(home, '.tether', 'state'), `mode=detached\ninstance=${INSTANCE}\n`);
  await assert.rejects(ssh.ensureRunning(INSTANCE), (e) => e.code === 'tether_not_folder');
  await assert.rejects(ssh.writeEndpoint({ socket: '/x/.tether/run/app.sock', token: 't'.repeat(40) }, INSTANCE), (e) => e.code === 'tether_not_folder');
  assert.equal(mode(outside), 0o755, 'no chmod through the link');
  assert.ok(existsSync(join(outside, 'app.sock')), 'no socket removed through the link');
  execFileSync('rm', [join(home, '.tether', 'run')]);
  // ~/.tether/runtime as a file; ~/.tether itself a link.
  writeFileSync(join(home, '.tether', 'runtime-x'), '');
  execFileSync('rm', ['-rf', join(home, '.tether', 'runtime')]);
  writeFileSync(join(home, '.tether', 'runtime'), 'not a folder');
  await assert.rejects(ssh.prepareFolder(INSTANCE), (e) => /~\/\.tether\/runtime on devbox is a link or a file/.test(e.message));
  execFileSync('rm', [join(home, '.tether', 'runtime')]);
  execFileSync('mv', [join(home, '.tether'), join(f.root, 'real-tether')]);
  symlinkSync(join(f.root, 'real-tether'), join(home, '.tether'));
  await assert.rejects(ssh.prepareFolder(INSTANCE), (e) => /^~\/\.tether on devbox is a link/.test(e.message));
  execFileSync('rm', [join(home, '.tether')]);
  // endpoint.json as a link to another file: replaced by a private regular file, the other untouched.
  await ssh.prepareFolder(INSTANCE);
  const victim = join(outside, 'victim');
  writeFileSync(victim, 'keep me');
  symlinkSync(victim, join(home, '.tether', 'config', 'endpoint.json'));
  const token = randomSecret();
  await ssh.writeEndpoint({ socket: `${home}/.tether/run/app.sock`, token }, INSTANCE);
  const ep = join(home, '.tether', 'config', 'endpoint.json');
  assert.ok(lstatSync(ep).isFile() && !lstatSync(ep).isSymbolicLink());
  assert.equal(mode(ep), 0o600);
  assert.equal(JSON.parse(readFileSync(ep, 'utf8')).token, token);
  assert.equal(readFileSync(victim, 'utf8'), 'keep me');
  assert.deepEqual(execFileSync('ls', [join(home, '.tether', 'config')], { encoding: 'utf8' }).trim().split('\n'), ['endpoint.json'], 'no temporary file left');
  // An upload never writes through a link either.
  symlinkSync(victim, join(home, '.tether', 'runtime', 'r1.tar.gz.partial'));
  await ssh.run(scripts.runtimeUploadCommand('r1'), Buffer.from('data'));
  assert.equal(readFileSync(victim, 'utf8'), 'keep me');
  assert.equal(readFileSync(join(home, '.tether', 'runtime', 'r1.tar.gz.partial'), 'utf8'), 'data');
});

test('two computers on one host: another computer\'s install is left alone until Take over', async () => {
  const theirs = { ...LINUX, bunFound: [{ version: '1.4.2', path: '/home/t/.bun/bin/bun' }], runtimesReady: ['0.1.0-aaaaaaaaaaaa'], installedRuntime: '0.1.0-aaaaaaaaaaaa', installedMode: 'systemd', installedBun: '/home/t/.bun/bin/bun', installedRunnerId: 'runner-devbox', installedInstance: OTHER };
  const a = stubCtx({ ...theirs });
  const r = await runSetup(a.ctx);
  const owner = r.steps.find((s) => s.id === 'owner');
  assert.equal(owner.status, 'action');
  assert.equal(owner.action.id, 'take_over');
  assert.match(owner.message, /^Set up by Tether on another computer/);
  assert.deepEqual(a.calls, [], 'nothing written, cleared, restarted or connected');
  // Take over: this computer installs (stamping its instance), then writes its endpoint.
  const b = stubCtx({ ...theirs }, { takeOver: true });
  const r2 = await runSetup(b.ctx);
  assert.equal(r2.ok, true);
  assert.deepEqual(b.calls.map((c) => c[0]), ['prepareFolder', 'installService', 'writeEndpoint', 'connect']);
  assert.equal(b.calls.find((c) => c[0] === 'installService')[3], INSTANCE);
  // A state from before instances counts as this computer's, and is stamped by a reinstall.
  const legacy = stubCtx({ ...theirs, installedInstance: undefined });
  assert.equal((await runSetup(legacy.ctx)).ok, true);
  assert.ok(legacy.calls.some((c) => c[0] === 'installService'));
});

test('setup notes forwardings in the user\'s ssh config; homes with "%" are refused', async () => {
  const f = fakeHost();
  assert.deepEqual(await f.ssh('forwards-box').configForwards(), ['localforward', 'dynamicforward']);
  assert.deepEqual(await f.ssh('devbox').configForwards(), []);
  const { ctx } = stubCtx({ ...LINUX });
  ctx.ssh.configForwards = async () => ['localforward'];
  const r = await runSetup(ctx);
  assert.match(r.steps[0].note, /LocalForward.*sets them up too/);
  const pct = await runSetup(stubCtx({ ...LINUX, home: '/home/%u' }).ctx);
  assert.equal(pct.steps.find((s) => s.id === 'platform').code, 'home_path');
  assert.throws(() => scripts.checkHome('/home/a%b'));
});

test('Remove: a failed removal keeps the host and its token; Remove waits for a tunnel check in progress', async () => {
  const f = fakeHost();
  const dir = tmp();
  const tokensFile = join(dir, 'runner-tokens.json');
  prepareTokens(tokensFile);
  const { EventEmitter } = require('node:events');
  const client = Object.assign(new EventEmitter(), { runners: new Map() });
  const hm = new HostManager({ file: join(dir, 'hosts.json'), tokensFile, localSocket: '/tmp/x.sock', client, runtime: { root: f.runtime, dev: true }, cacheDirs: [], env: f.env, sshPath: FAKE_SSH, instance: INSTANCE });
  assert.equal(hm.instance, INSTANCE);
  const h = { id: 'h_00000000000000aa', alias: 'devbox', name: 'Dev box', runnerId: 'runner-devbox', home: '/home/t', setupDone: true, auto: true, connect: true };
  hm.hosts.push(h);
  ensureToken(tokensFile, 'runner-devbox');
  const order = [];
  let removeFails = true;
  hm.ssh = () => ({
    ensureRunning: async () => {
      order.push('ensure:start');
      await sleep(300);
      order.push('ensure:end');
      return { running: true };
    },
    removeAll: async (instance) => {
      order.push(`remove:${instance === INSTANCE}`);
      if (removeFails) throw new HostError('could not remove (~/.tether/data is still there)', 'remove');
    },
  });
  const tunnel = hm.tunnelFor(h);
  tunnel.start();
  await sleep(20);
  await assert.rejects(hm.remove(h.id), /could not remove/);
  assert.deepEqual(order.slice(0, 3), ['ensure:start', 'ensure:end', 'remove:true'], 'Remove waited for the check before the tunnel');
  assert.equal(hm.hosts.length, 1, 'kept');
  assert.ok('runner-devbox' in JSON.parse(readFileSync(tokensFile, 'utf8')), 'its token kept');
  assert.match(hm.list()[0].error, /could not remove/);
  removeFails = false;
  await hm.remove(h.id);
  await sleep(400);
  assert.equal(hm.hosts.length, 0);
  assert.ok(!('runner-devbox' in JSON.parse(readFileSync(tokensFile, 'utf8'))));
  assert.equal(order.filter((o) => o === 'ensure:start').length, 1, 'no tunnel check after Remove');
  hm.shutdown();
  // The instance id is made once and kept, mode 600.
  const { appInstance } = require('../electron/hosts.cjs');
  const file = join(dir, 'instance.json');
  const id = appInstance(file);
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(appInstance(file), id);
  assert.equal(mode(file), 0o600);
});

test('a failed rm on the host is reported with what is left, and nothing is forgotten', async () => {
  const f = fakeHost();
  const ssh = f.ssh();
  const home = join(f.root, 'devbox', 'home');
  await ssh.prepareFolder(INSTANCE);
  mkdirSync(join(home, '.tether', 'data', 'stuck'));
  writeFileSync(join(home, '.tether', 'data', 'stuck', 'f'), 'x');
  chmodSync(join(home, '.tether', 'data', 'stuck'), 0o500);
  try {
    await assert.rejects(ssh.removeAll(INSTANCE), (e) => e.code === 'remove' && /~\/\.tether\/data are still there/.test(e.message) && /stays in the list/.test(e.message));
  } finally {
    chmodSync(join(home, '.tether', 'data', 'stuck'), 0o700);
  }
});

test('a Take over is for its own run only: after a failed one, Check again does not take over', async () => {
  const f = fakeHost();
  const dir = tmp();
  const tokensFile = join(dir, 'runner-tokens.json');
  prepareTokens(tokensFile);
  const { EventEmitter } = require('node:events');
  const client = Object.assign(new EventEmitter(), { runners: new Map() });
  const hm = new HostManager({ file: join(dir, 'hosts.json'), tokensFile, localSocket: '/tmp/x.sock', client, runtime: { root: f.runtime, dev: true }, cacheDirs: [], env: f.env, sshPath: FAKE_SSH, instance: INSTANCE });
  const h = { id: 'h_00000000000000bb', alias: 'devbox', name: 'Dev box', runnerId: 'runner-devbox', home: '/home/t', setupDone: true, auto: true, connect: true };
  hm.hosts.push(h);
  const installs = [];
  const values = { ...LINUX, bunFound: [{ version: '1.4.2', path: '/home/t/.bun/bin/bun' }], runtimesReady: [hm.runtimeInfo().id], installedRuntime: hm.runtimeInfo().id, installedMode: 'systemd', installedBun: '/home/t/.bun/bin/bun', installedRunnerId: 'runner-devbox', installedInstance: OTHER };
  hm.ssh = () => ({
    probe: async () => ({ ...values }),
    configForwards: async () => [],
    prepareFolder: async () => {},
    writeEndpoint: async () => installs.push('endpoint'),
    ensureRunning: async () => ({ running: true }),
    installService: async (o) => {
      installs.push(`install takeOver=${o.takeOver}`);
      throw new HostError('the install failed', 'service');
    },
  });
  const r1 = await hm.takeOver(h.id);
  assert.equal(r1.ok, false);
  assert.deepEqual(installs, ['install takeOver=true']);
  const r2 = await hm.check(h.id);
  assert.equal(r2.ok, false);
  assert.equal(r2.steps.find((s) => s.id === 'owner').action.id, 'take_over', 'asks again');
  assert.deepEqual(installs, ['install takeOver=true'], 'no install without a new Take over');
  hm.shutdown();
});

test('Remove when ~/.tether is already gone still removes the service definitions, and says when it can\'t', async () => {
  const f = fakeHost();
  const ssh = f.ssh();
  const home = join(f.root, 'devbox', 'home');
  const unitDir = join(home, '.config', 'systemd', 'user');
  const agents = join(home, 'Library', 'LaunchAgents');
  mkdirSync(unitDir, { recursive: true });
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(unitDir, 'tether-desktop-runner.service'), '[Service]\n');
  writeFileSync(join(unitDir, 'someone-else.service'), '[Service]\n');
  writeFileSync(join(agents, 'dev.tether.desktop.host-runner.plist'), '<plist/>');
  assert.ok(!existsSync(join(home, '.tether')));
  chmodSync(unitDir, 0o500);
  try {
    await assert.rejects(ssh.removeAll(INSTANCE), (e) => e.code === 'remove' && /~\/\.config\/systemd\/user\/tether-desktop-runner\.service/.test(e.message));
  } finally {
    chmodSync(unitDir, 0o700);
  }
  await ssh.removeAll(INSTANCE);
  assert.ok(!existsSync(join(unitDir, 'tether-desktop-runner.service')));
  assert.ok(!existsSync(join(agents, 'dev.tether.desktop.host-runner.plist')));
  assert.ok(existsSync(join(unitDir, 'someone-else.service')), "another service's unit stays");
  assert.ok(!existsSync(join(home, '.tether')), 'nothing made');
  // Another computer's state: refused before any change, even to the service definitions.
  mkdirSync(join(home, '.tether'), { mode: 0o700 });
  writeFileSync(join(home, '.tether', 'state'), `instance=${OTHER}\n`);
  writeFileSync(join(unitDir, 'tether-desktop-runner.service'), '[Service]\n');
  await assert.rejects(ssh.removeAll(INSTANCE), (e) => e.code === 'other_instance');
  assert.ok(existsSync(join(unitDir, 'tether-desktop-runner.service')));
});

test('Bun, the runner upload and the folder setup leave another computer\'s install alone; an unreadable state is refused', async () => {
  const f = fakeHost();
  const ssh = f.ssh();
  const home = join(f.root, 'devbox', 'home');
  await ssh.prepareFolder(INSTANCE);
  // Another computer's install, with a runtime of its own.
  writeFileSync(join(home, '.tether', 'state'), `runtime=their-rt\nmode=detached\ninstance=${OTHER}\n`);
  mkdirSync(join(home, '.tether', 'runtime', 'their-rt'));
  writeFileSync(join(home, '.tether', 'runtime', 'their-rt', '.complete'), '');
  chmodSync(join(home, '.tether', 'data'), 0o755);
  const { createHash } = require('node:crypto');
  const sha = createHash('sha256').update(f.bun).digest('hex');
  await assert.rejects(ssh.prepareFolder(INSTANCE), (e) => e.code === 'other_instance');
  await assert.rejects(ssh.installBun('1.4.2', f.bun, sha, INSTANCE), (e) => e.code === 'other_instance');
  const archive = scripts.runtimeArchive(f.runtime);
  await assert.rejects(ssh.installRuntime('0.1.0-mine', archive, '/x/bun', INSTANCE), (e) => e.code === 'other_instance');
  assert.ok(existsSync(join(home, '.tether', 'runtime', 'their-rt', '.complete')), "their runtime stays");
  assert.ok(!existsSync(join(home, '.tether', 'bun', '1.4.2', 'bun')), 'no Bun installed');
  assert.equal(mode(join(home, '.tether', 'data')), 0o755, 'no chmod');
  // A Take over may: the folder setup and Bun go ahead.
  await ssh.prepareFolder(INSTANCE, { takeOver: true });
  assert.equal(mode(join(home, '.tether', 'data')), 0o700);
  assert.match(await ssh.installBun('1.4.2', f.bun, sha, INSTANCE, { takeOver: true }), /\/\.tether\/bun\/1\.4\.2\/bun$/);
  // A state file that can't be read: which computer set it up is unknown, so nothing is changed.
  chmodSync(join(home, '.tether', 'state'), 0o000);
  try {
    for (const call of [() => ssh.prepareFolder(INSTANCE), () => ssh.ensureRunning(INSTANCE), () => ssh.removeAll(INSTANCE), () => ssh.writeEndpoint({ socket: '/x/.tether/run/app.sock', token: 't'.repeat(40) }, INSTANCE)]) {
      await assert.rejects(call(), (e) => e.code === 'tether_state' && /can't be read/.test(e.message));
    }
  } finally {
    chmodSync(join(home, '.tether', 'state'), 0o600);
  }
});

test('Remove also removes the enablement link systemd leaves when its user manager is unreachable', async () => {
  const f = fakeHost();
  const ssh = f.ssh();
  const home = join(f.root, 'devbox', 'home');
  const wants = join(home, '.config', 'systemd', 'user', 'default.target.wants');
  mkdirSync(wants, { recursive: true });
  const { symlinkSync } = require('node:fs');
  symlinkSync(join(home, '.config', 'systemd', 'user', 'tether-desktop-runner.service'), join(wants, 'tether-desktop-runner.service'));
  symlinkSync('/lib/systemd/user/other.service', join(wants, 'other.service'));
  chmodSync(wants, 0o500);
  try {
    await assert.rejects(ssh.removeAll(INSTANCE), (e) => /default\.target\.wants\/tether-desktop-runner\.service/.test(e.message));
  } finally {
    chmodSync(wants, 0o700);
  }
  await ssh.removeAll(INSTANCE);
  assert.deepEqual(execFileSync('ls', ['-A', wants], { encoding: 'utf8' }).trim(), 'other.service');
});

test('Update runner leaves the tunnel up (it restarts the runner only after ownership is confirmed on the host)', async () => {
  const f = fakeHost();
  const dir = tmp();
  const tokensFile = join(dir, 'runner-tokens.json');
  prepareTokens(tokensFile);
  const { EventEmitter } = require('node:events');
  const client = Object.assign(new EventEmitter(), { runners: new Map() });
  const hm = new HostManager({ file: join(dir, 'hosts.json'), tokensFile, localSocket: '/tmp/x.sock', client, runtime: { root: f.runtime, dev: true }, cacheDirs: [], env: f.env, sshPath: FAKE_SSH, instance: INSTANCE });
  const h = { id: 'h_00000000000000cc', alias: 'devbox', name: 'Dev box', runnerId: 'runner-devbox', home: '/home/t', setupDone: true, auto: true, connect: true };
  hm.hosts.push(h);
  const values = { ...LINUX, bunFound: [{ version: '1.4.2', path: '/home/t/.bun/bin/bun' }], runtimesReady: ['0.0.9-old'], installedRuntime: '0.0.9-old', installedMode: 'systemd', installedBun: '/home/t/.bun/bin/bun', installedRunnerId: 'runner-devbox', installedInstance: OTHER };
  const calls = [];
  hm.ssh = () => ({
    probe: async () => ({ ...values }),
    configForwards: async () => [],
    prepareFolder: async () => calls.push('prepareFolder'),
    installRuntime: async (id) => (calls.push('installRuntime'), (values.runtimesReady = [...values.runtimesReady, id])),
    installService: async () => calls.push('installService'),
    writeEndpoint: async () => calls.push('writeEndpoint'),
    ensureRunning: async () => ({ running: true }),
  });
  let stopped = 0;
  const real = hm.stopTunnel.bind(hm);
  hm.stopTunnel = (x) => (stopped++, real(x));
  // Another computer owns it: the update stops at the owner step, the tunnel untouched, nothing installed.
  const r = await hm.update(h.id);
  assert.equal(r.ok, false);
  assert.equal(r.steps.find((s) => s.id === 'owner').status, 'action');
  assert.equal(stopped, 0);
  assert.deepEqual(calls, []);
  // This computer's: installs and restarts there, still without stopping the tunnel first.
  values.installedInstance = INSTANCE;
  hm.connectNow = async () => {};
  hm.harnesses = async () => ({ list: ['Claude Code 2.0.0'], links: [] });
  const r2 = await hm.update(h.id);
  assert.equal(r2.ok, true, JSON.stringify(r2.steps?.filter((s) => s.status !== 'ok')));
  assert.equal(stopped, 0);
  assert.deepEqual(calls, ['prepareFolder', 'installRuntime', 'installService', 'writeEndpoint']);
  hm.shutdown();
});

test('Always connect: only those hosts connect at launch; older hosts keep how they connected; Disconnect holds until Connect', async () => {
  const dir = tmp();
  const tokensFile = join(dir, 'runner-tokens.json');
  prepareTokens(tokensFile);
  const file = join(dir, 'hosts.json');
  const base = { runnerId: 'runner-x', home: '/home/t', setupDone: true };
  writeFileSync(
    file,
    JSON.stringify({
      hosts: [
        // Saved before Always connect: connected at last close with Reconnect automatically → always.
        { id: 'h_00000000000000a1', alias: 'old-on', name: 'old on', ...base, auto: true, connect: true },
        { id: 'h_00000000000000a2', alias: 'old-off', name: 'old off', ...base, auto: false, connect: true },
        { id: 'h_00000000000000a3', alias: 'old-disc', name: 'old disc', ...base, auto: true, connect: false },
        { id: 'h_00000000000000a4', alias: 'new-on', name: 'new on', ...base, always: true, connect: false },
        { id: 'h_00000000000000a5', alias: 'new-off', name: 'new off', ...base, always: false, connect: true },
      ],
    }),
  );
  const { EventEmitter } = require('node:events');
  const client = Object.assign(new EventEmitter(), { runners: new Map() });
  const hm = new HostManager({ file, tokensFile, localSocket: '/tmp/x.sock', client, runtime: { root: dir, dev: true }, cacheDirs: [], instance: INSTANCE });
  const started = [];
  const stopped = [];
  hm.tunnelFor = (h) => {
    const l = hm.liveOf(h.id);
    return (l.tunnel ??= {
      start: () => (started.push(h.alias), (l.tunnelState = 'connecting')),
      stop: () => (stopped.push(h.alias), (l.tunnelState = 'stopped')),
    });
  };
  assert.deepEqual(hm.list().map((v) => [v.alias, v.always]), [['old-on', true], ['old-off', false], ['old-disc', false], ['new-on', true], ['new-off', false]]);
  hm.startAll();
  assert.deepEqual(started, ['old-on', 'new-on'], 'only Always connect hosts connect at launch');
  assert.equal(hm.list().find((v) => v.alias === 'new-off').state, 'disconnected');

  // Disconnect stops the tunnel and nothing starts it again by itself.
  const on = hm.hosts.find((h) => h.alias === 'old-on');
  hm.disconnect(on.id);
  assert.deepEqual(stopped, ['old-on']);
  assert.equal(on.connect, false);
  assert.equal(on.always, true, 'Disconnect keeps Always connect (the next launch connects)');
  // Connect starts it.
  await hm.connect(on.id);
  assert.deepEqual(started, ['old-on', 'new-on', 'old-on']);

  // Turning Always connect on connects a host that isn't; off leaves a connected one connected.
  const off = hm.hosts.find((h) => h.alias === 'new-off');
  hm.setAlways(off.id, true);
  await sleep(10);
  assert.deepEqual(started.at(-1), 'new-off');
  hm.setAlways(off.id, false);
  assert.equal(stopped.length, 1);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).hosts.find((h) => h.alias === 'new-off').always, false, 'saved');

  // A new host doesn't connect at launch unless set to (its setup, stubbed here, connects it now).
  hm.setup = async () => {};
  const added = hm.add('fresh-box', '');
  assert.equal(added.always, false);
  hm.shutdown();
});
