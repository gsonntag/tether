// Sessions on This Mac and an SSH host talking (shared/peerLink.ts), desktop notifications, and a
// stored session's mode, in the packaged app on a real Mac with real Claude on both computers.
//
//   node smoke/mac-peers.mjs <alias> [stored session id]   e.g. node smoke/mac-peers.mjs dev claude:6c19…
//
// The host must take messages from other computers (opt-in, off by default): set it in Settings →
// Runners first, or pass TETHER_SMOKE_OPEN_HOST=1 to open it for the check and set it back after.
//
// The host is added when it isn't there yet (as in mac-host.mjs) and left added. A real Claude
// session on each computer: the Mac one asks the host one a question with tether_ask, and the
// answer must come back into the Mac session. Notifications are caught as the app shows them.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

/**
 * A check's folder: <the main project>/.tether-checks/<name>, so its sessions are grouped under that
 * project in the sidebar; git ignores it through .git/info/exclude (no tracked file changes).
 */
function checkFolder(main, name) {
  const dir = join(main, '.tether-checks', name);
  mkdirSync(dir, { recursive: true });
  const exclude = join(main, '.git', 'info', 'exclude');
  if (existsSync(join(main, '.git', 'info')) && !(existsSync(exclude) && readFileSync(exclude, 'utf8').includes('.tether-checks/'))) appendFileSync(exclude, '\n.tether-checks/\n');
  return dir;
}

assert.equal(process.platform, 'darwin', 'macOS only');
const [alias, storedId] = process.argv.slice(2);
assert.ok(alias, 'usage: node smoke/mac-peers.mjs <alias> [stored session id]');
const require = createRequire(import.meta.url);
const { AppClient } = require('../electron/app-client.cjs');

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const executablePath = join(desktop, 'out', `Tether-darwin-${process.arch}`, 'Tether.app', 'Contents', 'MacOS', 'Tether');
const home = homedir();
const userData = join(home, 'Library', 'Application Support', 'Tether');
const output = join(desktop, 'smoke', 'output', 'mac-peers');
mkdirSync(output, { recursive: true });
const env = { HOME: home, USER: userInfo().username, LOGNAME: userInfo().username, SHELL: userInfo().shell || '/bin/zsh', TMPDIR: process.env.TMPDIR, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}) };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => console.log(`ok - ${s}`);
const note = (s) => console.log(`   ${s}`);
async function until(what, fn, ms = 20_000, every = 500) {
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
const tools = (snap) => snap.messages.flatMap((m) => m.parts.filter((p) => p.type === 'tool').map((p) => `${p.name} ${p.status}: ${String(p.output ?? '').slice(0, 300)}`));
const hostsFile = () => (existsSync(join(userData, 'hosts.json')) ? JSON.parse(readFileSync(join(userData, 'hosts.json'), 'utf8')).hosts : []);
const hostState = async (page) => (await page.locator('.t-host-status').textContent().catch(() => '')) ?? '';

let app;
let page;
let client;
let mainLog = '';
/** Puts the host's "Agents on other computers can" back as it was, when the check changed it. */
let restoreLevel;
try {
  app = await electron.launch({ executablePath, env, timeout: 90_000 });
  app.process().stdout.on('data', (c) => (mainLog += c));
  app.process().stderr.on('data', (c) => (mainLog += c));
  page = await app.firstWindow();
  await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {});
  await until('the app page', async () => /^http:\/\/127\.0\.0\.1:\d+\//.test(page.url()), 60_000);
  // Every notification the app shows, caught as it is shown.
  await app.evaluate(({ Notification }) => {
    globalThis.__shown = [];
    const show = Notification.prototype.show;
    Notification.prototype.show = function () {
      globalThis.__shown.push({ title: this.title, body: this.body });
      return show.call(this);
    };
  });
  const port = JSON.parse(readFileSync(join(userData, 'port.json'), 'utf8')).port;
  const tokens = JSON.parse(readFileSync(join(userData, 'runner-tokens.json'), 'utf8'));
  client = new AppClient({ url: `http://127.0.0.1:${port}`, token: tokens.app, runnerId: 'runner-local' });
  client.start();
  await client.waitForRunner(90_000);
  step('launch: Local connected');

  // The stored session's mode (Claude Code's permission-mode lines).
  if (storedId) {
    const snap = await client.rpc('runner-local', 'subscribe', { sessionId: storedId }, 30_000);
    note(`${storedId}: mode ${snap.state.permissionMode}`);
    assert.equal(snap.state.permissionMode, 'auto');
    step('a stored session in auto mode shows auto');
  }

  // The host: added if it isn't, connected.
  if (!hostsFile().some((h) => h.alias === alias)) {
    await page.getByRole('button', { name: 'Add host' }).click();
    await page.locator('#t-add-host-alias').fill(alias);
    await page.getByRole('button', { name: 'Add host', exact: true }).last().click();
  }
  const hostId = await until('the host in hosts.json', async () => hostsFile().find((h) => h.alias === alias && h.runnerId)?.runnerId, 15 * 60_000, 1000);
  await until(`${hostId} connected`, async () => client.runners.has(hostId), 15 * 60_000, 1000);
  step(`${alias} connected as ${hostId}`);
  // A host set up by an earlier build keeps its runner until Update runner (the host page's button).
  const rec = hostsFile().find((h) => h.alias === alias);
  const view = (await page.evaluate(() => window.tetherDesktop.hosts.list())).find((h) => h.id === rec.id);
  if (view?.updateAvailable) {
    note(`${alias} runs runner ${rec.runtimeId}: Update runner`);
    await page.evaluate((id) => window.tetherDesktop.hosts.update(id), rec.id);
    await until('the host on the new runner', async () => hostsFile().find((h) => h.id === rec.id)?.runtimeId !== rec.runtimeId && client.runners.has(hostId), 15 * 60_000, 2000);
    step(`${alias} updated to runner ${hostsFile().find((h) => h.id === rec.id).runtimeId}`);
  }

  // A session on the host, then one on the Mac that asks it.
  // Check folders under the main project on each computer (~/tether/.tether-checks/…, grouped under it in the sidebar); both sessions are archived at the end.
  const project = onHost('main=$HOME/tether; [ -d "$main" ] || main=$HOME; d="$main/.tether-checks/peers"; mkdir -p "$d"; if [ -d "$main/.git/info" ] && ! grep -qx \'.tether-checks/\' "$main/.git/info/exclude" 2>/dev/null; then echo \'.tether-checks/\' >> "$main/.git/info/exclude"; fi; cd "$d" && pwd').trim();
  // "Ask first", as strict as the Mac session: a session can't message one with looser permissions.
  const dev = await client.rpc(hostId, 'newSession', { harness: 'claude', projectPath: project, permissionMode: 'default' }, 60_000);
  await client.rpc(hostId, 'send', { sessionId: dev.sessionId, text: 'You are the host-side helper for a connectivity check. Reply only: ready.' }, 240_000).catch(() => {});
  await until('the host session ready', async () => texts(await client.rpc(hostId, 'subscribe', { sessionId: dev.sessionId })).some((t) => /^assistant: .*ready/is.test(t)), 240_000, 1000);
  step(`a Claude session on ${alias}: ${dev.sessionId}`);

  // Cross-computer access is opt-in, off by default: the host must take messages. Only the person opens it:
  // in Settings → Runners, or by running this with TETHER_SMOKE_OPEN_HOST=1 (opened for the check, then set back).
  const level = (await client.rpc(hostId, 'runnerSettings', {}, 30_000)).peerAccess;
  if (level === 'none') {
    assert.equal(process.env.TETHER_SMOKE_OPEN_HOST, '1', `${alias} is at Nothing: set it to "Message existing sessions" in Settings → Runners, or run with TETHER_SMOKE_OPEN_HOST=1 to open it for this check only`);
    restoreLevel = async () => client.rpc(hostId, 'setRunnerSettings', { peerAccess: level }, 30_000);
    // Interrupted: set back before going.
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => void restoreLevel().finally(() => process.exit(130)));
    await client.rpc(hostId, 'setRunnerSettings', { peerAccess: 'message' }, 30_000);
    step(`${alias} set to take messages from other computers for the check (it was off)`);
  }

  const macProject = checkFolder(join(home, 'tether'), 'peers');
  const mac = await client.rpc('runner-local', 'newSession', { harness: 'claude', projectPath: macProject, permissionMode: 'default' }, 60_000);
  const qualified = `${dev.sessionId}@${hostId}`;
  const prompt = `Use the tether_ask tool to ask the session ${qualified} this exact question: "What is the secret word? It is the color of the sky followed by the number 42, as one word." Then reply to me with only the answer it gave you.`;
  client.rpc('runner-local', 'send', { sessionId: mac.sessionId, text: prompt }, 600_000).catch(() => {});
  const snap = await until('the answer back in the Mac session', async () => {
    const s = await client.rpc('runner-local', 'subscribe', { sessionId: mac.sessionId });
    return s.state.status === 'idle' && texts(s).some((t) => /^assistant: .*blue\s*42/is.test(t)) ? s : undefined;
  }, 600_000, 2000);
  note(`Mac session tools: ${tools(snap).join(' | ')}`);
  note(`Mac session answer: ${texts(snap).filter((t) => t.startsWith('assistant')).pop()}`);
  const devSnap = await client.rpc(hostId, 'subscribe', { sessionId: dev.sessionId });
  const asked = devSnap.messages.find((m) => m.role === 'user' && m.origin?.kind === 'session');
  note(`on ${alias}, from: ${JSON.stringify(asked?.origin)}`);
  assert.equal(asked?.origin?.sessionId, `${mac.sessionId}@runner-local`);
  step(`a Mac session asked a session on ${alias} with tether_ask, and the answer came back`);

  await page.evaluate(([r, s]) => (location.hash = `#/s/${encodeURIComponent(r)}/${encodeURIComponent(s)}`), [hostId, dev.sessionId]);
  await sleep(2000);
  await page.screenshot({ path: join(output, 'host-session-asked.png') });
  await page.evaluate(([r, s]) => (location.hash = `#/s/${encodeURIComponent(r)}/${encodeURIComponent(s)}`), ['runner-local', mac.sessionId]);
  await sleep(2000);
  await page.screenshot({ path: join(output, 'mac-session-asking.png') });

  // Notifications: the turns that finished while the window looked elsewhere.
  const shown = await app.evaluate(() => globalThis.__shown);
  note(`notifications shown: ${JSON.stringify(shown)}`);
  assert.ok(shown.some((n) => /Finished/.test(n.body)), 'a "Finished." notification was shown');
  step(`desktop notifications shown: ${shown.length}`);
  for (const [r, s] of [[hostId, dev.sessionId], ['runner-local', mac.sessionId]]) await client.rpc(r, 'setSessionArchived', { sessionId: s, archived: true }, 30_000).catch((e) => note(`couldn't archive ${s}: ${e.message}`));
  step("the check's sessions are archived");
} catch (e) {
  console.error(`\nMAC-PEERS FAILED: ${e.stack || e}`);
  console.error(`--- main process log ---\n${mainLog}`);
  if (page) await page.screenshot({ path: join(output, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  if (restoreLevel) await restoreLevel().then(() => step(`${alias} back to Nothing`), (e) => note(`couldn't set ${alias} back to Nothing: ${e.message}`));
  client?.close();
  // Quit the way a person does, keeping the runners running.
  if (app) {
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    }).catch(() => {});
    await app.evaluate(({ app }) => setTimeout(() => app.quit(), 0)).catch(() => {});
    await sleep(5000);
    await app.close().catch(() => {});
  }
}
