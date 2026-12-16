// The SSH hosts end-to-end test (docs/notes/desktop-plan.md, PR 4), headless on Linux:
//   xvfb-run -a node test/ssh-e2e.mjs [--packaged] [--guest]
// against a throwaway Docker host (test/ssh-host/Dockerfile: systemd, logind, sshd with key sign-in
// only, git, sudo). Docker must be able to run it (--privileged, for systemd as PID 1). Build it
// first: docker build --network host -t tether-desktop-test-host:24.04 test/ssh-host
//
// Everything is apart from anything real: a temporary HOME, a throwaway SSH key, known_hosts and
// ssh config under the temporary folder (passed to the app as TETHER_DESKTOP_SSH_CONFIG; ~/.ssh is
// never read or written), the container's sshd on 127.0.0.1 only, test ports from 18950 (18955 with
// --guest; E2E_SSH_PORT, E2E_APP_PORT, E2E_REGISTRY_PORT move them; the stand-in cloud server's is
// a free one, or E2E_CLOUD_PORT checked free, and only the server this run started may answer it), the fake
// harness on every runner. The container has no internet: its `bun install` reaches the npm
// registry through a read-only pass-through (helpers/registry-proxy.mjs) over an `ssh -R` of the
// test's own.
//
// Without --guest, a host Tether sets up itself (its own runner):
//   1. Add host (the sidebar's dialog) → the checklist: trust the host key after comparing its
//      fingerprint; Bun is copied, the runner uploaded and installed; linger is refused without sudo,
//      so the assisted fix's terminal runs `sudo loginctl enable-linger` and the test types the
//      password there; the runner's systemd user service starts; the tunnel connects; harnesses.
//   2. A fake session on the host runs a slow turn; quit the app (nothing runs on This computer, so
//      no dialog): the tunnel ends, the host's runner keeps working, and the turn finishes.
//   3. Relaunch: the host (Always connect turned on) reconnects by itself and the result is there
//      (and in the window).
//   4. A link in place of ~/.tether/run is refused; a swapped host key is refused (CHANGED).
//   5. Remove host: the runner stops there and ~/.tether is gone.
//
// With --guest, a host that already runs the web app's runner (guest mode, docs/notes/desktop-plan.md
// "Guest mode"; one-runner §3.8): a stand-in cloud runner, this branch's runner/ and shared/ in
// ~/tether-prod with the repo's deploy/tether-runner.service as a systemd user unit (linger on, as
// such a host has), dialing a stand-in "cloud" server: server/ in dev mode on this machine, reached
// over the test's own `ssh -R`, with a web-app client of its own.
//   1. Legacy: the cloud runner without TETHER_UPSTREAMS_DIR (no discovery file). Add host → the
//      "Tether runner already there" step explains the person's steps there (TETHER_UPSTREAMS_DIR=1
//      in runner.env, restart) and offers only a separate runner; nothing is installed or changed.
//   2. The person's steps (done by the test, as the person): TETHER_UPSTREAMS_DIR=1, restart. Check
//      again → the consent (full owner rights) → "Use the runner already on devbox": the app writes
//      only its file in upstreams.d (600) and its socket; no second runner, no ~/.tether/runtime, no
//      tether-desktop-runner unit; the cloud runner is never restarted.
//   3. Both servers see the runner under one id, each listing the other in hello's upstreams. A
//      session started from the app shows on the cloud server and the other way round; a message sent
//      from the cloud side into the app's session shows its reply in the app's window.
//   4. Quit with a slow turn running: the cloud server keeps the runner, the turn finishes.
//      Relaunch: the guest (Always connect turned on) reconnects by itself and the result shows.
//   5. Remove host: only the app's file and socket (and the then empty ~/.tether) go; another
//      computer's file stays; the cloud runner runs on (same pid) and its files are byte-identical.
// Screenshots (desktop/test/output): the Add host dialog, the add-host checklist, the host key, the
// host page, the sidebar with two runners, the host's session after relaunch; with --guest, the
// legacy step, the consent, the guest host page, the guest session.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';
import { startRegistryProxy } from './helpers/registry-proxy.mjs';

const require = createRequire(import.meta.url);
const { AppClient } = require('../electron/app-client.cjs');

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
const PACKAGED = process.argv.includes('--packaged');
const GUEST = process.argv.includes('--guest');
const IMAGE = process.env.E2E_IMAGE || 'tether-desktop-test-host:24.04';
const PORT_BASE = GUEST ? 18955 : 18950;
const SSH_PORT = Number(process.env.E2E_SSH_PORT || PORT_BASE);
const APP_PORT = Number(process.env.E2E_APP_PORT || PORT_BASE + 1);
const REGISTRY_PORT = Number(process.env.E2E_REGISTRY_PORT || PORT_BASE + 2);
/**
 * A port nothing listens on: the one asked for (checked free, the test fails when it's taken) or
 * one the system picks. Free now; whether our server got it is checked by its pid (cloudServerIsOurs).
 */
function freePort(asked) {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', (e) => reject(new Error(`port ${asked} is taken (${e.code}): pick another with E2E_CLOUD_PORT`)));
    probe.listen(asked ? Number(asked) : 0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}
/** --guest: the stand-in cloud server's port, here and (over the test's ssh -R) on the host: free, never a fixed guess */
const CLOUD_PORT = GUEST ? await freePort(process.env.E2E_CLOUD_PORT) : 0;
const ORIGIN = `http://127.0.0.1:${APP_PORT}`;
const SLOW_MS = 15_000;
const tmpBase = process.env.E2E_TMP || '/tmp/claude-1001';
mkdirSync(tmpBase, { recursive: true });
const root = mkdtempSync(join(tmpBase, 'pr4-e2e-'));
const home = join(root, 'home');
const sshDir = join(root, 'ssh');
mkdirSync(home);
mkdirSync(sshDir, { mode: 0o700 });
const output = join(desktop, 'test', 'output');
mkdirSync(output, { recursive: true });
const userData = join(home, '.config', 'Tether');
const container = `tether-desktop-e2e-${process.pid}`;
const HOST_PROJECT = '/home/tester/project';

const results = [];
const step = (name) => {
  results.push(name);
  console.log(`ok - ${name}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 30_000, every = 250) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(every);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}
const dockerExec = (args, opts = {}) => execFileSync('docker', ['exec', ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opts });
const asTester = (script) => dockerExec(['-u', 'tester', '-e', 'XDG_RUNTIME_DIR=/run/user/1001', container, 'sh', '-c', script]);
const texts = (snap) => snap.messages.flatMap((m) => m.parts.filter((p) => p.type === 'text').map((p) => `${m.role}: ${p.text}`));

// ---- the throwaway host ------------------------------------------------------------------------

function startHost() {
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'tether-e2e', '-f', join(sshDir, 'id')]);
  execFileSync('docker', ['run', '-d', '--name', container, '--hostname', 'devbox', '-p', `127.0.0.1:${SSH_PORT}:22`, '--privileged', '--cgroupns=private', '--tmpfs', '/run', '--tmpfs', '/run/lock', IMAGE], { stdio: 'ignore' });
  for (let i = 0; i < 120; i++) {
    try {
      dockerExec([container, 'systemctl', 'is-active', '--quiet', 'ssh']);
      break;
    } catch {
      execFileSync('sleep', ['0.5']);
    }
  }
  dockerExec(['-i', container, 'sh', '-c', 'cat > /home/tester/.ssh/authorized_keys && chown tester:tester /home/tester/.ssh/authorized_keys && chmod 600 /home/tester/.ssh/authorized_keys'], { input: readFileSync(join(sshDir, 'id.pub')) });
  // The host's bun install reaches the registry through the test's tunnel (below).
  asTester(`printf '[install]\\nregistry = "http://127.0.0.1:${REGISTRY_PORT}/"\\n' > ~/.bunfig.toml && mkdir -p ${HOST_PROJECT}`);
  // The app's config: its known_hosts starts empty (the checklist trusts the key). The test's own
  // (for the registry tunnel) is separate.
  writeFileSync(join(sshDir, 'known_hosts'), '');
  const common = `  HostName 127.0.0.1\n  Port ${SSH_PORT}\n  User tester\n  IdentityFile ${join(sshDir, 'id')}\n  IdentitiesOnly yes\n  IdentityAgent none\n  GlobalKnownHostsFile /dev/null\n`;
  writeFileSync(join(sshDir, 'config'), `Host devbox\n${common}  UserKnownHostsFile ${join(sshDir, 'known_hosts')}\n  StrictHostKeyChecking yes\n`);
  writeFileSync(join(sshDir, 'test-config'), `Host devbox\n${common}  UserKnownHostsFile ${join(sshDir, 'test_known_hosts')}\n  StrictHostKeyChecking accept-new\n`);
}

let registryTunnel;
let registry;
async function startRegistry() {
  registry = await startRegistryProxy(REGISTRY_PORT);
  // --guest: the stand-in cloud server too (the cloud runner on the host dials it there).
  const forwards = [REGISTRY_PORT, ...(GUEST ? [CLOUD_PORT] : [])].flatMap((p) => ['-R', `${p}:127.0.0.1:${p}`]);
  registryTunnel = spawn('ssh', ['-F', join(sshDir, 'test-config'), '-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', ...forwards, 'devbox'], { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: home } });
  for (const p of [REGISTRY_PORT, ...(GUEST ? [CLOUD_PORT] : [])]) await until(`the tunnel for port ${p}`, () => dockerExec([container, 'sh', '-c', `ss -ltn | grep -q ':${p} ' && echo up || true`]).includes('up'), 20_000, 500);
}

// ---- the app -------------------------------------------------------------------------------------

const env = {
  PATH: process.env.PATH,
  DISPLAY: process.env.DISPLAY ?? '',
  ...(process.env.XAUTHORITY ? { XAUTHORITY: process.env.XAUTHORITY } : {}),
  HOME: home,
  XDG_CONFIG_HOME: join(home, '.config'),
  SHELL: '/bin/bash',
  LANG: 'C.UTF-8',
  TETHER_DESKTOP_PORT: String(APP_PORT),
  TETHER_DESKTOP_RUNNER_MODE: 'detached',
  TETHER_DESKTOP_SSH_CONFIG: join(sshDir, 'config'),
  TETHER_FAKE_HARNESS: '1',
  TETHER_FAKE_SLOW_MS: String(SLOW_MS),
  TETHER_FAKE_DELAY_MS: '100',
};

let app;
let page;
let client;
let mainLog = '';
const pageLog = [];

async function launch(label) {
  mainLog = '';
  const opts = PACKAGED
    ? { executablePath: join(desktop, 'out', `${pkg.productName}-${process.platform}-${process.arch}`, 'tether'), args: ['--no-sandbox'] }
    : { executablePath: require('electron'), args: ['--no-sandbox', desktop] };
  app = await electron.launch({ ...opts, env, timeout: 60_000 });
  app.process().stdout.on('data', (c) => (mainLog += c));
  app.process().stderr.on('data', (c) => (mainLog += c));
  page = await app.firstWindow();
  page.on('console', (m) => pageLog.push(`[${label}] ${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => pageLog.push(`[${label}] pageerror: ${e.message}`));
  await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {});
  await until('the app page', async () => page.url().startsWith(`${ORIGIN}/`));
  const tokens = JSON.parse(readFileSync(join(userData, 'runner-tokens.json'), 'utf8'));
  client = new AppClient({ url: ORIGIN, token: tokens.app, runnerId: 'runner-local' });
  client.start();
  await client.waitForRunner(30_000);
}

async function quit() {
  client.close();
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async (a, b) => {
      const opts = b ?? a;
      console.log(`[e2e] dialog: ${opts.message}`);
      return { response: opts.buttons?.length === 3 ? 1 : 0, checkboxChecked: false };
    };
  });
  const exited = new Promise((r) => app.process().once('exit', r));
  await app.evaluate(({ app }) => setTimeout(() => app.quit(), 0));
  await Promise.race([exited, sleep(60_000).then(() => Promise.reject(new Error('the app did not exit')))]);
  app = undefined;
  return mainLog;
}

const shot = (name) => page.screenshot({ path: join(output, `${name}.png`) });
const stepStatus = (id) => page.locator(`.t-check-current[data-step="${id}"]`);
const hostState = async () => (await page.locator('.t-host-status').textContent().catch(() => '')) ?? '';

async function ownScenario() {
  startHost();
  step('the throwaway host is up (systemd, sshd on 127.0.0.1)');
  await startRegistry();
  // The pinned Bun the app copies to the host: a checked copy from an earlier build, if there is one.
  const rel = JSON.parse(readFileSync(join(desktop, 'scripts', 'bun-release.json'), 'utf8'));
  const target = `linux-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
  for (const dir of [join(desktop, 'build', 'downloads'), join(desktop, '..', '..', 'desktop-app', 'desktop', 'build', 'downloads')]) {
    const zip = join(dir, `bun-${rel.version}-${target}`, rel.assets[target].file);
    if (existsSync(zip)) {
      mkdirSync(join(userData, 'downloads'), { recursive: true });
      copyFileSync(zip, join(userData, 'downloads', rel.assets[target].file));
      break;
    }
  }

  // 1. Add host.
  await launch('launch1');
  step('launch: This computer\'s runner connects');
  await page.getByRole('button', { name: 'Add host' }).click();
  await page.locator('#t-add-host-alias').fill('devbox');
  await page.locator('#t-add-host-name').fill('Dev box');
  await shot('add-host-dialog-1280x800');
  await page.getByRole('button', { name: 'Add host', exact: true }).last().click();
  await until('the host page', async () => (await page.locator('.t-host-page h1').textContent()) === 'Dev box');
  step('Add host: the host page opens and setup starts');

  await until('the host key step', async () => (await stepStatus('host_key').count()) > 0, 60_000);
  await page.getByRole('button', { name: 'Check and trust the host key…' }).click();
  await until('the fingerprints', async () => (await page.locator('.t-fingerprint').count()) > 0, 30_000);
  const shownFp = await page.locator('.t-fingerprint code').first().textContent();
  const realFp = execFileSync('sh', ['-c', `ssh-keyscan -T 5 -t ed25519 -p ${SSH_PORT} 127.0.0.1 2>/dev/null | ssh-keygen -lf -`], { encoding: 'utf8' });
  assert.ok(realFp.includes(shownFp), `the shown fingerprint ${shownFp} is the host's (${realFp.trim()})`);
  await shot('host-key-1280x800');
  await page.getByRole('button', { name: 'Trust and connect' }).click();
  step('host key: its fingerprint was shown and trusted');
  await until('the key in known_hosts', async () => /^\[127\.0\.0\.1\]:\d+ ssh-ed25519 /m.test(readFileSync(join(sshDir, 'known_hosts'), 'utf8')), 30_000);

  // Bun, the runner's upload and its bun install, then linger.
  await until('the linger step', async () => (await stepStatus('linger').count()) > 0, 10 * 60_000, 1000);
  await shot('add-host-checklist-1280x800');
  await page.setViewportSize({ width: 850, height: 560 });
  await shot('add-host-checklist-850x560');
  await page.setViewportSize({ width: 1280, height: 800 });
  assert.equal(asTester('cat ~/.tether/bun/*/bun >/dev/null && ~/.tether/bun/*/bun --version').trim(), rel.version);
  assert.match(asTester('ls ~/.tether/runtime'), /-[0-9a-f]{12}\n/);
  step('Bun was copied (checked) and the runner uploaded and installed');
  await page.getByRole('button', { name: /Keep work running after you log out/ }).click();
  await until('the sudo fix', async () => (await page.getByRole('button', { name: 'Enable it with sudo…' }).count()) > 0, 60_000);
  await page.getByRole('button', { name: 'Enable it with sudo…' }).click();
  await until('sudo asking for the password', async () => /password/i.test((await page.locator('.t-fix-terminal .xterm-rows').textContent()) ?? ''), 30_000);
  await page.locator('.t-fix-terminal .xterm-helper-textarea').focus();
  await page.keyboard.type('secret');
  await page.keyboard.press('Enter');
  step('linger: refused without sudo; the assisted terminal ran sudo with the typed password');

  await until('the host connected', async () => (await hostState()).startsWith('Connected'), 3 * 60_000, 500);
  assert.equal(asTester('loginctl show-user tester --property=Linger --value').trim(), 'yes');
  assert.equal(asTester('systemctl --user is-active tether-desktop-runner.service').trim(), 'active');
  const envFile = asTester('cat ~/.tether/runner.env');
  for (const want of ["TETHER_RUNNER_ID='runner-devbox'", "TETHER_TMUX_SOCKET='tether-desktop'", "TETHER_CONFIG_DIR='/home/tester/.tether/config'", "TMUX_TMPDIR='/home/tester/.tether/tmux'"]) assert.ok(envFile.includes(want), want);
  assert.match(asTester('stat -c %a ~/.tether/run ~/.tether/config/endpoint.json'), /^700\n600\n$/);
  assert.deepEqual(JSON.parse(asTester('cat ~/.tether/config/endpoint.json')).socket, '/home/tester/.tether/run/app.sock');
  const tokens = JSON.parse(readFileSync(join(userData, 'runner-tokens.json'), 'utf8'));
  assert.ok(tokens['runner-devbox']?.length >= 40, 'the host has its own token');
  step('setup complete: systemd user service, separation, endpoint file 600, run/ 700, own token');
  await until('the harness check', async () => /Claude Code\s*0\.0\.0-fake/.test(await page.locator('.t-host-harness').first().textContent().catch(() => '')), 30_000);
  await page.locator('.t-check-summary').click();
  // Always connect (off for a new host): the relaunch below reconnects by itself.
  await page.locator('.t-check-row input[type="checkbox"]').click(); // controlled: it changes once saved
  await until('Always connect saved', async () => JSON.parse(readFileSync(join(userData, 'hosts.json'), 'utf8')).hosts[0].always === true, 10_000);
  await sleep(300);
  await shot('host-page-1280x800');
  await page.setViewportSize({ width: 850, height: 560 });
  await shot('host-page-850x560');
  await page.setViewportSize({ width: 1280, height: 800 });
  step('the host page: status, checklist, harnesses');

  // 2. A slow fake turn on the host; quit; it finishes there.
  const rpc = (op, args, ms) => client.rpc('runner-devbox', op, args, ms);
  const { sessionId } = await rpc('newSession', { harness: 'claude', projectPath: HOST_PROJECT });
  await rpc('send', { sessionId, text: 'hello from the host test' });
  await until('the fake reply', async () => texts(await rpc('subscribe', { sessionId })).includes('assistant: Fake reply to: hello from the host test'));
  rpc('send', { sessionId, text: 'please be slow' }, 90_000).catch(() => {});
  await until('the slow turn running', async () => (await rpc('subscribe', { sessionId })).state.status === 'running');
  await page.evaluate(() => (location.hash = '#/'));
  await sleep(800);
  await shot('sidebar-two-runners-1280x800');
  const tree = await page.locator('.t-tree').textContent();
  assert.ok(/Dev box/.test(tree) && /Local|This computer/.test(tree), `the sidebar shows both runners: ${tree}`);
  step('a fake session on the host runs a slow turn; the sidebar shows both runners');
  const log1 = await quit();
  assert.ok(!/\[e2e\] dialog: Sessions are still running/.test(log1), 'nothing ran on This computer, so no dialog');
  const serverUp = await fetch(`${ORIGIN}/api/health`, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false);
  assert.ok(!serverUp, 'the local server ended with the app');
  const tunnels = () => execFileSync('sh', ['-c', `pgrep -f -- '[-]R /home/tester/.tether/run/app.sock:${join(home, '.tether-desktop')}' || true`], { encoding: 'utf8' }).trim();
  await until('the tunnel ended', async () => tunnels() === '', 10_000);
  const store = () => asTester('cat ~/.tether/data/fake-harness/claude.json 2>/dev/null || true');
  assert.ok(!store().includes('Done, slowly.'), 'the slow turn was still running at quit');
  await until('the slow turn finishing on the host while the app is closed', async () => store().includes('Done, slowly.'), SLOW_MS + 30_000, 1000);
  assert.equal(asTester('systemctl --user is-active tether-desktop-runner.service').trim(), 'active');
  step('quit: the host kept working and the turn finished while the app was closed');

  // 3. Relaunch: reconnects by itself, the result is there.
  await launch('launch2');
  await until('the host runner back', async () => client.runners.has('runner-devbox'), 60_000, 500);
  const snap = texts(await rpc('subscribe', { sessionId }));
  assert.ok(snap.includes('assistant: Done, slowly.'), `the result is in the session: ${snap.join(' | ')}`);
  await page.evaluate(([r, s]) => (location.hash = `#/s/${encodeURIComponent(r)}/${encodeURIComponent(s)}`), ['runner-devbox', sessionId]);
  await until('the result in the window', async () => (await page.getByText('Done, slowly.').count()) > 0, 30_000);
  await shot('host-session-after-relaunch-1280x800');
  step('relaunch: the host reconnected by itself and the result shows');

  const hostId = JSON.parse(readFileSync(join(userData, 'hosts.json'), 'utf8')).hosts[0].id;
  await page.evaluate((id) => (location.hash = `#/host/${id}`), hostId);
  const checkAgain = () => page.locator('.t-section').filter({ hasText: 'Connection and tools' }).getByRole('button', { name: 'Check again' }).click();

  // A link where ~/.tether/run should be: the checklist stops there, and nothing is changed through it.
  asTester('mkdir -p /tmp/elsewhere && chmod 755 /tmp/elsewhere && mv ~/.tether/run ~/.tether/run.real && ln -s /tmp/elsewhere ~/.tether/run');
  await checkAgain();
  await until('the folder step refusing the link', async () => /~\/\.tether\/run on devbox is a link or a file/.test((await stepStatus('folder').textContent().catch(() => '')) ?? ''), 60_000);
  assert.equal(asTester('stat -c %a /tmp/elsewhere').trim(), '755', 'no chmod through the link');
  asTester('rm ~/.tether/run && mv ~/.tether/run.real ~/.tether/run');
  await checkAgain();
  await until('connected again', async () => (await hostState()).startsWith('Connected') && (await stepStatus('folder').count()) === 0, 90_000, 500);
  step('a link in place of ~/.tether/run is refused (nothing changed through it); fixed, it connects again');

  // The host's key is replaced: Check again shows the CHANGED warning, the tunnel won't connect.
  dockerExec([container, 'sh', '-c', 'mkdir -p /root/keys && cp -p /etc/ssh/ssh_host_* /root/keys/ && rm -f /etc/ssh/ssh_host_* && ssh-keygen -A >/dev/null && systemctl restart ssh']);
  await checkAgain();
  await until('the CHANGED warning', async () => /host key has CHANGED/.test((await stepStatus('host_key').textContent().catch(() => '')) ?? ''), 60_000);
  assert.match((await stepStatus('host_key').textContent()) ?? '', /Remove the old host key/);
  await page.getByRole('button', { name: 'Disconnect' }).click();
  await until('disconnected', async () => !client.runners.has('runner-devbox'), 30_000);
  await page.locator('.t-section').filter({ hasText: 'Connection and tools' }).getByRole('button', { name: 'Connect', exact: true }).click();
  await until('the tunnel refusing the changed key', async () => /tunnel to devbox ended|devbox's host key has CHANGED/.test(readFileSync(join(userData, 'logs', 'main.log'), 'utf8').split('[desktop] host devbox: ready').at(-1)) || /CHANGED/.test(await hostState()), 60_000, 500);
  await sleep(3000);
  assert.ok(!client.runners.has('runner-devbox'), 'never connected with the changed key');
  assert.equal((readFileSync(join(sshDir, 'known_hosts'), 'utf8').match(/ssh-ed25519/g) ?? []).length, 1, 'the new key was not added to known_hosts');
  await shot('host-key-changed-1280x800');
  dockerExec([container, 'sh', '-c', 'cp -p /root/keys/ssh_host_* /etc/ssh/ && systemctl restart ssh']);
  await checkAgain();
  await until('connected with the original key', async () => (await hostState()).startsWith('Connected') && client.runners.has('runner-devbox'), 120_000, 500);
  step('a swapped host key is refused (CHANGED warning, no connection, known_hosts unchanged); the original key connects again');

  // 4. Remove.
  // Something of the person's own in ~/.tether: Remove leaves it.
  asTester('mkdir -p ~/.tether/leader && echo mine > ~/.tether/leader/notes');
  await page.getByRole('button', { name: 'Remove host' }).click();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await until('the host gone from the list', async () => JSON.parse(readFileSync(join(userData, 'hosts.json'), 'utf8')).hosts.length === 0, 90_000, 500);
  assert.equal(asTester('ls -A ~/.tether').trim(), 'leader', "only the app's own entries went");
  assert.equal(asTester('cat ~/.tether/leader/notes').trim(), 'mine');
  await until('the host runner gone from the server', async () => !client.runners.has('runner-devbox'), 30_000);
  assert.equal(asTester('pgrep -u tester -f "[/][.]tether/runtime/" || true').trim(), '', 'no runner process left');
  assert.equal(asTester('systemctl --user is-active tether-desktop-runner.service || true').trim(), 'inactive');
  assert.ok(!('runner-devbox' in JSON.parse(readFileSync(join(userData, 'runner-tokens.json'), 'utf8'))), 'its token is gone');
  step("Remove host: the runner stopped and disconnected, the app's entries in ~/.tether and the token are gone, the person's own folder stays");
  await quit();
}

// ---- --guest: a host that already runs the web app's runner -------------------------------------

const repo = join(desktop, '..');
const CLOUD_ID = 'instance-e2e-cloud';
const CLOUD_ORIGIN = `http://127.0.0.1:${CLOUD_PORT}`;
const bunBin = () => realpathSync(execFileSync('sh', ['-c', 'command -v bun'], { encoding: 'utf8', env: { PATH: process.env.PATH } }).trim());

let cloudServer;
/** Set when the stand-in cloud server ends: how (it must not, until cleanup). */
let cloudServerEnded;
/** The web app's client of the stand-in cloud server: dev mode makes a browser without a token the owner. */
let cloud;

/** The pids listening on 127.0.0.1:<port> (ss shows our own processes' pids). */
const listeners = (port) => [...execFileSync('ss', ['-Hltnp', `sport = :${port}`], { encoding: 'utf8' }).matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));

/**
 * The server answering on CLOUD_PORT is the one this run spawned: it's still running and its pid is
 * the port's only listener. Any other answer (a server left from another run, something else on the
 * port while ours failed to bind) fails the test.
 */
function assertCloudServerIsOurs() {
  const log = () => readFileSync(join(root, 'cloud-server.log'), 'utf8').split('\n').slice(-15).join('\n');
  assert.ok(cloudServer && !cloudServerEnded, `the stand-in cloud server this run started has ended (${cloudServerEnded}):\n${log()}`);
  const pids = [...new Set(listeners(CLOUD_PORT))];
  assert.deepEqual(pids, [cloudServer.pid], `port ${CLOUD_PORT} is answered by pid ${pids.join(', ') || 'none'}, not by the stand-in cloud server this run started (pid ${cloudServer.pid}):\n${log()}`);
}

/** The stand-in "cloud": server/ in dev mode (no Foliation; runners present the token "dev"), loopback only. */
async function startCloudServer() {
  const out = openSync(join(root, 'cloud-server.log'), 'a');
  cloudServer = spawn(bunBin(), [join(repo, 'server', 'src', 'index.ts')], { stdio: ['ignore', out, out], env: { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8', PORT: String(CLOUD_PORT) } });
  cloudServer.on('exit', (code, signal) => (cloudServerEnded = signal ? `signal ${signal}` : `exit code ${code}`));
  await until('the stand-in cloud server', async () => {
    if (cloudServerEnded) return true; // said by the check below
    return fetch(`${CLOUD_ORIGIN}/api/health`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok && listeners(CLOUD_PORT).includes(cloudServer.pid), () => false);
  }, 30_000, 300);
  assertCloudServerIsOurs();
  // A browser's socket: no Authorization header (with one, dev mode takes it for a runner's).
  class BrowserSocket extends WebSocket {
    constructor(url) {
      super(url);
    }
  }
  cloud = new AppClient({ url: CLOUD_ORIGIN, token: 'unused', runnerId: CLOUD_ID, WebSocket: BrowserSocket, fetch: (url, init = {}) => fetch(url, { ...init, headers: {} }) });
  cloud.start();
}

const CLOUD_ENV = ['TETHER_URL=' + CLOUD_ORIGIN, 'TETHER_TOKEN=dev', 'TETHER_DEV=1', 'TETHER_FAKE_HARNESS=1', `TETHER_FAKE_SLOW_MS=${SLOW_MS}`, 'TETHER_FAKE_DELAY_MS=100'];

/**
 * The cloud runner as a person has it (README "Production"): the code in ~/tether-prod (this
 * branch's runner/, shared/ and deploy/), Bun in ~/.bun/bin, ~/.config/tether/{runner.json,
 * runner.env}, the repo's tether-runner.service as a user unit, linger on. Started without
 * TETHER_UPSTREAMS_DIR: an older runner, or one not opted in.
 */
async function installCloudRunner() {
  const code = execFileSync('tar', ['-C', repo, '--exclude=node_modules', '-cf', '-', 'runner', 'shared', 'deploy'], { maxBuffer: 256 << 20 });
  asTester('mkdir -p ~/tether-prod ~/.bun/bin');
  dockerExec(['-i', '-u', 'tester', container, 'tar', '-xf', '-', '-C', '/home/tester/tether-prod'], { input: code });
  execFileSync('docker', ['cp', bunBin(), `${container}:/home/tester/.bun/bin/bun`]);
  dockerExec([container, 'chown', '-R', 'tester:tester', '/home/tester/.bun']);
  // Not execFileSync: the registry proxy answering this install runs in this process.
  await new Promise((resolve, reject) => {
    const p = spawn('docker', ['exec', '-u', 'tester', container, 'sh', '-c', 'cd ~/tether-prod/runner && ~/.bun/bin/bun install --frozen-lockfile --production > ~/cloud-install.log 2>&1'], { stdio: 'ignore' });
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`the cloud runner's bun install failed:\n${asTester('tail -n 20 ~/cloud-install.log')}`))));
  });
  asTester(`umask 077 && mkdir -p ~/.config/tether && printf '%s\\n' '{"runnerId": "${CLOUD_ID}", "name": "cloud"}' > ~/.config/tether/runner.json && printf '%s\\n' ${CLOUD_ENV.map((l) => `'${l}'`).join(' ')} > ~/.config/tether/runner.env`);
  dockerExec([container, 'loginctl', 'enable-linger', 'tester']);
  for (let i = 0; i < 60 && asTester('test -S /run/user/1001/bus && echo up || true').trim() !== 'up'; i++) execFileSync('sleep', ['0.5']);
  asTester('install -Dm644 ~/tether-prod/deploy/tether-runner.service ~/.config/systemd/user/tether-runner.service && systemctl --user daemon-reload && systemctl --user enable --now tether-runner.service 2>&1');
}

const cloudPid = () => asTester('systemctl --user show -p MainPID --value tether-runner.service').trim();
const runnerCount = () => Number(asTester("pgrep -u tester -f '[s]rc/index[.]ts' | wc -l").trim());
/** sha256 and mode of each file (folders: mode and owner) under the given paths, relative to the home; `digest`: only the list's own sha256. */
const fileList = (paths, exclude = '^$', digest = false) =>
  nonEmpty(asTester(`cd ~ && for p in ${paths}; do [ -e "$p" ] || continue; find "$p" -path '*/node_modules' -prune -o \\( -type f -printf '%p %m ' -exec sha256sum {} \\; \\) -o \\( -type d -printf '%p %m %u dir\\n' \\); done | grep -Ev '${exclude}' | sort${digest ? ' | tee /tmp/e2e-list | sha256sum; wc -l < /tmp/e2e-list' : ''}`));
const nonEmpty = (list) => {
  assert.ok(list.trim().split('\n').length > 1, `a file list: ${list}`);
  return list;
};
/**
 * The cloud runner's install, which must never change: its code and Bun (a digest of every file's
 * hash and mode), and file by file its unit, runner.env, discovery file and upstreams.d (another
 * computer's file in it).
 */
const cloudInstall = (exclude) => ({ code: fileList('tether-prod .bun', '^$', true), files: fileList('.config/systemd .config/tether/runner.env .local/state/tether .config/tether/upstreams.d', exclude) });
/** Its state (~/.config/tether: runner.json, the fake harness's store…): unchanged by a Remove. */
const cloudState = (exclude) => fileList('.config/tether', exclude);
const upstreamsOf = (c) => c.runners.get(CLOUD_ID)?.upstreams ?? [];

async function guestScenario() {
  startHost();
  step('the throwaway host is up (systemd, sshd on 127.0.0.1)');
  await startRegistry();
  await startCloudServer();
  await installCloudRunner();
  await until('the cloud runner on the cloud server', async () => cloud.runners.has(CLOUD_ID), 60_000, 500);
  assert.equal(asTester('test -e ~/.local/state/tether/runners && echo yes || echo no').trim(), 'no', 'without TETHER_UPSTREAMS_DIR: no discovery file');
  const legacyPid = cloudPid();
  const legacyInstall = cloudInstall();
  step('a stand-in cloud runner (tether-runner, user unit, linger) serves the stand-in cloud server, without TETHER_UPSTREAMS_DIR');

  // 1. Legacy: the step explains the person's steps there, and installs nothing.
  await launch('launch1');
  await page.getByRole('button', { name: 'Add host' }).click();
  await page.locator('#t-add-host-alias').fill('devbox');
  await page.locator('#t-add-host-name').fill('Dev box');
  await page.getByRole('button', { name: 'Add host', exact: true }).last().click();
  await until('the host key step', async () => (await stepStatus('host_key').count()) > 0, 60_000);
  await page.getByRole('button', { name: 'Check and trust the host key…' }).click();
  await until('the fingerprints', async () => (await page.locator('.t-fingerprint').count()) > 0, 30_000);
  await page.getByRole('button', { name: 'Trust and connect' }).click();
  const existing = stepStatus('existing');
  await until('the existing step explaining', async () => /TETHER_UPSTREAMS_DIR=1/.test((await existing.textContent().catch(() => '')) ?? ''), 60_000, 500);
  const legacyText = (await existing.locator('.t-check-message').textContent()) ?? '';
  assert.match(legacyText, /already runs a Tether runner, instance-e2e-cloud \(the tether-runner service\), but it doesn't take another app yet/);
  assert.match(legacyText, /add TETHER_UPSTREAMS_DIR=1 to ~\/\.config\/tether\/runner\.env and restart it \(systemctl --user restart tether-runner\)/);
  assert.match(legacyText, /never changes, starts or restarts it for you/);
  assert.equal(await existing.getByRole('button', { name: /Use the runner already on/ }).count(), 0, 'no join offered');
  assert.equal(await existing.getByRole('button', { name: 'Install a separate runner' }).count(), 1, 'a separate runner is the other way');
  await shot('guest-legacy-step-1280x800');
  assert.equal(asTester('ls -A ~/.tether 2>/dev/null || echo none').trim(), 'none', 'nothing in ~/.tether');
  assert.equal(asTester('ls ~/.config/systemd/user/*.service').trim(), '/home/tester/.config/systemd/user/tether-runner.service', 'no unit of the app');
  assert.equal(cloudPid(), legacyPid, 'the cloud runner was not restarted');
  assert.deepEqual(cloudInstall(), legacyInstall, "the cloud runner's files are as they were");
  assert.ok(!existsSync(join(userData, 'runner-tokens.json')) || !(CLOUD_ID in JSON.parse(readFileSync(join(userData, 'runner-tokens.json'), 'utf8'))), 'no token for it');
  step("legacy runner (no discovery file): the step gives the person's steps there and offers only a separate runner; nothing installed or changed");

  // 2. The person's steps on the host, then Check again: the consent, then use it.
  asTester("printf 'TETHER_UPSTREAMS_DIR=1\\n' >> ~/.config/tether/runner.env && systemctl --user restart tether-runner.service");
  await until('the discovery file', async () => asTester(`cat ~/.local/state/tether/runners/${CLOUD_ID}.json 2>/dev/null || true`).includes('"multiHome": 1'), 30_000, 500);
  await until('the cloud runner back on the cloud server', async () => cloud.runners.has(CLOUD_ID), 30_000, 500);
  const pid = cloudPid();
  // Another computer's file in the runner's folder: never touched by this one.
  const other = '0123456789abcdef0123456789abcdef';
  asTester(`umask 077 && printf '%s\\n' '{"socket": "/home/tester/.tether/run/${other}.sock", "token": "the-other-computers-token", "kind": "desktop", "label": "Tether on another computer", "instance": "${other}"}' > ~/.config/tether/upstreams.d/desktop-${other}.json`);
  const install = cloudInstall();
  assert.match(install.files, /\.config\/tether\/upstreams\.d 700 tester dir/);
  await existing.getByRole('button', { name: 'Check again' }).click();
  const use = page.getByRole('button', { name: 'Use the runner already on devbox' });
  await until('the consent', async () => (await use.count()) > 0, 60_000, 500);
  const consent = (await page.locator('.t-runner-option.recommended').textContent()) ?? '';
  assert.match(consent, /full owner rights/);
  assert.match(consent, /never updates, restarts or removes that runner/);
  assert.match(consent, /\/home\/tester\/\.config\/tether\/upstreams\.d/);
  await shot('guest-consent-1280x800');
  await use.click();
  await until('the host connected as a guest', async () => (await hostState()).startsWith('Connected') && client.runners.has(CLOUD_ID), 3 * 60_000, 500);
  const instance = JSON.parse(readFileSync(join(userData, 'instance.json'), 'utf8')).instance;
  const mine = `.config/tether/upstreams.d/desktop-${instance}.json`;
  assert.equal(asTester(`stat -c '%a %U' ~/${mine}`).trim(), '600 tester');
  const file = JSON.parse(asTester(`cat ~/${mine}`));
  assert.equal(file.socket, `/home/tester/.tether/run/${instance}.sock`);
  assert.equal(file.kind, 'desktop');
  assert.equal(asTester('ls -A ~/.tether').trim(), 'run', 'only ~/.tether/run');
  assert.equal(asTester('ls -A ~/.tether/run').trim(), `${instance}.sock`, 'its own socket only');
  assert.equal(asTester('ls ~/.config/systemd/user/*.service').trim(), '/home/tester/.config/systemd/user/tether-runner.service', 'no tether-desktop-runner unit');
  assert.equal(runnerCount(), 1, 'exactly one runner process');
  assert.equal(cloudPid(), pid, 'the cloud runner was not restarted');
  assert.deepEqual(cloudInstall(`^${mine.replace(/\./g, '\\.')} `), install, "the cloud runner's files are as they were (but for this computer's own file)");
  const saved = JSON.parse(readFileSync(join(userData, 'hosts.json'), 'utf8')).hosts[0];
  assert.equal(saved.use, 'guest');
  assert.equal(saved.runnerId, CLOUD_ID);
  assert.ok(JSON.parse(readFileSync(join(userData, 'runner-tokens.json'), 'utf8'))[CLOUD_ID]?.length >= 40, "the token is named after the runner's id");
  step('consent (full owner rights) → use it: only its file (600) and socket on the host, one runner process, no unit or runtime, the cloud runner not restarted');

  // 3. One runner, both servers.
  await until('each server told about the other', async () => upstreamsOf(client).some((u) => u.kind === 'cloud' && u.label === `127.0.0.1:${CLOUD_PORT}` && u.connected) && upstreamsOf(cloud).some((u) => u.kind === 'desktop' && /^Tether on /.test(u.label) && u.connected), 30_000, 500);
  assert.ok(!upstreamsOf(client).some((u) => u.kind === 'desktop' && u.label === 'Tether on another computer' && u.connected), "the other computer's file names no live socket");
  await until('Also used by on the host page', async () => ((await page.locator('.t-host-also').textContent().catch(() => '')) ?? '').includes(`127.0.0.1:${CLOUD_PORT}`), 30_000, 500);
  await until('the harness check', async () => /Claude Code\s*0\.0\.0-fake/.test(await page.locator('.t-host-harness').first().textContent().catch(() => '')), 30_000);
  // Always connect (off for a new host): the relaunch below reconnects by itself.
  await page.locator('.t-check-row input[type="checkbox"]').click(); // controlled: it changes once saved
  await until('Always connect saved', async () => JSON.parse(readFileSync(join(userData, 'hosts.json'), 'utf8')).hosts[0].always === true, 10_000);
  await shot('guest-host-page-1280x800');
  step('both servers see the runner under one id (instance-e2e-cloud); each is listed in the other\'s hello.upstreams; the host page says "Also used by"');

  const mac = (op, args, ms) => client.rpc(CLOUD_ID, op, args, ms);
  const web = (op, args, ms) => cloud.rpc(CLOUD_ID, op, args, ms);
  const listed = async (rpc, id) => ((await rpc('listSessions', {})).sessions ?? []).some((s) => s.id === id);
  const fromMac = (await mac('newSession', { harness: 'claude', projectPath: HOST_PROJECT })).sessionId;
  await mac('send', { sessionId: fromMac, text: 'hello from the app' });
  await until('the reply in the app', async () => texts(await mac('subscribe', { sessionId: fromMac })).includes('assistant: Fake reply to: hello from the app'));
  await until("the app's session on the cloud server", async () => (await listed(web, fromMac)) && texts(await web('subscribe', { sessionId: fromMac })).includes('assistant: Fake reply to: hello from the app'));
  const fromWeb = (await web('newSession', { harness: 'claude', projectPath: HOST_PROJECT })).sessionId;
  await web('send', { sessionId: fromWeb, text: 'hello from the web app' });
  await until("the web app's session in the app", async () => (await listed(mac, fromWeb)) && texts(await mac('subscribe', { sessionId: fromWeb })).includes('assistant: Fake reply to: hello from the web app'));
  step('a session started from the app shows on the cloud server, and one started there shows in the app');
  await page.evaluate(([r, s]) => (location.hash = `#/s/${encodeURIComponent(r)}/${encodeURIComponent(s)}`), [CLOUD_ID, fromMac]);
  await until("the app's session in the window", async () => (await page.getByText('Fake reply to: hello from the app').count()) > 0, 30_000);
  await web('send', { sessionId: fromMac, text: 'and this from the web app' });
  await until('the reply in the window', async () => (await page.getByText('Fake reply to: and this from the web app').count()) > 0, 30_000);
  await shot('guest-session-1280x800');
  step("a message sent from the cloud side into the app's session: its reply shows in the app's window");

  // 4. Quit with a slow turn: the cloud keeps the runner, the turn finishes. Relaunch: back by itself.
  mac('send', { sessionId: fromMac, text: 'please be slow' }, 90_000).catch(() => {});
  await until('the slow turn running', async () => (await web('subscribe', { sessionId: fromMac })).state.status === 'running');
  await quit();
  assert.ok(cloud.runners.has(CLOUD_ID), 'the cloud server still has the runner');
  await until('the slow turn finishing on the host while the app is closed', async () => texts(await web('subscribe', { sessionId: fromMac })).includes('assistant: Done, slowly.'), SLOW_MS + 30_000, 1000);
  assert.equal(cloudPid(), pid);
  assert.equal(asTester('systemctl --user is-active tether-runner.service').trim(), 'active');
  step('quit: the cloud server kept the runner and the slow turn finished there');
  await launch('launch2');
  await until('the guest back', async () => client.runners.has(CLOUD_ID), 60_000, 500);
  assert.ok(texts(await mac('subscribe', { sessionId: fromMac })).includes('assistant: Done, slowly.'));
  await page.evaluate(([r, s]) => (location.hash = `#/s/${encodeURIComponent(r)}/${encodeURIComponent(s)}`), [CLOUD_ID, fromMac]);
  await until('the result in the window', async () => (await page.getByText('Done, slowly.').count()) > 0, 30_000);
  step('relaunch: the guest reconnected by itself (Always connect) and the result shows');

  // 5. Remove: only the app's own file and socket go.
  const hostId = JSON.parse(readFileSync(join(userData, 'hosts.json'), 'utf8')).hosts[0].id;
  await page.evaluate((id) => (location.hash = `#/host/${id}`), hostId);
  const mineRe = `^${mine.replace(/\./g, '\\.')} `;
  // The runner writes its own state a little after a change (the session just read in the window):
  // the snapshot is taken once that has settled, so only a change Remove makes shows below.
  const state = await until('the cloud runner\'s state settled', async () => {
    const a = cloudState(mineRe);
    await sleep(3000);
    return a === cloudState(mineRe) && a;
  }, 60_000, 0);
  await page.getByRole('button', { name: 'Remove host' }).click();
  assert.match((await page.locator('.t-remove-confirm').textContent()) ?? '', /deletes only its own file in the runner's folder/);
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await until('the host gone from the list', async () => JSON.parse(readFileSync(join(userData, 'hosts.json'), 'utf8')).hosts.length === 0, 90_000, 500);
  await until('the guest gone from the app', async () => !client.runners.has(CLOUD_ID), 30_000);
  assert.equal(asTester(`test -e ~/${mine} && echo there || echo gone`).trim(), 'gone', 'its file went');
  assert.equal(asTester('ls -A ~/.tether 2>/dev/null || echo none').trim(), 'none', 'its socket went, and the then empty ~/.tether');
  assert.equal(asTester(`cat ~/.config/tether/upstreams.d/desktop-${other}.json`).includes('the-other-computers-token'), true, "the other computer's file stays");
  assert.ok(!(CLOUD_ID in JSON.parse(readFileSync(join(userData, 'runner-tokens.json'), 'utf8'))), 'its token is gone');
  await sleep(6000); // the runner's next folder scan
  assert.equal(asTester('systemctl --user is-active tether-runner.service').trim(), 'active');
  assert.equal(cloudPid(), pid, 'the cloud runner runs on, never restarted');
  assert.ok(cloud.runners.has(CLOUD_ID), 'and the cloud server still has it');
  await until('the cloud server told no app is connected any more', async () => !upstreamsOf(cloud).some((u) => u.kind === 'desktop' && u.connected), 15_000, 500);
  assert.deepEqual(cloudInstall(), install, "the cloud runner's install is byte-identical to before the join");
  assert.equal(cloudState(mineRe), state, "its state is byte-identical to before Remove");
  assert.equal(runnerCount(), 1);
  assertCloudServerIsOurs();
  step("Remove host: only the app's file and socket went; the cloud runner runs on and its files are byte-identical");
  await quit();
}

async function cleanup() {
  if (app) {
    const proc = app.process();
    await Promise.race([app.close().catch(() => {}), sleep(10_000)]);
    try {
      proc.kill('SIGKILL');
    } catch {}
  }
  client?.close();
  cloud?.close();
  cloudServer?.kill();
  registryTunnel?.kill();
  registry?.close();
  // This computer's runner (detached, in the temporary HOME): ours, by its pid file.
  try {
    const pid = JSON.parse(readFileSync(join(home, '.tether-desktop', 'service.json'), 'utf8')).pid;
    if (Number.isInteger(pid) && execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).includes('src/index.ts')) process.kill(pid, 'SIGTERM');
  } catch {}
  // Its tmux server, on its own socket in the temporary HOME.
  try {
    execFileSync('tmux', ['-L', 'tether-desktop', 'kill-server'], { env: { ...process.env, TMUX_TMPDIR: join(home, '.tether-desktop', 'tmux') }, stdio: 'ignore' });
  } catch {}
  if (!process.env.E2E_KEEP) {
    try {
      execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
    } catch {}
  }
}

let failed;
try {
  await (GUEST ? guestScenario() : ownScenario());
} catch (e) {
  failed = e;
  console.error(`not ok - ${e.stack ?? e}`);
  try {
    await page?.screenshot({ path: join(output, 'failure.png') });
  } catch {}
  console.error(`--- main process log (last lines)\n${mainLog.split('\n').slice(-40).join('\n')}`);
  console.error(`--- page log (last lines)\n${pageLog.slice(-20).join('\n')}`);
  try {
    console.error(`--- host runner log\n${asTester('tail -n 30 ~/.tether/logs/runner.log 2>/dev/null; tail -n 15 ~/.tether/logs/install.log 2>/dev/null')}`);
  } catch {}
  if (GUEST) {
    try {
      console.error(`--- the cloud runner's journal\n${asTester('journalctl --user -u tether-runner.service -n 40 --no-pager 2>&1')}`);
    } catch {}
    try {
      console.error(`--- the cloud server's log\n${readFileSync(join(root, 'cloud-server.log'), 'utf8').split('\n').slice(-20).join('\n')}`);
    } catch {}
  }
} finally {
  await cleanup();
  if (!failed && !process.env.E2E_KEEP) rmSync(root, { recursive: true, force: true });
}
console.log(`\n${results.length} checks passed${failed ? ', then FAILED' : ''}. Screenshots: ${output}`);
process.exit(failed ? 1 : 0);
