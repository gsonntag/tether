// SSH hosts (docs/notes/desktop-plan.md, PR 4): the pieces, with a fake ssh (test/helpers/fake-ssh.cjs)
// that runs "remote" commands locally in a temporary home per alias. Nothing real is reached, and
// no service is ever started under this machine's user manager (the fake's systemctl always fails).

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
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

const tmp = () => mkdtempSync(join(process.env.TEST_TMP || tmpdir(), 'tether-hosts-test-'));
const mode = (p) => statSync(p).mode & 0o777;
const FAKE_SSH = join(__dirname, 'helpers', 'fake-ssh.cjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hasHostKeyOptions = (a) => ['StrictHostKeyChecking=yes', 'UpdateHostKeys=no'].every((o) => a.some((x, i) => x === o && a[i - 1] === '-o'));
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
  assert.deepEqual([copy.file, ...copy.args], ['ssh-copy-id', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no', '-F', '/tmp/x config', 'devbox']);
  assert.equal(copy.display, "ssh-copy-id -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -F '/tmp/x config' devbox");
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
  assert.ok(!args.includes('ClearAllForwardings=yes'), 'that would clear the -R too');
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
  check('bun', scripts.bunFinalizeScript());
  check('runtime', scripts.runtimeFinalizeScript());
  check('ensure', scripts.ENSURE_SCRIPT);
  check('remove', scripts.REMOVE_SCRIPT);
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
  const svc = scripts.installServiceScript({ home: '/home/me', runtimeId: '0.1.0-abc', bun: '/home/me/.tether/bun/1.4.2/bun', mode: 'systemd', runnerId: 'runner-devbox', name: "Dev 'box", env });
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
    writeEndpoint: async (ep) => calls.push(['writeEndpoint', ep.socket]),
    ensureRunning: async () => (calls.push(['ensureRunning']), { running: true }),
    installService: async (o) => (calls.push(['installService', o.mode, o.runtimeId]), Object.assign(values, { installedRuntime: o.runtimeId, installedMode: o.mode, installedBun: o.bun, installedRunnerId: o.runnerId })),
  };
  const host = { alias: 'devbox', name: 'Dev box', runnerId: 'runner-devbox', home: '/home/t', setupDone: false };
  const ctx = {
    ssh,
    alias: 'devbox',
    host,
    bunVersion: '1.4.2',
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
  assert.deepEqual(calls.map((c) => c[0]), ['prepareFolder', 'installBun', 'installRuntime', 'writeEndpoint', 'installService', 'connect']);
  assert.deepEqual(calls.find((c) => c[0] === 'installService').slice(1), ['systemd', '0.1.0-aaaaaaaaaaaa']);
  assert.equal(host.mode, 'systemd');
  assert.ok(progress.some((p) => p.find((s) => s.id === 'bun')?.status === 'running'));
  assert.match(r.steps.find((s) => s.id === 'bun').note, /Bun 1\.4\.2 \(~\/\.tether\/bun\/1\.4\.2\/bun\)/);
});

test('setup: a host already set up and running keeps its runner (no update) and just checks it', async () => {
  const values = { ...LINUX, bunFound: [{ version: '1.5.0', path: '/home/t/.bun/bin/bun' }], runtimesReady: ['0.0.9-old'], installedRuntime: '0.0.9-old', installedMode: 'systemd', installedBun: '/home/t/.bun/bin/bun', installedRunnerId: 'runner-devbox' };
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
  assert.deepEqual(u.calls.map((c) => c[0]), ['prepareFolder', 'installRuntime', 'writeEndpoint', 'installService', 'connect']);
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
  await assert.rejects(ssh.installBun('1.4.2', f.bun, 'b'.repeat(64)), /checksum/);
  assert.ok(!existsSync(join(home, '.tether', 'bun', '1.4.2', 'bun.partial')), 'a bad upload is deleted');
  const bun = await ssh.installBun('1.4.2', f.bun, sha);
  assert.equal(bun, join(home, '.tether', 'bun', '1.4.2', 'bun'));
  assert.equal(mode(join(home, '.tether')), 0o700);
  for (const d of ['bun', 'runtime', 'config', 'data', 'tmux', 'run', 'logs']) assert.equal(mode(join(home, '.tether', d)), 0o700, d);

  const archive = scripts.runtimeArchive(f.runtime);
  await assert.rejects(ssh.installRuntime('0.1.0-test', { ...archive, sha256: 'c'.repeat(64) }, bun), /checksum/);
  await ssh.installRuntime('0.1.0-test', archive, bun);
  assert.ok(existsSync(join(home, '.tether', 'runtime', '0.1.0-test', '.complete')));
  assert.ok(existsSync(join(home, '.tether', 'runtime', '0.1.0-test', 'shared', 'protocol.ts')), 'shared/ beside runner/');
  assert.match(readFileSync(join(home, '.tether', 'logs', 'install.log'), 'utf8'), /fake install install --frozen-lockfile --production/);
  const v2 = await ssh.probe();
  assert.deepEqual(v2.runtimesReady, ['0.1.0-test']);
  assert.ok(SshHost.pickBun(v2, '1.4.2').path.endsWith('/.tether/bun/1.4.2/bun'));

  const token = randomSecret();
  await ssh.writeEndpoint({ socket: `${home}/.tether/run/app.sock`, token });
  const ep = join(home, '.tether', 'config', 'endpoint.json');
  assert.equal(JSON.parse(readFileSync(ep, 'utf8')).token, token);
  assert.equal(mode(ep), 0o600);
  assert.ok(!readFileSync(join(f.root, 'calls.log'), 'utf8').includes(token), 'the token never goes in an argument');

  const env = scripts.runnerEnvFor({ home, runnerId: 'runner-devbox', path: '/usr/bin:/bin' });
  await ssh.installService({ home, runtimeId: '0.1.0-test', bun, mode: 'detached', runnerId: 'runner-devbox', name: 'Dev box', env });
  pid = Number(readFileSync(join(home, '.tether', 'runner.pid'), 'utf8'));
  assert.ok(pid > 0 && process.kill(pid, 0));
  assert.match(readFileSync(join(home, '.tether', 'state'), 'utf8'), /^runtime=0\.1\.0-test\nbun=.*\nmode=detached\nrunnerId=runner-devbox\n$/);
  assert.equal(mode(join(home, '.tether', 'runner.env')), 0o600);
  assert.equal(mode(join(home, '.tether', 'runner.pid')), 0o600);
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.tether', 'config', 'runner.json'), 'utf8')), { runnerId: 'runner-devbox', name: 'Dev box' });
  const v3 = await ssh.probe();
  assert.equal(v3.installedRuntime, '0.1.0-test');
  assert.equal(v3.installedRunnerId, 'runner-devbox');

  // A stale tunnel socket is cleared; a running runner is left alone; a dead one is started again.
  execFileSync('python3', ['-c', `import socket; s=socket.socket(socket.AF_UNIX); s.bind(${JSON.stringify(join(home, '.tether', 'run', 'app.sock'))})`]);
  assert.deepEqual(await ssh.ensureRunning(), { running: true, started: false });
  assert.ok(existsSync(join(home, '.tether', 'run', 'app.sock')), "a setup check leaves a (maybe live) tunnel's socket alone");
  assert.deepEqual(await ssh.ensureRunning({ clearSocket: true }), { running: true, started: false });
  assert.ok(!existsSync(join(home, '.tether', 'run', 'app.sock')), 'cleared before a tunnel starts');
  process.kill(pid, 'SIGKILL');
  await sleep(200);
  const again = await ssh.ensureRunning();
  assert.deepEqual(again, { running: true, started: true });
  pid = Number(readFileSync(join(home, '.tether', 'runner.pid'), 'utf8'));

  await ssh.removeAll();
  assert.ok(!existsSync(join(home, '.tether')), '~/.tether is gone');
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
  assert.ok(states.some(([s, d]) => s === 'down' && /refused the forward/.test(d)));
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
  await ssh.prepareFolder();
  const outside = join(f.root, 'outside');
  mkdirSync(outside, { mode: 0o755 });
  chmod(outside, 0o755);
  // ~/.tether/run → elsewhere: refused, and elsewhere keeps its mode.
  execFileSync('rm', ['-rf', join(home, '.tether', 'run')]);
  symlinkSync(outside, join(home, '.tether', 'run'));
  execFileSync('python3', ['-c', `import socket; s=socket.socket(socket.AF_UNIX); s.bind(${JSON.stringify(join(outside, 'app.sock'))})`]);
  await assert.rejects(ssh.prepareFolder(), (e) => e.code === 'tether_not_folder' && e.message.startsWith('~/.tether/run on devbox is a link or a file'));
  await assert.rejects(ssh.ensureRunning(), (e) => e.code === 'tether_not_folder');
  await assert.rejects(ssh.writeEndpoint({ socket: '/x/.tether/run/app.sock', token: 't'.repeat(40) }), (e) => e.code === 'tether_not_folder');
  assert.equal(mode(outside), 0o755, 'no chmod through the link');
  assert.ok(existsSync(join(outside, 'app.sock')), 'no socket removed through the link');
  execFileSync('rm', [join(home, '.tether', 'run')]);
  // ~/.tether/runtime as a file; ~/.tether itself a link.
  writeFileSync(join(home, '.tether', 'runtime-x'), '');
  execFileSync('rm', ['-rf', join(home, '.tether', 'runtime')]);
  writeFileSync(join(home, '.tether', 'runtime'), 'not a folder');
  await assert.rejects(ssh.prepareFolder(), (e) => /~\/\.tether\/runtime on devbox is a link or a file/.test(e.message));
  execFileSync('rm', [join(home, '.tether', 'runtime')]);
  execFileSync('mv', [join(home, '.tether'), join(f.root, 'real-tether')]);
  symlinkSync(join(f.root, 'real-tether'), join(home, '.tether'));
  await assert.rejects(ssh.prepareFolder(), (e) => /^~\/\.tether on devbox is a link/.test(e.message));
  execFileSync('rm', [join(home, '.tether')]);
  // endpoint.json as a link to another file: replaced by a private regular file, the other untouched.
  await ssh.prepareFolder();
  const victim = join(outside, 'victim');
  writeFileSync(victim, 'keep me');
  symlinkSync(victim, join(home, '.tether', 'config', 'endpoint.json'));
  const token = randomSecret();
  await ssh.writeEndpoint({ socket: `${home}/.tether/run/app.sock`, token });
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
