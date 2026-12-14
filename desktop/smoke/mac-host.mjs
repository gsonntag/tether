// A real SSH host added from the packaged app on a real Mac, as a person does it: the sidebar's
// Add host with an alias from ~/.ssh/config, the checklist, the tunnel, a real turn on the host,
// quit and relaunch (it reconnects by itself), then Remove (what the app didn't make stays).
//
//   node smoke/mac-host.mjs <alias> [harness]     e.g. node smoke/mac-host.mjs dev claude
//
// It uses the real app data folder and ~/.ssh (nothing is written there unless the host key step
// asks). The host must already be trusted in ~/.ssh/known_hosts, take key sign-in, and have
// linger on (or the checklist stops at it). One short real turn runs on the host.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

assert.equal(process.platform, 'darwin', 'macOS only');
const [alias, harness = 'claude'] = process.argv.slice(2);
assert.ok(alias, 'usage: node smoke/mac-host.mjs <alias> [harness]');
const require = createRequire(import.meta.url);
const { AppClient } = require('../electron/app-client.cjs');

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const executablePath = join(desktop, 'out', `Tether-darwin-${process.arch}`, 'Tether.app', 'Contents', 'MacOS', 'Tether');
const home = homedir();
const userData = join(home, 'Library', 'Application Support', 'Tether');
const output = join(desktop, 'smoke', 'output', 'mac-host');
mkdirSync(output, { recursive: true });
const env = { HOME: home, USER: userInfo().username, LOGNAME: userInfo().username, SHELL: userInfo().shell || '/bin/zsh', TMPDIR: process.env.TMPDIR, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}) };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => console.log(`ok - ${s}`);
const note = (s) => console.log(`   ${s}`);
async function until(what, fn, ms = 20_000, every = 250) {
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
const onHost = (cmd) => execFileSync('ssh', ['-o', 'BatchMode=yes', alias, cmd], { encoding: 'utf8', timeout: 60_000 });
const texts = (snap) => snap.messages.flatMap((m) => m.parts.filter((p) => p.type === 'text').map((p) => `${m.role}: ${p.text}`));

let app;
let page;
let client;
let mainLog = '';
async function launch(tag) {
  mainLog = '';
  app = await electron.launch({ executablePath, env, timeout: 90_000 });
  app.process().stdout.on('data', (c) => (mainLog += c));
  app.process().stderr.on('data', (c) => (mainLog += c));
  page = await app.firstWindow();
  await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {});
  await until('the app page', async () => /^http:\/\/127\.0\.0\.1:\d+\//.test(page.url()), 60_000);
  const port = JSON.parse(readFileSync(join(userData, 'port.json'), 'utf8')).port;
  const tokens = JSON.parse(readFileSync(join(userData, 'runner-tokens.json'), 'utf8'));
  client = new AppClient({ url: `http://127.0.0.1:${port}`, token: tokens.app, runnerId: 'runner-local' });
  client.start();
  await client.waitForRunner(60_000);
  await page.screenshot({ path: join(output, `${tag}.png`) });
}
async function quit() {
  client.close();
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async (a, b) => {
      const opts = b ?? a;
      console.log(`[mac-host] dialog: ${opts.message}`);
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
const hostState = async () => (await page.locator('.t-host-status').textContent().catch(() => '')) ?? '';
const current = async () => (await page.locator('.t-check-current').first().getAttribute('data-step').catch(() => null)) ?? null;
const hostsFile = () => (existsSync(join(userData, 'hosts.json')) ? JSON.parse(readFileSync(join(userData, 'hosts.json'), 'utf8')).hosts : []);

try {
  const before = onHost('ls -A ~/.tether 2>/dev/null || true').trim().split('\n').filter(Boolean);
  note(`~/.tether on ${alias} before: ${before.join(', ') || '(none)'}`);

  // 1. Add host (or open it, when an earlier run added it).
  await launch('launch');
  const known = hostsFile().find((h) => h.alias === alias);
  if (known) {
    await page.evaluate((hid) => (location.hash = `#/host/${hid}`), known.id);
  } else {
    await page.getByRole('button', { name: 'Add host' }).click();
    await page.locator('#t-add-host-alias').fill(alias);
    await page.getByRole('button', { name: 'Add host', exact: true }).last().click();
  }
  await until('the host page', async () => (await page.locator('.t-host-page').count()) > 0, 30_000);
  step(`${known ? 'Host' : 'Add host'} "${alias}": the host page opens${known ? '' : ' and setup starts'}`);

  // 2. The checklist runs until connected; a step needing the person stops the test, with a screenshot.
  const t0 = Date.now();
  let seen = '';
  await until('the host connected', async () => {
    const s = await hostState();
    const c = await current();
    if (`${s}|${c}` !== seen) note(`${Math.round((Date.now() - t0) / 1000)}s: ${(seen = `${s}|${c}`)}`);
    if (c === 'host_key') {
      await shot('host-key');
      throw new Error('the host key step needs you (the host is not in ~/.ssh/known_hosts)');
    }
    if (c === 'linger') {
      await shot('linger');
      throw new Error('the linger step needs you (sudo loginctl enable-linger)');
    }
    return s.startsWith('Connected');
  }, 15 * 60_000, 1000);
  await shot('host-connected');
  step(`setup complete and connected in ${Math.round((Date.now() - t0) / 1000)}s`);
  note(`service: ${onHost('systemctl --user is-active tether-desktop-runner.service || true').trim()}`);
  note(`runner.env: ${onHost("grep -E 'TETHER_RUNNER_ID|TETHER_TMUX_SOCKET|TETHER_CONFIG_DIR' ~/.tether/runner.env").trim().replace(/\n/g, ' ')}`);
  note(`production runner: ${onHost('systemctl --user is-active tether-runner.service || true').trim()}`);
  // The host's runner is named for its hostname, not the alias.
  const hostRec = hostsFile().find((h) => h.alias === alias);
  const runnerId = hostRec.runnerId;
  note(`host: ${JSON.stringify({ os: hostRec.osVersion, arch: hostRec.arch, mode: hostRec.mode, bun: hostRec.bun, runnerId })}`);
  await until(`${runnerId} connected`, async () => client.runners.has(runnerId), 60_000, 500);
  const info = client.runners.get(runnerId);
  note(`host harnesses: ${JSON.stringify(info.harnesses)}`);
  await page.locator('.t-check-summary').click().catch(() => {});
  await sleep(300);
  await shot('host-page');

  // 3. A real turn on the host.
  const rpc = (op, args, ms) => client.rpc(runnerId, op, args, ms);
  // A check folder under the host's main project (~/tether/.tether-checks/…, grouped under it in the sidebar); archived before the host is removed.
  const project = onHost('main=$HOME/tether; [ -d "$main" ] || main=$HOME; d="$main/.tether-checks/mac-host"; mkdir -p "$d"; if [ -d "$main/.git/info" ] && ! grep -qx \'.tether-checks/\' "$main/.git/info/exclude" 2>/dev/null; then echo \'.tether-checks/\' >> "$main/.git/info/exclude"; fi; cd "$d" && pwd').trim();
  const { sessionId } = await rpc('newSession', { harness, projectPath: project }, 60_000);
  rpc('send', { sessionId, text: 'This is a connectivity check. Reply with exactly the one word: pong. Do not run any tools.' }, 240_000).catch(() => {});
  await until(`${harness}'s reply on the host`, async () => texts(await rpc('subscribe', { sessionId })).some((t) => /^assistant: .*pong/is.test(t)), 240_000, 1000);
  await page.evaluate(([r, s]) => (location.hash = `#/s/${encodeURIComponent(r)}/${encodeURIComponent(s)}`), [runnerId, sessionId]);
  await sleep(1500);
  await shot('host-session');
  step(`${harness} on ${alias}: a real turn answered (${sessionId})`);
  await page.evaluate(() => (location.hash = '#/'));
  await sleep(800);
  await shot('sidebar-two-runners');

  // 4. Quit (nothing busy on This Mac: no dialog), the tunnel ends; relaunch: it reconnects by itself.
  await quit();
  const tunnels = () => execFileSync('sh', ['-c', `pgrep -fl -- '-R .*\\.tether/run/app\\.sock' || true`], { encoding: 'utf8' }).trim();
  await until('the tunnel ended', async () => tunnels() === '', 15_000);
  assert.equal(onHost('systemctl --user is-active tether-desktop-runner.service || true').trim(), 'active');
  step('quit: the tunnel ended; the host runner keeps running');
  await launch('relaunch');
  await until(`${runnerId} back`, async () => client.runners.has(runnerId), 90_000, 500);
  const snap = texts(await client.rpc(runnerId, 'subscribe', { sessionId }));
  assert.ok(snap.some((t) => /pong/i.test(t)), 'the turn is there');
  step('relaunch: the host reconnected by itself, the session is there');
  await client.rpc(runnerId, 'setSessionArchived', { sessionId, archived: true }, 30_000).catch((e) => note(`couldn't archive ${sessionId}: ${e.message}`));

  // 5. Remove: the runner stops there; what the app didn't make stays.
  const id = hostsFile().find((h) => h.alias === alias)?.id;
  assert.ok(id, 'the host is in hosts.json');
  await page.evaluate((hid) => window.tetherDesktop.hosts.remove(hid, false), id);
  await until('the host forgotten', async () => !hostsFile().some((h) => h.alias === alias), 60_000);
  const after = onHost('ls -A ~/.tether 2>/dev/null || true').trim().split('\n').filter(Boolean);
  note(`~/.tether on ${alias} after: ${after.join(', ') || '(gone)'}`);
  // What the app makes there (host-scripts.cjs APP_ENTRIES); everything else must stay.
  const APP = ['bun', 'runtime', 'config', 'data', 'tmux', 'run', 'logs', 'runner.env', 'runner.sh', 'state', 'runner.pid'];
  assert.deepEqual(after, before.filter((f) => !APP.includes(f)), 'only what the app made is gone');
  assert.match(onHost('systemctl --user is-active tether-desktop-runner.service || true').trim(), /inactive|unknown/);
  assert.equal(onHost('systemctl --user is-active tether-runner.service || true').trim(), 'active');
  step(`Remove: the host's runner stopped and its files went; ${before.length ? before.join(', ') + ' stayed' : 'nothing else was there'}; the production runner is untouched`);
  await quit();
} catch (e) {
  console.error(`\nMAC-HOST FAILED: ${e.stack || e}`);
  console.error(`--- main process log ---\n${mainLog}`);
  if (page) await shot('failure').catch(() => {});
  process.exitCode = 1;
} finally {
  if (app) await app.close().catch(() => {});
}
