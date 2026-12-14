// The SSH hosts end-to-end test (docs/notes/desktop-plan.md, PR 4), headless on Linux:
//   xvfb-run -a node test/ssh-e2e.mjs [--packaged]
// against a throwaway Docker host (test/ssh-host/Dockerfile: systemd, logind, sshd with key sign-in
// only, git, sudo). Docker must be able to run it (--privileged, for systemd as PID 1). Build it
// first: docker build --network host -t tether-desktop-test-host:24.04 test/ssh-host
//
// Everything is apart from anything real: a temporary HOME, a throwaway SSH key, known_hosts and
// ssh config under the temporary folder (passed to the app as TETHER_DESKTOP_SSH_CONFIG; ~/.ssh is
// never read or written), the container's sshd on 127.0.0.1 only, test ports from 18950, the fake
// harness on both runners. The container has no internet: its `bun install` reaches the npm
// registry through a read-only pass-through (helpers/registry-proxy.mjs) over an `ssh -R` of the
// test's own.
//
//   1. Add host (the sidebar's dialog) → the checklist: trust the host key after comparing its
//      fingerprint; Bun is copied, the runner uploaded and installed; linger is refused without sudo,
//      so the assisted fix's terminal runs `sudo loginctl enable-linger` and the test types the
//      password there; the runner's systemd user service starts; the tunnel connects; harnesses.
//   2. A fake session on the host runs a slow turn; quit the app (nothing runs on This computer, so
//      no dialog): the tunnel ends, the host's runner keeps working, and the turn finishes.
//   3. Relaunch: the host reconnects by itself and the result is there (and in the window).
//   4. A link in place of ~/.tether/run is refused; a swapped host key is refused (CHANGED).
//   5. Remove host: the runner stops there and ~/.tether is gone.
// Screenshots (desktop/test/output): the Add host dialog, the add-host checklist, the host key, the
// host page, the sidebar with two runners, the host's session after relaunch.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';
import { startRegistryProxy } from './helpers/registry-proxy.mjs';

const require = createRequire(import.meta.url);
const { AppClient } = require('../electron/app-client.cjs');

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
const PACKAGED = process.argv.includes('--packaged');
const IMAGE = process.env.E2E_IMAGE || 'tether-desktop-test-host:24.04';
const SSH_PORT = Number(process.env.E2E_SSH_PORT || 18950);
const APP_PORT = Number(process.env.E2E_APP_PORT || 18951);
const REGISTRY_PORT = Number(process.env.E2E_REGISTRY_PORT || 18952);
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
  registryTunnel = spawn('ssh', ['-F', join(sshDir, 'test-config'), '-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-R', `${REGISTRY_PORT}:127.0.0.1:${REGISTRY_PORT}`, 'devbox'], { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: home } });
  await until('the registry tunnel', () => dockerExec([container, 'sh', '-c', `ss -ltn | grep -q ':${REGISTRY_PORT} ' && echo up || true`]).includes('up'), 20_000, 500);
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

async function main() {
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
  assert.ok(/Dev box/.test(tree) && /This computer/.test(tree), `the sidebar shows both runners: ${tree}`);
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
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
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

async function cleanup() {
  if (app) {
    const proc = app.process();
    await Promise.race([app.close().catch(() => {}), sleep(10_000)]);
    try {
      proc.kill('SIGKILL');
    } catch {}
  }
  client?.close();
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
  await main();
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
} finally {
  await cleanup();
  if (!failed && !process.env.E2E_KEEP) rmSync(root, { recursive: true, force: true });
}
console.log(`\n${results.length} checks passed${failed ? ', then FAILED' : ''}. Screenshots: ${output}`);
process.exit(failed ? 1 : 0);
