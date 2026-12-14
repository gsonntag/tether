// The app's own files: tokens, the URL file, the port, the runtime copy, the login shell's PATH.

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
// macOS's $TMPDIR (/var/folders/…) is too long for the Unix sockets the tests make (104 bytes).
const shortTmp = () => (process.platform === 'darwin' ? '/tmp' : tmpdir());
const { join } = require('node:path');
const { desktopPaths, RUNNER_ID } = require('../electron/paths.cjs');
const { prepareTokens, randomSecret, writeUrlFile } = require('../electron/secrets.cjs');
const { isPortFree, loadOrChoosePort, pickPort, savedPort } = require('../electron/port.cjs');
const { findRuntime, installRunnerRuntime } = require('../electron/runtime.cjs');
const { parseDump, resolveShellEnv, runnerPath } = require('../electron/shell-env.cjs');

const tmp = () => mkdtempSync(join(process.env.TEST_TMP || shortTmp(), 'tether-desktop-test-'));
const mode = (p) => statSync(p).mode & 0o777;

test('paths: the runner\'s folder is short and its own', () => {
  const p = desktopPaths({ userData: '/Users/me/Library/Application Support/Tether', home: '/Users/me', env: {} });
  assert.equal(p.runnerHome, '/Users/me/.tether-desktop');
  assert.equal(p.runnerDataDir, '/Users/me/.tether-desktop/data');
  assert.equal(p.runnerTmuxDir, '/Users/me/.tether-desktop/tmux');
  assert.equal(p.tokensFile, '/Users/me/Library/Application Support/Tether/runner-tokens.json');
  assert.notEqual(p.runnerConfigDir, '/Users/me/.config/tether');
  // A private Codex host's socket under the data folder must fit macOS's 104-byte sun_path.
  assert.ok(`${p.runnerDataDir}/codex-hosts/0123456789abcdef/app-server.sock`.length < 100);
  assert.equal(desktopPaths({ userData: '/u', home: '/h', env: { TETHER_DESKTOP_HOME: '/t/r' } }).runnerHome, '/t/r');
});

test('tokens: mode 600, a new app token each launch, the runner\'s kept', () => {
  const dir = tmp();
  const f = join(dir, 'sub', 'runner-tokens.json');
  const a = prepareTokens(f);
  assert.equal(mode(f), 0o600);
  assert.equal(mode(join(dir, 'sub')), 0o700);
  const saved = JSON.parse(readFileSync(f, 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['app', RUNNER_ID].sort());
  assert.ok(a.app.length >= 40 && a.runner.length >= 40 && a.app !== a.runner);
  const b = prepareTokens(f);
  assert.notEqual(b.app, a.app);
  assert.equal(b.runner, a.runner);
  // A broken or short runner token is replaced; other names are dropped.
  writeFileSync(f, JSON.stringify({ [RUNNER_ID]: 'short', 'runner-other': randomSecret() }));
  const c = prepareTokens(f);
  assert.notEqual(c.runner, 'short');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(f, 'utf8'))).sort(), ['app', RUNNER_ID].sort());
  assert.equal(mode(f), 0o600);
});

test('the URL file: the server\'s base URL and the runner token, mode 600', () => {
  const f = join(tmp(), 'config', 'endpoint.json');
  writeUrlFile(f, 18999, 't'.repeat(40));
  assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')), { url: 'http://127.0.0.1:18999', token: 't'.repeat(40) });
  assert.equal(mode(f), 0o600);
});

test('the port: chosen once, then kept; a busy one is skipped when choosing', async () => {
  const dir = tmp();
  const f = join(dir, 'port.json');
  const busy = net.createServer();
  await new Promise((r) => busy.listen(18931, '127.0.0.1', r));
  try {
    assert.equal(await isPortFree(18931), false);
    assert.equal(await isPortFree(18932), true);
    // TETHER_DESKTOP_PORT is busy: another is chosen.
    const first = await loadOrChoosePort(f, { env: { TETHER_DESKTOP_PORT: '18931' } });
    assert.equal(first.fresh, true);
    assert.notEqual(first.port, 18931);
    assert.ok(first.port >= 20000 && first.port <= 29999);
    assert.equal(savedPort(f), first.port);
    assert.equal(mode(f), 0o600);
    const again = await loadOrChoosePort(f, { env: { TETHER_DESKTOP_PORT: '18932' } });
    assert.deepEqual(again, { port: first.port, fresh: false });
    const f2 = join(dir, 'port2.json');
    assert.deepEqual(await loadOrChoosePort(f2, { env: { TETHER_DESKTOP_PORT: '18932' } }), { port: 18932, fresh: true });
    let tries = 0;
    await assert.rejects(pickPort({ isFree: async () => (tries++, false), tries: 5 }), /free port/);
    assert.equal(tries, 5);
  } finally {
    busy.close();
  }
});

function fakeRuntime(dir, id) {
  const root = join(dir, `rt-${id}`);
  for (const d of ['bun', 'runner/src', 'shared', 'server/src', 'web/dist']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'runtime.json'), JSON.stringify({ id, runnerId: `runner-${id}`, version: '0.1.0' }));
  writeFileSync(join(root, 'bun', 'bun'), '#!/bin/sh\n');
  chmodSync(join(root, 'bun', 'bun'), 0o755);
  writeFileSync(join(root, 'runner', 'src', 'index.ts'), '');
  writeFileSync(join(root, 'shared', 'protocol.ts'), '');
  writeFileSync(join(root, 'server', 'src', 'index.ts'), '');
  return root;
}

test('the runtime: found by env, packaged, built or dev; copied out for the runner, older copies pruned', () => {
  const dir = tmp();
  const r1 = fakeRuntime(dir, '0.1.0-aaa');
  const rt = findRuntime({ isPackaged: false, desktopDir: dir, env: { TETHER_DESKTOP_RUNTIME: r1 } });
  assert.equal(rt.id, '0.1.0-aaa');
  assert.equal(rt.bun, join(r1, 'bun', 'bun'));
  const dev = findRuntime({ isPackaged: false, desktopDir: join(dir, 'nowhere'), env: { PATH: '' , TETHER_DESKTOP_BUN: '/opt/bun' } });
  assert.equal(dev.id, 'dev');
  assert.equal(dev.dev, true);
  assert.throws(() => findRuntime({ isPackaged: true, resourcesPath: join(dir, 'none'), desktopDir: dir, env: {} }));
  const runtimes = join(dir, 'runtimes');
  const copy = installRunnerRuntime(rt, runtimes, { platform: 'linux' });
  // The copy is named and identified by the runner's own id: a server- or web-only update keeps it.
  assert.equal(rt.runnerId, 'runner-0.1.0-aaa');
  assert.equal(copy.root, join(runtimes, 'runner-0.1.0-aaa'));
  assert.equal(copy.id, 'runner-0.1.0-aaa');
  assert.equal(JSON.parse(readFileSync(join(copy.root, 'runtime.json'), 'utf8')).app, '0.1.0-aaa');
  const webOnly = fakeRuntime(dir, '0.1.1-bbb');
  writeFileSync(join(webOnly, 'runtime.json'), JSON.stringify({ id: '0.1.1-bbb', runnerId: 'runner-0.1.0-aaa', version: '0.1.1' }));
  assert.equal(installRunnerRuntime(findRuntime({ desktopDir: dir, env: { TETHER_DESKTOP_RUNTIME: webOnly } }), runtimes, { platform: 'linux' }).id, copy.id);
  assert.ok(existsSync(join(copy.root, '.complete')));
  assert.ok(existsSync(join(copy.root, 'runner', 'src', 'index.ts')));
  assert.ok(existsSync(join(copy.root, 'shared', 'protocol.ts')));
  assert.ok(!existsSync(join(copy.root, 'server')), 'the server stays in the app');
  assert.equal(mode(join(copy.root, 'bun', 'bun')) & 0o100, 0o100);
  assert.equal(mode(runtimes), 0o700);
  // Older copies: the newest two and the one in use stay.
  // Older copies (made by earlier versions).
  for (const id of ['0.0.0-old', '0.0.1-old', '0.0.2-old', '0.0.3-old']) mkdirSync(join(runtimes, id, 'runner'), { recursive: true });
  const t = Date.now() / 1000;
  utimesSync(join(runtimes, '0.0.0-old'), t - 500, t - 500);
  utimesSync(join(runtimes, 'runner-0.1.0-aaa'), t - 400, t - 400);
  utimesSync(join(runtimes, '0.0.1-old'), t - 300, t - 300);
  utimesSync(join(runtimes, '0.0.2-old'), t - 200, t - 200);
  utimesSync(join(runtimes, '0.0.3-old'), t - 100, t - 100);
  mkdirSync(join(runtimes, '0.0.9-x.tmp-123'));
  installRunnerRuntime(rt, runtimes, { platform: 'linux', keep: ['0.0.1-old'] });
  // Kept: this one, the one in use (0.0.1), the newest two (0.0.3, 0.0.2). Gone: 0.0.0 and a half copy.
  assert.deepEqual(require('node:fs').readdirSync(runtimes).sort(), ['0.0.1-old', '0.0.2-old', '0.0.3-old', 'runner-0.1.0-aaa']);
  // A dev runtime isn't copied.
  assert.equal(installRunnerRuntime(dev, runtimes), dev);
});

test('the login shell\'s environment: between the markers only, whatever the startup files print', async () => {
  assert.equal(parseDump(Buffer.from('noise'), 'M'), null);
  assert.deepEqual(parseDump(Buffer.from('junk M{PATH=/a:/b\0FOO=x=y\0bad name=1\0}M tail'), 'M'), { PATH: '/a:/b', FOO: 'x=y' });
  const dir = tmp();
  const shell = join(dir, 'fakesh');
  // Prints noise (even a fake marker-like line) then runs the real script with sh.
  writeFileSync(shell, `#!/bin/sh\necho "welcome $TETHER_ENV_MARKER"\nexport PATH=/from/shell:/usr/bin:/bin\nshift\nexec /bin/sh -c "$1"\n`);
  chmodSync(shell, 0o755);
  const ok = await resolveShellEnv({ shell, env: { PATH: '/usr/bin:/bin', HOME: dir }, home: dir, timeoutMs: 5000 });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.env.PATH, '/from/shell:/usr/bin:/bin');
  assert.equal(ok.env.TETHER_ENV_MARKER, undefined);
  const slow = join(dir, 'slowsh');
  writeFileSync(slow, '#!/bin/sh\nsleep 10\n');
  chmodSync(slow, 0o755);
  const t0 = Date.now();
  assert.deepEqual(await resolveShellEnv({ shell: slow, env: {}, home: dir, timeoutMs: 300 }), { status: 'fallback', reason: 'timeout' });
  assert.ok(Date.now() - t0 < 3000);
  assert.deepEqual(await resolveShellEnv({ shell: null, env: {} }), { status: 'fallback', reason: 'no_shell' });
});

test('the runner\'s PATH: the shell\'s, absolute and once each, the bundled Bun last; else the usual places', () => {
  assert.equal(runnerPath({ shellEnv: { status: 'ok', env: { PATH: '/opt/homebrew/bin::relative:/usr/bin:/opt/homebrew/bin' } }, home: '/Users/me', bunDir: '/rt/bun' }), '/opt/homebrew/bin:/usr/bin:/rt/bun');
  const fb = runnerPath({ shellEnv: { status: 'fallback', reason: 'timeout' }, home: '/Users/me', bunDir: '/rt/bun', platform: 'darwin' }).split(':');
  assert.deepEqual(fb.slice(0, 3), ['/Users/me/.bun/bin', '/Users/me/.local/bin', '/Users/me/.npm-global/bin']);
  assert.ok(fb.includes('/opt/homebrew/bin') && fb.includes('/usr/bin'));
  assert.equal(fb.at(-1), '/rt/bun');
  assert.ok(!runnerPath({ home: '/h', platform: 'linux' }).includes('homebrew'));
});
