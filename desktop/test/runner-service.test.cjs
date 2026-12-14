// This Mac's runner service (electron/runner-service.cjs): its environment (the separation rule),
// the launchd plist and systemd unit it writes, and each mode's start/status/stop. launchd and
// systemd are driven through a fake `exec` (nothing is installed on this machine); the detached
// mode runs a real (stand-in) process.

const test = require('node:test');
const assert = require('node:assert/strict');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { desktopPaths } = require('../electron/paths.cjs');
const { RunnerService, runnerEnv, prepareRunnerHome, launchdPlist, systemdUnit, unitNameFor, checkName, sdQuote, DEFAULT_LABEL } = require('../electron/runner-service.cjs');

const tmp = () => mkdtempSync(join(process.env.TEST_TMP || tmpdir(), 'tether-desktop-svc-'));

function setup() {
  const dir = tmp();
  const home = join(dir, 'home');
  mkdirSync(home);
  const paths = desktopPaths({ userData: join(home, 'data'), home, env: {} });
  return { dir, home, paths };
}

test('the runner\'s environment: every separation setting, its id, PATH; test knobs pass, nothing else does', () => {
  const { home, paths } = setup();
  const env = runnerEnv({ paths, home, user: 'me', shell: '/bin/zsh', path: '/opt/homebrew/bin:/usr/bin', env: { ANTHROPIC_API_KEY: 'sk-secret', TETHER_TOKEN: 'cloud', TETHER_URL: 'https://cloud', TETHER_CONFIG_DIR: '/home/me/.config/tether', FOLIATION_ISSUER: 'x', TETHER_FAKE_HARNESS: '1', TETHER_FAKE_SLOW_MS: '9', LANG: 'en_GB.UTF-8' } });
  assert.deepEqual(env, {
    HOME: home,
    USER: 'me',
    LOGNAME: 'me',
    SHELL: '/bin/zsh',
    LANG: 'en_GB.UTF-8',
    PATH: '/opt/homebrew/bin:/usr/bin',
    TETHER_DESKTOP_RUNNER: '1',
    TETHER_URL_FILE: paths.urlFile,
    TETHER_RUNNER_ID: 'runner-local',
    TETHER_CONFIG_DIR: join(home, '.tether-desktop', 'config'),
    TETHER_DATA_DIR: join(home, '.tether-desktop', 'data'),
    TETHER_TMUX_SOCKET: 'tether-desktop',
    TMUX_TMPDIR: join(home, '.tether-desktop', 'tmux'),
    TETHER_FAKE_HARNESS: '1',
    TETHER_FAKE_SLOW_MS: '9',
  });
});

test('the runner\'s folders are private, and runner.json gets its fixed id and name once', () => {
  const { paths } = setup();
  prepareRunnerHome(paths, 'This Mac');
  for (const d of [paths.runnerHome, paths.runnerConfigDir, paths.runnerDataDir, paths.runnerTmuxDir, paths.runnerLogsDir]) assert.equal(statSync(d).mode & 0o777, 0o700, d);
  const cfg = join(paths.runnerConfigDir, 'runner.json');
  assert.deepEqual(JSON.parse(readFileSync(cfg, 'utf8')), { runnerId: 'runner-local', name: 'This Mac' });
  writeFileSync(cfg, JSON.stringify({ runnerId: 'runner-local', name: 'Renamed' }));
  prepareRunnerHome(paths, 'This Mac');
  assert.equal(JSON.parse(readFileSync(cfg, 'utf8')).name, 'Renamed');
});

const runtime = { id: '0.1.0-abc', bun: '/Users/me/Library/Application Support/Tether/runtime/0.1.0-abc/bun/bun', runner: '/Users/me/Library/Application Support/Tether/runtime/0.1.0-abc/runner' };

test('the launchd plist: label, Bun and the runner, PATH, kept alive on failure, logs; XML escaped', () => {
  const p = launchdPlist({ label: DEFAULT_LABEL, runtime, env: { PATH: '/a&b:/usr/bin', TETHER_RUNNER_ID: 'runner-local', X: '<"q">' }, log: '/Users/me/.tether-desktop/logs/runner.log' });
  assert.match(p, /<key>Label<\/key>\n\t<string>dev\.tether\.desktop\.runner<\/string>/);
  assert.match(p, /<string>\/Users\/me\/Library\/Application Support\/Tether\/runtime\/0\.1\.0-abc\/bun\/bun<\/string>\n\t\t<string>\/Users\/me\/Library\/Application Support\/Tether\/runtime\/0\.1\.0-abc\/runner\/src\/index\.ts<\/string>/);
  assert.match(p, /<key>PATH<\/key>\n\t\t<string>\/a&amp;b:\/usr\/bin<\/string>/);
  assert.match(p, /<string>&lt;&quot;q&quot;&gt;<\/string>/);
  assert.match(p, /<key>RunAtLoad<\/key>\n\t<true\/>/);
  assert.match(p, /<key>SuccessfulExit<\/key>\n\t\t<false\/>/);
  assert.match(p, /<key>StandardOutPath<\/key>\n\t<string>\/Users\/me\/\.tether-desktop\/logs\/runner\.log<\/string>/);
  assert.doesNotMatch(p, /TOKEN/);
});

test('the systemd unit: quoted and escaped values, restart on failure', () => {
  assert.equal(sdQuote('a "b" \\ 100% $HOME'), '"a \\"b\\" \\\\ 100%% $$HOME"');
  const u = systemdUnit({ runtime: { bun: '/r/bun/bun', runner: '/r/runner' }, env: { PATH: '/usr/bin', TETHER_RUNNER_ID: 'runner-local' }, log: '/h/.tether-desktop/logs/runner.log' });
  assert.match(u, /^Environment="PATH=\/usr\/bin"$/m);
  assert.match(u, /^ExecStart="\/r\/bun\/bun" "\/r\/runner\/src\/index\.ts"$/m);
  assert.match(u, /^Restart=on-failure$/m);
  assert.match(u, /^WorkingDirectory=\/r\/runner$/m);
  assert.match(systemdUnit({ runtime: { bun: '/b', runner: '/a 100%/runner' }, env: {}, log: '/l' }), /^WorkingDirectory=\/a 100%%\/runner$/m);
});

test('service names: never the cloud runner\'s; the unit is unique per runner folder', () => {
  assert.throws(() => checkName('tether-runner'), /refusing/);
  assert.throws(() => checkName('tether-runner.service'), /refusing/);
  assert.throws(() => checkName('something-else.service'), /refusing/);
  assert.equal(checkName(DEFAULT_LABEL), DEFAULT_LABEL);
  assert.match(unitNameFor('/home/a/.tether-desktop'), /^tether-desktop-runner-[0-9a-f]{10}\.service$/);
  assert.notEqual(unitNameFor('/home/a/.tether-desktop'), unitNameFor('/tmp/test/.tether-desktop'));
  const { paths, home } = setup();
  assert.throws(() => new RunnerService({ paths, home, platform: 'linux', env: { TETHER_DESKTOP_SYSTEMD_UNIT: 'tether-runner.service' } }), /refusing/);
  assert.equal(RunnerService.defaultMode('darwin', {}), 'launchd');
  assert.equal(RunnerService.defaultMode('linux', {}), 'detached');
  assert.equal(RunnerService.defaultMode('linux', { TETHER_DESKTOP_RUNNER_MODE: 'systemd' }), 'systemd');
});

function fakeExec(answers = {}) {
  const calls = [];
  const exec = async (cmd, args) => {
    const key = `${cmd} ${args.join(' ')}`;
    calls.push(key);
    for (const [pattern, out] of Object.entries(answers)) {
      if (key.startsWith(pattern)) {
        const v = typeof out === 'function' ? out() : out;
        if (v instanceof Error) throw v;
        return { stdout: v };
      }
    }
    return { stdout: '' };
  };
  return { calls, exec };
}

test('launchd: bootstrap at start, print for status, bootout and the plist removed at stop', async () => {
  const { paths, home } = setup();
  let loaded = false;
  const { calls, exec } = fakeExec({
    'launchctl print': () => (loaded ? '\tstate = running\n\tpid = 4242\n' : new Error('Could not find service')),
    'launchctl bootstrap': () => ((loaded = true), ''),
    'launchctl bootout': () => ((loaded = false), ''),
  });
  const svc = new RunnerService({ paths, home, uid: 501, platform: 'darwin', env: {}, exec });
  assert.equal(svc.mode, 'launchd');
  assert.deepEqual(await svc.status(), { running: false });
  assert.equal(await svc.ensure(runtime, { PATH: '/usr/bin' }), 'started');
  const plist = join(home, 'Library', 'LaunchAgents', 'dev.tether.desktop.runner.plist');
  assert.ok(existsSync(plist));
  assert.ok(calls.includes(`launchctl bootstrap gui/501 ${plist}`));
  assert.deepEqual(await svc.status(), { running: true, pid: 4242, runtimeId: '0.1.0-abc', loaded: true });
  calls.length = 0;
  assert.equal(await svc.ensure(runtime, { PATH: '/usr/bin' }), 'running');
  assert.deepEqual(calls, ['launchctl print gui/501/dev.tether.desktop.runner']);
  // An update: restarted onto the new runtime.
  assert.equal(await svc.ensure({ ...runtime, id: '0.2.0-def' }, { PATH: '/usr/bin' }), 'restarted');
  assert.equal(svc.saved().runtimeId, '0.2.0-def');
  await svc.stop();
  assert.ok(calls.includes('launchctl bootout gui/501/dev.tether.desktop.runner'));
  assert.ok(!existsSync(plist), 'the plist is removed: it doesn\'t start again at login');
  assert.ok(!existsSync(paths.serviceFile));
});

test('systemd: a unique unit, restart at start, show for status, stop and remove', async () => {
  const { paths, home } = setup();
  let active = false;
  const { calls, exec } = fakeExec({
    'systemctl --user show': () => (active ? 'ActiveState=active\nMainPID=99\n' : 'ActiveState=inactive\nMainPID=0\n'),
    'systemctl --user restart': () => ((active = true), ''),
    'systemctl --user stop': () => ((active = false), ''),
  });
  const svc = new RunnerService({ paths, home, platform: 'linux', env: { TETHER_DESKTOP_RUNNER_MODE: 'systemd' }, exec });
  const unit = unitNameFor(paths.runnerHome);
  assert.equal(await svc.ensure({ id: 'r1', bun: '/r/bun/bun', runner: '/r/runner' }, { PATH: '/usr/bin' }), 'started');
  const file = join(home, '.config', 'systemd', 'user', unit);
  assert.ok(existsSync(file));
  assert.deepEqual(calls.slice(-2), ['systemctl --user daemon-reload', `systemctl --user restart ${unit}`]);
  assert.deepEqual(await svc.status(), { running: true, pid: 99, runtimeId: 'r1' });
  await svc.stop();
  assert.ok(calls.includes(`systemctl --user stop ${unit}`));
  assert.ok(!existsSync(file));
  assert.ok(!calls.some((c) => / tether-runner(\.service)?$/.test(c)), 'never the cloud runner\'s unit');
});

test('detached: a process of its own that outlives its starter; restarted on a new runtime; stopped', async () => {
  const { dir, paths, home } = setup();
  // A stand-in for Bun: a shell script that runs until stopped, its command line naming the entry.
  const mk = (id) => {
    const root = join(dir, id);
    mkdirSync(join(root, 'bun'), { recursive: true });
    mkdirSync(join(root, 'runner', 'src'), { recursive: true });
    const bun = join(root, 'bun', 'bun');
    writeFileSync(bun, '#!/bin/sh\necho "started with $TETHER_RUNNER_ID"\ntrap "exit 0" TERM\nwhile true; do sleep 0.2; done\n');
    chmodSync(bun, 0o755);
    return { id, bun, runner: join(root, 'runner') };
  };
  const svc = new RunnerService({ paths, home, platform: 'linux', env: {} });
  assert.equal(svc.mode, 'detached');
  const a = mk('rt-a');
  try {
    assert.equal(await svc.ensure(a, { PATH: '/usr/bin:/bin', TETHER_RUNNER_ID: 'runner-local' }), 'started');
    const st = await svc.status();
    assert.equal(st.running, true);
    assert.equal(st.runtimeId, 'rt-a');
    const pid1 = st.pid;
    assert.equal(await svc.ensure(a, { PATH: '/usr/bin:/bin' }), 'running');
    assert.equal((await svc.status()).pid, pid1);
    const b = mk('rt-b');
    assert.equal(await svc.ensure(b, { PATH: '/usr/bin:/bin' }), 'restarted');
    const pid2 = (await svc.status()).pid;
    assert.notEqual(pid2, pid1);
    assert.throws(() => process.kill(pid1, 0));
    await new Promise((r) => setTimeout(r, 200));
    assert.match(readFileSync(paths.runnerLog, 'utf8'), /started with runner-local/);
    await svc.stop();
    assert.throws(() => process.kill(pid2, 0));
    assert.deepEqual(await svc.status(), { running: false });
  } finally {
    const pid = svc.saved().pid;
    if (pid) try { process.kill(pid, 'SIGKILL'); } catch {}
  }
});

test('detached: a recorded pid that is now some other process is neither counted nor killed', async () => {
  const { paths, home } = setup();
  const svc = new RunnerService({ paths, home, platform: 'linux', env: {} });
  mkdirSync(paths.runnerHome, { recursive: true });
  // Our own pid: alive, but not running the runner's entry.
  writeFileSync(paths.serviceFile, JSON.stringify({ mode: 'detached', runtimeId: 'x', pid: process.pid, entry: '/nowhere/runner/src/index.ts' }));
  assert.deepEqual(await svc.status(), { running: false });
  await svc.stopProcess();
  assert.ok(process.kill(process.pid, 0));
});
