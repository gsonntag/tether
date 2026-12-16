// The main process's parts together, without Electron: the local server (real Bun, server/ in local
// mode), This computer's runner (the real runner, detached, with the fake harness, everything in a
// temporary home), and the app client. What the quit dialog relies on: the session list, stopAll,
// resumeAll, renewing its sign-in, and the server ending when the app's end of its stdin closes.

const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
// macOS's $TMPDIR (/var/folders/…) is too long for the Unix sockets the tests make (104 bytes).
const shortTmp = () => (process.platform === 'darwin' ? '/tmp' : tmpdir());
const { join } = require('node:path');
const { desktopPaths, RUNNER_ID } = require('../electron/paths.cjs');
const { prepareTokens, randomSecret, writeUrlFile } = require('../electron/secrets.cjs');
const { LocalServer, endStaleServer, alive } = require('../electron/local-server.cjs');
const { RunnerService, prepareRunnerHome, runnerEnv } = require('../electron/runner-service.cjs');
const { AppClient } = require('../electron/app-client.cjs');
const { busySessions } = require('../electron/quit.cjs');
const { contentPolicy } = require('../electron/security.cjs');
const { which } = require('../electron/runtime.cjs');

const bun = which('bun', process.env.PATH);
const repo = join(__dirname, '..', '..');
const ready = bun && existsSync(join(repo, 'server', 'node_modules')) && existsSync(join(repo, 'runner', 'node_modules'));
const PORT = Number(process.env.TEST_PORT || 18921);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if (await fn()) return;
    } catch {}
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

test('server, runner and app client: sessions, stopAll, resumeAll, renew', { skip: !ready && 'needs bun and installed server/runner deps', timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(process.env.TEST_TMP || shortTmp(), 'tether-desktop-int-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  mkdirSync(home);
  mkdirSync(project);
  const paths = desktopPaths({ userData: join(home, 'userData'), home, env: {} });
  const runtime = { id: 'dev', dev: true, root: repo, bun, server: join(repo, 'server'), runner: join(repo, 'runner'), web: join(root, 'no-web'), serverHost: join(__dirname, '..', 'runtime', 'server-host.ts') };
  const tokens = prepareTokens(paths.tokensFile);
  const key = randomSecret();
  writeUrlFile(paths.urlFile, PORT, tokens.runner);
  const server = new LocalServer({ runtime, port: PORT, key, tokensFile: paths.tokensFile, logFile: paths.serverLog, pidFile: paths.serverPidFile, env: { PATH: process.env.PATH, HOME: home, FOLIATION_ISSUER: 'https://never.example' } });
  const svc = new RunnerService({ paths, home, platform: 'linux', env: {} });
  let client;
  try {
    await server.start();
    const origin = `http://127.0.0.1:${PORT}`;
    // Local mode even with FOLIATION_ISSUER in the app's environment (it isn't passed on), with the CSP.
    const me = await fetch(`${origin}/api/me`, { headers: { Cookie: `tether_local_key=${key}` } });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).local, true);
    assert.equal((await fetch(`${origin}/api/me`)).status, 401);
    assert.equal(me.headers.get('content-security-policy'), contentPolicy(PORT));
    assert.ok(existsSync(paths.serverPidFile));

    prepareRunnerHome(paths, 'This computer');
    const env = runnerEnv({ paths, home, user: 'test', path: process.env.PATH, env: { TETHER_FAKE_HARNESS: '1', TETHER_FAKE_SLOW_MS: '20000', TETHER_FAKE_DELAY_MS: '50' } });
    assert.equal(await svc.ensure(runtime, env), 'started');

    let appToken = tokens.app;
    client = new AppClient({ url: origin, token: () => appToken, runnerId: RUNNER_ID, renewMs: 300 });
    client.start();
    const info = await client.waitForRunner(30_000);
    assert.equal(info.id, RUNNER_ID);
    assert.equal(info.name, 'This computer');
    assert.equal(info.stopAll, true);
    assert.deepEqual(await client.rpc(RUNNER_ID, 'resumeAll'), { paused: false });

    const { sessionId } = await client.rpc(RUNNER_ID, 'newSession', { harness: 'claude', projectPath: project });
    await client.rpc(RUNNER_ID, 'send', { sessionId, text: 'hi' });
    assert.deepEqual(busySessions(await client.refreshSessions()), []);
    client.rpc(RUNNER_ID, 'send', { sessionId, text: 'be slow' }, 60_000).catch(() => {});
    await until('the slow turn in the summary stream', () => busySessions([...client.sessions.values()]).some((s) => s.id === sessionId));
    await client.rpc(RUNNER_ID, 'queue', { sessionId, text: 'after' });
    // Renewing: a ticket from /api/ws-ticket with the app token, sent as `renew`; the socket stays.
    await client.renew();
    await sleep(1000);
    const res = await client.rpc(RUNNER_ID, 'stopAll', {}, 40_000);
    assert.deepEqual(res.notStopped, []);
    assert.deepEqual(res.stopped.map((s) => s.id), [sessionId]);
    await until('the pause in the runner list', () => client.runner()?.paused === 'stopped');
    const after = (await client.refreshSessions()).find((s) => s.id === sessionId);
    assert.equal(after.status, 'idle');
    assert.equal(after.queuePaused, true, 'the queued message is held');
    assert.deepEqual(busySessions([after]), []);
    await client.rpc(RUNNER_ID, 'resumeAll');
    await until('the pause cleared', () => !client.runner()?.paused);
    await sleep(500);
    const snap = await client.rpc(RUNNER_ID, 'subscribe', { sessionId });
    assert.ok(!JSON.stringify(snap.messages).includes('Fake reply to: after'), 'the held message stays held after resumeAll');

    // The token file gets a new app token: the server closes the old token's socket (4005, revoked)
    // and the client comes back with the new one. The runner's token is unchanged: it stays.
    appToken = prepareTokens(paths.tokensFile).app;
    await until('the revoked socket to close', () => !client.open, 10_000);
    await until('the client back with the new token', () => client.open && client.runner(), 20_000);
    assert.equal((await client.rpc(RUNNER_ID, 'ping')).runnerId, RUNNER_ID);

    // The server ends when the app's end of its stdin closes (the app crashed).
    const pid = server.child.pid;
    server.child.stdin.end();
    await until('the server to exit', () => !alive(pid), 5000);
    server.child = undefined;
    // A pid file left by a crash names a process that isn't a server: nothing is killed.
    assert.equal(await endStaleServer(paths.serverPidFile), false);
  } finally {
    client?.close();
    await server.stop().catch(() => {});
    await svc.stop().catch(() => {});
    const pid = svc.saved().pid;
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    if (!process.env.TEST_KEEP) rmSync(root, { recursive: true, force: true });
  }
});

test('a stale server from an earlier run is ended; another program\'s pid is left alone', { skip: !ready && 'needs bun' }, async () => {
  const root = mkdtempSync(join(process.env.TEST_TMP || shortTmp(), 'tether-desktop-stale-'));
  const { spawn } = require('node:child_process');
  const pidFile = join(root, 'server.pid');
  // A process whose command line runs server-host.ts (a sleeping Bun), as a crashed app would leave.
  const host = join(root, 'server-host.ts');
  require('node:fs').writeFileSync(host, 'await Bun.sleep(60_000);\n');
  const child = spawn(bun, [host], { stdio: 'ignore', detached: true });
  try {
    await sleep(300);
    require('node:fs').writeFileSync(pidFile, JSON.stringify({ pid: child.pid }));
    assert.equal(await endStaleServer(pidFile), true);
    await until('it to end', () => !alive(child.pid), 5000);
    assert.ok(!existsSync(pidFile));
    require('node:fs').writeFileSync(pidFile, JSON.stringify({ pid: process.pid }));
    assert.equal(await endStaleServer(pidFile), false);
    assert.ok(alive(process.pid));
  } finally {
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});
