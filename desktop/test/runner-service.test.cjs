// This Mac's runner service (electron/runner-service.cjs): its environment (the separation rule),
// the launchd plist and systemd unit it writes, and each mode's start/status/stop. launchd and
// systemd are driven through a fake `exec` (nothing is installed on this machine); the detached
// mode runs a real (stand-in) process.

const test = require('node:test');
const assert = require('node:assert/strict');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
// macOS's $TMPDIR (/var/folders/…) is too long for the Unix sockets the tests make (104 bytes).
const shortTmp = () => (process.platform === 'darwin' ? '/tmp' : tmpdir());
const { join } = require('node:path');
const { desktopPaths } = require('../electron/paths.cjs');
const { RunnerService, ensureRunner, runnerEnv, prepareRunnerHome, launchdPlist, systemdUnit, unitNameFor, checkName, sdQuote, sdExecQuote, desktopTmuxSocket, DEFAULT_LABEL } = require('../electron/runner-service.cjs');

const tmp = () => mkdtempSync(join(process.env.TEST_TMP || shortTmp(), 'tether-desktop-svc-'));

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
    // Its own upstreams.d (This Mac on the web app, mac-web.cjs), empty unless that is on.
    TETHER_UPSTREAMS_DIR: '1',
    TETHER_DEFAULT_NAME: 'Local',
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
  // macOS's Login Items list it under Tether, not under Bun's signer.
  assert.match(p, /<key>AssociatedBundleIdentifiers<\/key>\n\t<array>\n\t\t<string>dev\.tether\.desktop<\/string>/);
  assert.match(p, /<string>\/Users\/me\/Library\/Application Support\/Tether\/runtime\/0\.1\.0-abc\/bun\/bun<\/string>\n\t\t<string>\/Users\/me\/Library\/Application Support\/Tether\/runtime\/0\.1\.0-abc\/runner\/src\/index\.ts<\/string>/);
  assert.match(p, /<key>PATH<\/key>\n\t\t<string>\/a&amp;b:\/usr\/bin<\/string>/);
  assert.match(p, /<string>&lt;&quot;q&quot;&gt;<\/string>/);
  assert.match(p, /<key>RunAtLoad<\/key>\n\t<true\/>/);
  assert.match(p, /<key>SuccessfulExit<\/key>\n\t\t<false\/>/);
  assert.match(p, /<key>StandardOutPath<\/key>\n\t<string>\/Users\/me\/\.tether-desktop\/logs\/runner\.log<\/string>/);
  assert.doesNotMatch(p, /TOKEN/);
});

test('the systemd unit: quoted and escaped values, restart on failure', () => {
  // Environment=: no variable expansion there, so `$` stays; ExecStart=: `$` doubled.
  assert.equal(sdQuote('a "b" \\ 100% $HOME'), '"a \\"b\\" \\\\ 100%% $HOME"');
  assert.equal(sdExecQuote('/x/$HOME/bun'), '"/x/$$HOME/bun"');
  const withDollar = systemdUnit({ runtime: { bun: '/r$/bun', runner: '/r/runner' }, env: { PS: 'a$b' }, log: '/l' });
  assert.match(withDollar, /^Environment="PS=a\$b"$/m);
  assert.match(withDollar, /^ExecStart="\/r\$\$\/bun" /m);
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
    'launchctl print': () => (loaded ? '\tstate = running\n\tpid = 4194002\n' : new Error('Could not find service')),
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
  assert.deepEqual(await svc.status(), { running: true, pid: 4194002, runtimeId: '0.1.0-abc', loaded: true });
  calls.length = 0;
  assert.equal(await svc.ensure(runtime, { PATH: '/usr/bin' }), 'running');
  assert.deepEqual(calls, ['launchctl print gui/501/dev.tether.desktop.runner']);
  assert.equal(svc.servesUpstreams(), false, 'started without TETHER_UPSTREAMS_DIR');
  // A new environment alone (TETHER_UPSTREAMS_DIR) doesn't restart it: that waits for its next restart.
  calls.length = 0;
  assert.equal(await svc.ensure(runtime, { PATH: '/usr/bin', TETHER_UPSTREAMS_DIR: '1' }), 'running');
  assert.equal(svc.servesUpstreams(), false);
  // An update: restarted onto the new runtime, with the new environment.
  assert.equal(await svc.ensure({ ...runtime, id: '0.2.0-def' }, { PATH: '/usr/bin', TETHER_UPSTREAMS_DIR: '1' }), 'restarted');
  assert.equal(svc.saved().runtimeId, '0.2.0-def');
  assert.equal(svc.servesUpstreams(), true, 'service.json says it serves upstreams now');
  assert.match(readFileSync(plist, 'utf8'), /<key>TETHER_UPSTREAMS_DIR<\/key>\n\t\t<string>1<\/string>/);
  await svc.stop();
  assert.ok(calls.includes('launchctl bootout gui/501/dev.tether.desktop.runner'));
  assert.ok(!existsSync(plist), 'the plist is removed: it doesn\'t start again at login');
  assert.ok(!existsSync(paths.serviceFile));
});

test('systemd: a unique unit, restart at start, show for status, stop and remove', async () => {
  const { paths, home } = setup();
  let active = false;
  const { calls, exec } = fakeExec({
    'systemctl --user show': () => (active ? 'ActiveState=active\nMainPID=4194001\n' : 'ActiveState=inactive\nMainPID=0\n'),
    'systemctl --user restart': () => ((active = true), ''),
    'systemctl --user stop': () => ((active = false), ''),
  });
  const svc = new RunnerService({ paths, home, platform: 'linux', env: { TETHER_DESKTOP_RUNNER_MODE: 'systemd' }, exec });
  const unit = unitNameFor(paths.runnerHome);
  assert.equal(await svc.ensure({ id: 'r1', bun: '/r/bun/bun', runner: '/r/runner' }, { PATH: '/usr/bin' }), 'started');
  const file = join(home, '.config', 'systemd', 'user', unit);
  assert.ok(existsSync(file));
  assert.deepEqual(calls.slice(-2), ['systemctl --user daemon-reload', `systemctl --user restart ${unit}`]);
  assert.deepEqual(await svc.status(), { running: true, pid: 4194001, runtimeId: 'r1', state: 'active' });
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
    // The first one has written its line before it is replaced (a new script's first run takes a moment on macOS).
    for (let i = 0; i < 50 && !(existsSync(paths.runnerLog) && /started with runner-local/.test(readFileSync(paths.runnerLog, 'utf8'))); i++) await new Promise((r) => setTimeout(r, 100));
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

const notFound = () => Object.assign(new Error('Could not find service "dev.tether.desktop.runner" in domain for user gui: 501'), { code: 113 });

test('launchd: a bootout that leaves the agent loaded is a failure; the plist and record stay', async () => {
  const { paths, home } = setup();
  const { calls, exec } = fakeExec({
    'launchctl print': '\tstate = running\n\tpid = 4194003\n',
    'launchctl bootout': () => Object.assign(new Error('Boot-out failed: 5: Input/output error'), { code: 5 }),
  });
  const svc = new RunnerService({ paths, home, uid: 501, platform: 'darwin', env: {}, exec });
  await svc.startProcess(runtime, { PATH: '/usr/bin' });
  await assert.rejects(svc.stop({ timeoutMs: 300 }), /dev\.tether\.desktop\.runner is still loaded/);
  assert.ok(existsSync(svc.plistPath), 'the plist stays');
  assert.equal(svc.saved().mode, 'launchd', 'the record stays');
  assert.ok(calls.includes('launchctl bootout gui/501/dev.tether.desktop.runner'));
});

test('launchd: unloaded but its process still alive is a failure', async () => {
  const { paths, home } = setup();
  let loaded = true;
  const { exec } = fakeExec({
    // The "runner" is this test's own process: alive whatever launchd says.
    'launchctl print': () => (loaded ? `\tstate = running\n\tpid = ${process.pid}\n` : notFound()),
    'launchctl bootout': () => ((loaded = false), ''),
    'launchctl bootstrap': () => ((loaded = true), ''),
  });
  const svc = new RunnerService({ paths, home, uid: 501, platform: 'darwin', env: {}, exec });
  await svc.startProcess(runtime, { PATH: '/usr/bin' });
  await assert.rejects(svc.stop({ timeoutMs: 300 }), new RegExp(`pid ${process.pid}\\) is still running`));
  assert.ok(existsSync(svc.plistPath));
});

test('launchd: when launchd can\'t be asked, the state is unknown and a stop fails', async () => {
  const { paths, home } = setup();
  const { exec } = fakeExec({ 'launchctl print': () => Object.assign(new Error('launchctl: Operation not permitted'), { code: 1 }) });
  const svc = new RunnerService({ paths, home, uid: 501, platform: 'darwin', env: {}, exec });
  const st = await svc.status();
  assert.equal(st.running, false);
  assert.match(st.unknown, /Operation not permitted/);
  await assert.rejects(svc.stop({ timeoutMs: 200 }), /Operation not permitted/);
  // Not loaded at all (exit 113) is known: nothing to stop, and stop succeeds.
  const ok = new RunnerService({ paths, home, uid: 501, platform: 'darwin', env: {}, exec: fakeExec({ 'launchctl print': notFound }).exec });
  assert.deepEqual(await ok.status(), { running: false });
  await ok.stop({ timeoutMs: 200 });
});

test('systemd: a stop that fails, or leaves the unit active, is a failure; the unit file stays', async () => {
  for (const variant of ['refused', 'stuck']) {
    const { paths, home } = setup();
    const { exec } = fakeExec({
      'systemctl --user show': variant === 'stuck' ? 'ActiveState=deactivating\nMainPID=4194004\n' : 'ActiveState=active\nMainPID=4194004\n',
      'systemctl --user stop': () => (variant === 'refused' ? Object.assign(new Error('Failed to stop unit: Access denied'), { code: 1 }) : ''),
    });
    const svc = new RunnerService({ paths, home, platform: 'linux', env: { TETHER_DESKTOP_RUNNER_MODE: 'systemd' }, exec });
    await svc.startProcess({ id: 'r1', bun: '/r/bun/bun', runner: '/r/runner' }, { PATH: '/usr/bin' });
    await assert.rejects(svc.stop({ timeoutMs: 300 }), /is still active/, variant);
    assert.ok(existsSync(svc.unitPath), `${variant}: the unit stays`);
    assert.equal(svc.saved().mode, 'systemd');
  }
  const { paths, home } = setup();
  const svc = new RunnerService({ paths, home, platform: 'linux', env: { TETHER_DESKTOP_RUNNER_MODE: 'systemd' }, exec: fakeExec({ 'systemctl --user show': () => new Error('Failed to connect to bus') }).exec });
  assert.match((await svc.status()).unknown, /Failed to connect to bus/);
  await assert.rejects(svc.stop({ timeoutMs: 200 }), /Failed to connect to bus/);
});

test('detached: a runner that survives SIGTERM and SIGKILL is a failure (here: one that is not ours to kill)', async () => {
  const { paths, home } = setup();
  mkdirSync(paths.runnerHome, { recursive: true });
  // pid 1 is alive and runs our "entry" as far as the record says, but can't be signalled by us.
  const svc = new RunnerService({ paths, home, platform: 'linux', env: {} });
  const cmd = require('../electron/local-server.cjs').commandOf(1) ?? '';
  writeFileSync(paths.serviceFile, JSON.stringify({ mode: 'detached', runtimeId: 'x', pid: 1, entry: cmd.split(' ')[0] || '/sbin/init' }));
  await assert.rejects(svc.stopProcess({ timeoutMs: 200 }), /pid 1\) is still running/);
});

test('a runner that can\'t start never stops the app: launchd refusing bootstrap gives a message to show', async () => {
  const { paths, home } = setup();
  const { exec } = fakeExec({
    'launchctl print': notFound,
    'launchctl bootstrap': () => Object.assign(new Error('Command failed: launchctl bootstrap'), { code: 5, stderr: 'Bootstrap failed: 5: Input/output error' }),
  });
  const svc = new RunnerService({ paths, home, uid: 501, platform: 'darwin', env: {}, exec });
  const logs = [];
  const r = await ensureRunner(svc, runtime, { PATH: '/usr/bin' }, (l) => logs.push(l));
  assert.equal(r.ok, false);
  assert.equal(r.message, "This Mac's runner couldn't start: Bootstrap failed: 5: Input/output error. Check System Settings › General › Login Items: Tether must be allowed in the background.");
  assert.match(logs[0], /didn't start \(launchd\)/);
  const ok = new RunnerService({ paths, home, uid: 501, platform: 'darwin', env: {}, exec: fakeExec({ 'launchctl print': notFound }).exec });
  assert.deepEqual(await ensureRunner(ok, runtime, { PATH: '/usr/bin' }), { ok: true, did: 'started' });
});

test('the runner\'s log is turned over at each start under launchd/systemd', async () => {
  const { paths, home } = setup();
  mkdirSync(paths.runnerLogsDir, { recursive: true });
  writeFileSync(paths.runnerLog, 'x'.repeat(11 * 1024 * 1024));
  const svc = new RunnerService({ paths, home, uid: 501, platform: 'darwin', env: {}, exec: fakeExec({ 'launchctl print': notFound }).exec });
  await svc.startProcess(runtime, { PATH: '/usr/bin' });
  assert.ok(existsSync(`${paths.runnerLog}.1`));
  assert.ok(!existsSync(paths.runnerLog) || statSync(paths.runnerLog).size === 0);
});

test('the runner\'s terminals: only its own tmux socket in its private TMUX_TMPDIR is ended', async () => {
  assert.throws(() => desktopTmuxSocket('tether'), /refusing/);
  assert.throws(() => desktopTmuxSocket('default'), /refusing/);
  assert.equal(desktopTmuxSocket(), 'tether-desktop');
  const { paths, home } = setup();
  const seen = [];
  const exec = async (cmd, args, opts) => (seen.push({ cmd, args, env: opts?.env }), { stdout: '' });
  const svc = new RunnerService({ paths, home, platform: 'linux', env: {}, exec });
  assert.deepEqual(await svc.killTerminals({ path: '/opt/homebrew/bin:/usr/bin' }), { ended: true });
  assert.deepEqual(seen, [{ cmd: 'tmux', args: ['-L', 'tether-desktop', 'kill-server'], env: { HOME: home, PATH: '/opt/homebrew/bin:/usr/bin', TMUX_TMPDIR: paths.runnerTmuxDir } }]);
  const failWith = (err) => new RunnerService({ paths, home, uid: 1001, platform: 'linux', env: {}, exec: async () => { throw err; } });
  const cmdErr = (stderr) => Object.assign(new Error('Command failed'), { code: 1, stderr });
  const enoent = () => Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' });
  const sockDir = join(paths.runnerTmuxDir, 'tmux-1001');
  const sock = join(sockDir, 'tether-desktop');
  // tmux says no server runs on the socket: nothing to end.
  assert.deepEqual(await failWith(cmdErr(`no server running on ${sock}`)).killTerminals(), { ended: false, none: true });
  // No tmux on this PATH and no socket file: none was ever started there.
  assert.deepEqual(await failWith(enoent()).killTerminals(), { ended: false, none: true });
  // Can't connect because the socket file isn't there: nothing to end.
  assert.deepEqual(await failWith(cmdErr(`error connecting to ${sock} (No such file or directory)`)).killTerminals(), { ended: false, none: true });
  // The socket file is there:
  mkdirSync(sockDir, { recursive: true });
  writeFileSync(sock, '');
  // - no tmux on this PATH: a failure (the runner's PATH may have had one)
  await assert.rejects(failWith(enoent()).killTerminals(), /tmux wasn't found on the runner's PATH, and its tmux socket .*tether-desktop is there/);
  // - "No such file" from tmux, yet the file is there: not certain, a failure
  await assert.rejects(failWith(cmdErr(`error connecting to ${sock} (No such file or directory)`)).killTerminals(), /tmux kill-server failed/);
  // - permission and connection errors: failures
  await assert.rejects(failWith(cmdErr(`error connecting to ${sock} (Permission denied)`)).killTerminals(), /Permission denied/);
  await assert.rejects(failWith(cmdErr(`error connecting to ${sock} (Connection refused)`)).killTerminals(), /Connection refused/);
  await assert.rejects(failWith(cmdErr('kill-server: permission denied')).killTerminals(), /tmux kill-server failed: kill-server: permission denied/);
  // - tmux confirming no server is still fine
  assert.deepEqual(await failWith(cmdErr(`no server running on ${sock}`)).killTerminals(), { ended: false, none: true });
  // A TMUX_TMPDIR outside the runner's own folder is refused.
  const odd = new RunnerService({ paths: { ...paths, runnerTmuxDir: '/tmp' }, home, platform: 'linux', env: {}, exec });
  await assert.rejects(odd.killTerminals(), /refusing TMUX_TMPDIR/);
});

test('the runner\'s terminals, for real: a tmux server on the private socket is ended; the default socket is untouched', { skip: !require('../electron/runtime.cjs').which('tmux', process.env.PATH) && 'no tmux' }, async () => {
  const { paths, home } = setup();
  prepareRunnerHome(paths, 'This computer');
  const { execFileSync } = require('node:child_process');
  const env = { HOME: home, PATH: process.env.PATH, TMUX_TMPDIR: paths.runnerTmuxDir };
  execFileSync('tmux', ['-L', 'tether-desktop', 'new-session', '-d', 'sleep 300'], { env });
  execFileSync('tmux', ['-L', 'tether-desktop', 'has-session'], { env });
  const svc = new RunnerService({ paths, home, platform: 'linux', env: {} });
  assert.deepEqual(await svc.killTerminals({ path: process.env.PATH }), { ended: true });
  assert.throws(() => execFileSync('tmux', ['-L', 'tether-desktop', 'has-session'], { env, stdio: 'ignore' }));
  assert.deepEqual(await svc.killTerminals({ path: process.env.PATH }), { ended: false, none: true });
});
