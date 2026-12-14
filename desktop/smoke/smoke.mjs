// The packaged app's smoke test (docs/notes/desktop-plan.md, PR 3), on this machine's build
// (out/Tether-<platform>-<arch>), headless on Linux: `xvfb-run -a node smoke/smoke.mjs`.
//
// Everything is apart from any other Tether on the machine: a temporary HOME (so the app's data
// folder and ~/.tether-desktop are in it), a test port, the runner as a detached process (never a
// systemd unit or launchd agent), its own tmux socket and TMUX_TMPDIR, and the fake harness
// (TETHER_FAKE_HARNESS=1): nothing real runs and nothing is called.
//
//   1. launch: the window shows the app; This computer's runner connects; window security checks
//   2. a fake session runs a turn; a slow turn starts; quit with "Keep running in background"
//   3. the runner keeps going while the app is closed; relaunch: same runner, the result is there
//   4. a slow turn and a queued message; quit with "Stop sessions and quit"
//   5. relaunch: a new runner, resumed; nothing continued and the queued message wasn't sent

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

const require = createRequire(import.meta.url);
const { AppClient } = require('../electron/app-client.cjs');
const { contentPolicy } = require('../electron/security.cjs');

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
const platform = process.platform;
const packaged = join(desktop, 'out', `${pkg.productName}-${platform}-${process.arch}`);
const executablePath = platform === 'darwin' ? join(packaged, `${pkg.productName}.app`, 'Contents', 'MacOS', pkg.productName) : join(packaged, 'tether');
assert.ok(existsSync(executablePath), `no packaged app at ${executablePath}: run npm run package first`);

const PORT = Number(process.env.SMOKE_PORT || 18911);
const ORIGIN = `http://127.0.0.1:${PORT}`;
/** The local runner's name, and this machine as the quit dialogs say it (main.cjs). */
const NAME = 'Local';
const HERE = platform === 'darwin' ? 'this Mac' : 'this computer';
const SLOW_MS = 8000;
// Short on purpose: the runner's tmux and Codex sockets must fit in 104 bytes (macOS's sun_path).
const tmpBase = process.env.SMOKE_TMP || (platform === 'darwin' ? '/tmp/tether-smoke' : '/tmp/claude-1001');
mkdirSync(tmpBase, { recursive: true });
const root = mkdtempSync(join(tmpBase, 'pr3-smoke-'));
const home = join(root, 'home');
const project = join(root, 'project');
mkdirSync(home);
mkdirSync(project);
const output = join(desktop, 'smoke', 'output');
mkdirSync(output, { recursive: true });
// Electron's userData. On macOS it comes from the account's home, not $HOME, so it is passed
// with --user-data-dir to keep the test out of the real ~/Library/Application Support/Tether.
const userData = platform === 'darwin' ? join(home, 'Library', 'Application Support', 'Tether') : join(home, '.config', 'Tether');
const runnerHome = join(home, '.tether-desktop');
const serviceFile = join(runnerHome, 'service.json');
const fakeStore = join(runnerHome, 'data', 'fake-harness', 'claude.json');

// Only what the app needs; nothing of this shell's Tether, Foliation or API settings.
const env = {
  PATH: process.env.PATH,
  DISPLAY: process.env.DISPLAY ?? '',
  ...(process.env.XAUTHORITY ? { XAUTHORITY: process.env.XAUTHORITY } : {}),
  HOME: home,
  XDG_CONFIG_HOME: join(home, '.config'),
  SHELL: '/bin/bash',
  LANG: 'C.UTF-8',
  TETHER_DESKTOP_PORT: String(PORT),
  // On macOS the app's home is the account's, not $HOME: the runner's folder is set outright.
  TETHER_DESKTOP_HOME: runnerHome,
  TETHER_DESKTOP_RUNNER_MODE: 'detached',
  TETHER_FAKE_HARNESS: '1',
  TETHER_FAKE_SLOW_MS: String(SLOW_MS),
  TETHER_FAKE_DELAY_MS: '100',
};

const results = [];
const step = (name) => {
  results.push(name);
  console.log(`ok - ${name}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 20_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const runnerPid = () => (existsSync(serviceFile) ? readJson(serviceFile).pid : undefined);
const storeText = () => (existsSync(fakeStore) ? readFileSync(fakeStore, 'utf8') : '');
const count = (text, needle) => text.split(needle).length - 1;

let app;
let client;
let mainLog = '';
const pageLog = [];

async function launch(label) {
  mainLog = '';
  app = await electron.launch({ executablePath, args: platform === 'linux' ? ['--no-sandbox'] : [`--user-data-dir=${userData}`], env, timeout: 60_000 });
  app.process().stdout.on('data', (c) => (mainLog += c));
  app.process().stderr.on('data', (c) => (mainLog += c));
  const page = await app.firstWindow();
  page.on('console', (m) => pageLog.push(`[${label}] ${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => pageLog.push(`[${label}] pageerror: ${e.message}`));
  await until('the app page', async () => page.url().startsWith(`${ORIGIN}/`));
  // Web links go nowhere real in the test: record them.
  await app.evaluate(({ shell }) => {
    globalThis.__opened = [];
    shell.openExternal = async (url) => void globalThis.__opened.push(url);
  });
  const tokens = readJson(join(userData, 'runner-tokens.json'));
  client = new AppClient({ url: ORIGIN, token: tokens.app, runnerId: 'runner-local' });
  client.start();
  const info = await client.waitForRunner(30_000);
  return { page, info };
}

/** Quits the way a person does (app.quit, so the quit flow runs), answering the dialog with `button`. */
async function quit(button) {
  client.close();
  await app.evaluate(({ dialog }, answer) => {
    globalThis.__asked = [];
    dialog.showMessageBox = async (a, b) => {
      const opts = b ?? a;
      console.log(`[smoke] dialog: ${opts.message} | ${(opts.buttons ?? []).join(' / ')}`);
      return { response: opts.buttons?.length === 3 ? answer : 0, checkboxChecked: false };
    };
  }, button);
  const exited = new Promise((r) => app.process().once('exit', r));
  await app.evaluate(({ app }) => setTimeout(() => app.quit(), 0));
  await Promise.race([exited, sleep(60_000).then(() => Promise.reject(new Error('the app did not exit')))]);
  app = undefined;
  return mainLog;
}

const rpc = (op, args, ms) => client.rpc('runner-local', op, args, ms);
const summary = async (id) => (await client.refreshSessions()).find((s) => s.id === id);
const texts = (snap) => snap.messages.flatMap((m) => m.parts.filter((p) => p.type === 'text').map((p) => `${m.role}: ${p.text}`));
const serverUp = async () => {
  try {
    await fetch(`${ORIGIN}/api/health`, { signal: AbortSignal.timeout(1000) });
    return true;
  } catch {
    return false;
  }
};

async function securityChecks(page) {
  const res = await fetch(`${ORIGIN}/`);
  assert.equal(res.headers.get('content-security-policy'), contentPolicy(PORT), 'the CSP header on the page');
  // No Node in the page; the bridge has only what it should.
  assert.deepEqual(await page.evaluate(() => [typeof require, typeof process, typeof window.tetherDesktop]), ['undefined', 'undefined', 'object']);
  assert.deepEqual(await page.evaluate(() => Object.keys(window.tetherDesktop).sort()), ['chooseFolder', 'desktop', 'hosts', 'platform', 'version']);
  // PR 4's SSH host flows: functions only, and the main process checks every argument.
  assert.deepEqual(await page.evaluate(() => Object.values(window.tetherDesktop.hosts).every((f) => typeof f === 'function')), true);
  assert.deepEqual(await page.evaluate(() => window.tetherDesktop.hosts.list()), []);
  assert.match(await page.evaluate(() => window.tetherDesktop.hosts.add('-oProxyCommand=evil').then(() => 'added', (e) => e.message)), /Enter an SSH host alias/);
  assert.match(await page.evaluate(() => window.tetherDesktop.hosts.connect({ id: 1 }).then(() => 'ok', (e) => e.message)), /Invalid request/);
  assert.match(await page.evaluate(() => window.tetherDesktop.hosts.remove('../x').then(() => 'ok', (e) => e.message)), /Invalid host/);
  assert.equal(await page.evaluate(() => window.tetherDesktop.version()), pkg.version);
  step('preload bridge: version, host flows with checked arguments, no Node in the page');
  // A new window is refused; a web link goes to the system browser instead.
  assert.equal(await page.evaluate(() => window.open('https://example.com/new') === null), true);
  await sleep(300);
  assert.equal(app.windows().length, 1, 'no new window');
  // Navigating away is refused: a web page opens outside, anything else nowhere.
  await page.evaluate(() => (location.href = 'https://example.com/away'));
  await sleep(500);
  await page.evaluate(() => (location.href = 'file:///etc/passwd'));
  await sleep(500);
  assert.ok(page.url().startsWith(`${ORIGIN}/`), `still on the app: ${page.url()}`);
  assert.deepEqual(await app.evaluate(() => globalThis.__opened), ['https://example.com/new', 'https://example.com/away']);
  step('navigation guard: other origins refused, new windows refused, web links to the system browser');
  // Permissions: notifications and clipboard writes, nothing else.
  const perms = await page.evaluate(async () => ({
    notifications: await Notification.requestPermission(),
    geolocation: await new Promise((r) => navigator.geolocation.getCurrentPosition(() => r('granted'), (e) => r(e.code === 1 ? 'denied' : `error ${e.code}`))),
    camera: await navigator.mediaDevices?.getUserMedia({ video: true }).then(() => 'granted', (e) => e.name) ?? 'none',
    midi: await navigator.requestMIDIAccess?.().then(() => 'granted', (e) => e.name) ?? 'none',
  }));
  assert.equal(perms.notifications, 'granted');
  assert.equal(perms.geolocation, 'denied');
  assert.notEqual(perms.camera, 'granted');
  assert.notEqual(perms.midi, 'granted');
  await page.bringToFront();
  const clip = await page.evaluate(() => navigator.clipboard.writeText('tether smoke').then(() => 'ok', (e) => e.name));
  results.push(`permissions: ${JSON.stringify({ ...perms, clipboardWrite: clip })}`);
  console.log(`ok - permissions ${JSON.stringify({ ...perms, clipboardWrite: clip })}`);
  // Under the CSP: data: and blob: images load (messages, composer previews), <style> elements and
  // style attributes apply (xterm), inline scripts don't run, and other origins can't be reached.
  const csp = await page.evaluate(async () => {
    const load = (src) => new Promise((r) => {
      const img = new Image();
      img.onload = () => r(img.naturalWidth > 0);
      img.onerror = () => r(false);
      img.src = src;
    });
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const dataImg = await load(`data:image/png;base64,${png}`);
    const blob = new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: 'image/png' });
    const blobImg = await load(URL.createObjectURL(blob));
    const el = document.createElement('div');
    el.className = 'smoke-style-check';
    document.body.append(el);
    const style = document.createElement('style');
    style.textContent = '.smoke-style-check { width: 37px; }';
    document.head.append(style);
    el.setAttribute('style', 'height: 11px');
    const styled = [getComputedStyle(el).width, getComputedStyle(el).height];
    el.remove();
    style.remove();
    const script = document.createElement('script');
    script.textContent = 'window.__inlineRan = true';
    document.head.append(script);
    const elsewhere = await fetch('https://example.com/').then(() => 'reached', () => 'blocked');
    const otherPort = await fetch('http://127.0.0.1:9/').then(() => 'reached', () => 'blocked');
    return { dataImg, blobImg, styled, inlineScript: !!window.__inlineRan, elsewhere, otherPort };
  });
  assert.deepEqual(csp, { dataImg: true, blobImg: true, styled: ['37px', '11px'], inlineScript: false, elsewhere: 'blocked', otherPort: 'blocked' });
  step('CSP: data:/blob: images, <style> and style attributes work; inline scripts and other origins blocked');
}

async function cleanup() {
  try {
    client?.close();
  } catch {}
  if (app) {
    try {
      app.process().kill('SIGKILL');
    } catch {}
  }
  // Only what this test started: the runner it recorded, and its private tmux server.
  const pid = runnerPid();
  if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
  const sock = join(runnerHome, 'tmux', `tmux-${process.getuid()}`, 'tether-desktop');
  if (existsSync(sock)) {
    try {
      execFileSync('tmux', ['-S', sock, 'kill-server'], { stdio: 'ignore' });
    } catch {}
  }
  // A shell in the killed tmux may still be writing its history (.bash_history) for a few seconds:
  // try the removal again for up to 15 s, then leave the folder rather than fail a passed run.
  if (!process.env.SMOKE_KEEP) {
    for (let i = 0; i < 60; i++) {
      try {
        rmSync(root, { recursive: true, force: true });
        break;
      } catch (e) {
        if (i === 59) console.log(`left ${root}: ${e.code}`);
        else await sleep(250);
      }
    }
  }
}

try {
  // 1. Launch.
  let { page, info } = await launch('launch 1');
  assert.equal(info.id, 'runner-local');
  assert.equal(info.name, NAME);
  assert.ok(info.stopAll, 'the runner takes stopAll');
  const firstPid = runnerPid();
  assert.ok(firstPid && alive(firstPid), 'the runner runs, detached');
  step(`launch: window on ${ORIGIN}, runner-local connected (pid ${firstPid})`);
  await until('the page signed in', () => page.evaluate(async () => (await fetch('/api/me')).status === 200));
  await securityChecks(page);

  // 2. A turn, then a slow one, then "Keep running in background".
  const { sessionId } = await rpc('newSession', { harness: 'claude', projectPath: project });
  await rpc('send', { sessionId, text: 'hello from the smoke test' });
  await until('the fake reply', async () => texts(await rpc('subscribe', { sessionId })).includes('assistant: Fake reply to: hello from the smoke test'));
  step(`a fake session ran a turn (${sessionId})`);
  await page.evaluate(([r, s]) => (location.hash = `#/s/${encodeURIComponent(r)}/${encodeURIComponent(s)}`), ['runner-local', sessionId]);
  await page.getByText('Fake reply to: hello from the smoke test').first().waitFor({ timeout: 20_000 });
  await page.screenshot({ path: join(output, 'session-launch1.png') });
  // A send answers when its turn ends: not waited for while the turn should still run.
  const background = (p) => p.catch(() => {});
  background(rpc('send', { sessionId, text: 'please be slow' }, 60_000));
  await until('the slow turn running', async () => (await rpc('subscribe', { sessionId })).state.status === 'running');
  let log = await quit(1);
  assert.match(log, new RegExp(`\\[smoke\\] dialog: Sessions are still running on ${HERE}\\. \\| Stop sessions and quit / Keep running in background / Cancel`));
  assert.match(log, /\[desktop\] quit: quit/);
  assert.ok(!(await serverUp()), 'the local server ended with the app');
  assert.ok(alive(firstPid), 'the runner kept running');
  step('quit with "Keep running in background": the dialog asked, the app and its server ended, the runner kept running');

  // 3. The slow turn finishes while the app is closed.
  await until('the slow turn to finish with the app closed', () => count(storeText(), 'Done, slowly.') === 1, SLOW_MS + 15_000);
  step('the slow turn finished while the app was closed');
  ({ page, info } = await launch('launch 2'));
  assert.equal(runnerPid(), firstPid, 'the same runner (not restarted)');
  // Not paused (it was "Keep running"): no resumeAll at this launch.
  await sleep(1000);
  assert.doesNotMatch(mainLog, /resumeAll/, 'no resumeAll for a runner that is not paused');
  const snap2 = texts(await rpc('subscribe', { sessionId }));
  assert.ok(snap2.includes('assistant: Done, slowly.'), `the result is there: ${JSON.stringify(snap2)}`);
  await page.evaluate(([r, s]) => (location.hash = `#/s/${encodeURIComponent(r)}/${encodeURIComponent(s)}`), ['runner-local', sessionId]);
  await page.getByText('Done, slowly.').first().waitFor({ timeout: 20_000 });
  await page.screenshot({ path: join(output, 'keep-running-relaunch.png') });
  step('relaunch: the same runner, the result is in the session (screenshot keep-running-relaunch.png)');

  // 4. A slow turn and a queued message, then "Stop sessions and quit".
  background(rpc('send', { sessionId, text: 'be slow again' }, 60_000));
  await until('the second slow turn running', async () => (await rpc('subscribe', { sessionId })).state.status === 'running');
  await rpc('queue', { sessionId, text: 'queued behind the slow turn' });
  // Comes due while the runner is stopped: after resumeAll it waits for the person, as ones due at a
  // Stop do (runner/src/core/queue.ts holdDueAfterPause). One due after the relaunch would go at its time.
  const scheduledAt = Date.now() + 5_000;
  await rpc('queue', { sessionId, text: 'scheduled for later', at: scheduledAt });
  await until('the queued and scheduled messages', async () => {
    const s = await summary(sessionId);
    return (s?.queued ?? 0) > 0 && typeof s?.scheduledAt === 'number';
  });
  const before = storeText();
  log = await quit(0);
  assert.match(log, new RegExp(`\\[smoke\\] dialog: Sessions are still running on ${HERE}\\.`));
  assert.match(log, /\[desktop\] runner stopped/);
  assert.doesNotMatch(log, /not stopped:/);
  assert.ok(!alive(firstPid), 'the runner was stopped');
  assert.ok(!existsSync(serviceFile), 'its service record is gone');
  assert.ok(!(await serverUp()), 'the local server ended');
  assert.equal(readJson(join(runnerHome, 'config', 'runner.json')).paused, 'stopped', 'the runner saved its pause');
  step('quit with "Stop sessions and quit": stopAll ran, every session stopped, the runner ended');
  await sleep(SLOW_MS + 2000);
  assert.equal(count(storeText(), 'Done, slowly.'), count(before, 'Done, slowly.'), 'the stopped turn did not finish');

  // 5. Relaunch: nothing continues.
  ({ page, info } = await launch('launch 3'));
  const thirdPid = runnerPid();
  assert.ok(thirdPid && thirdPid !== firstPid, 'a new runner was started');
  await until('resumeAll', () => /\[desktop\] resumeAll done/.test(mainLog));
  await until('the pause cleared', () => client.runner() && !client.runner().paused);
  // A while for anything that would continue.
  await sleep(5000);
  const snap3 = await rpc('subscribe', { sessionId });
  const t3 = texts(snap3);
  const sum3 = await summary(sessionId);
  assert.equal(snap3.state.status, 'idle');
  assert.ok(!t3.some((t) => t.includes('Fake reply to: queued behind the slow turn')), 'the queued message was not sent');
  assert.ok(!t3.some((t) => t.includes('scheduled for later')), 'the scheduled message (due while stopped) was not sent');
  assert.equal(t3.filter((t) => t === 'assistant: Done, slowly.').length, 1, 'the stopped turn did not continue');
  assert.equal(count(storeText(), 'Done, slowly.'), count(before, 'Done, slowly.'));
  results.push(`after Stop and relaunch: status ${snap3.state.status}, queued ${sum3?.queued ?? 0}, scheduled ${sum3?.scheduledAt ? 'yes' : 'no'}, queuePaused ${!!sum3?.queuePaused}`);
  await page.evaluate(([r, s]) => (location.hash = `#/s/${encodeURIComponent(r)}/${encodeURIComponent(s)}`), ['runner-local', sessionId]);
  await page.getByText('Done, slowly.').first().waitFor({ timeout: 20_000 });
  await sleep(500);
  await page.screenshot({ path: join(output, 'stopped-relaunch.png') });
  step('relaunch after Stop: a new runner, resumed; nothing continued, the queued and scheduled messages wait (screenshot stopped-relaunch.png)');

  // The composer's image preview under the packaged CSP: a real attachment, shown from a blob: URL.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGM4UaFBEmIY1TCqYfhqAAADaGgQ43GRdgAAAABJRU5ErkJggg==', 'base64');
  await page.locator('input[type=file][aria-label="Attach files"]').setInputFiles({ name: 'smoke.png', mimeType: 'image/png', buffer: png });
  const thumb = page.locator('img.t-file-thumb').first();
  await thumb.waitFor({ timeout: 15_000 });
  const preview = await until('the preview image to load', async () => {
    const v = await thumb.evaluate((img) => ({ src: img.getAttribute('src'), complete: img.complete, width: img.naturalWidth }));
    return v.complete && v.width > 0 ? v : undefined;
  }, 15_000);
  assert.match(preview.src, /^blob:http:\/\/127\.0\.0\.1:/, 'a blob: URL');
  await page.screenshot({ path: join(output, 'composer-preview.png') });
  step(`composer: an attached image previews from ${preview.src.slice(0, 5)} (${preview.width}px wide) under the CSP (screenshot composer-preview.png)`);

  // The terminal under the CSP (xterm's <style> elements and style attributes): a shell through the
  // runner's private tmux socket, a command typed and its answer drawn.
  await page.getByRole('button', { name: /Terminal/ }).first().click();
  const term = page.locator('.xterm').first();
  await term.waitFor({ timeout: 15_000 });
  await term.click();
  await sleep(1000);
  await page.keyboard.type('echo xterm-$((6*7))');
  await page.keyboard.press('Enter');
  await until("the shell's answer in xterm", async () => (await page.locator('.xterm-rows').first().innerText()).includes('xterm-42'), 15_000);
  await page.screenshot({ path: join(output, 'terminal.png') });
  step('terminal: xterm drew a shell and ran a command under the CSP (screenshot terminal.png)');

  // Done: stop everything this test started.
  await quit(0);
  const csp = pageLog.filter((l) => /Content Security Policy|Refused to/i.test(l));
  const unexpected = csp.filter((l) => !/example\.com|127\.0\.0\.1:9\/|__inlineRan|inline script/i.test(l));
  console.log(`page console: ${pageLog.length} lines, CSP reports: ${csp.length} (unexpected: ${unexpected.length})`);
  for (const l of unexpected) console.log(`  ${l}`);
  assert.equal(unexpected.length, 0, 'no CSP violation from the app itself');
  step('no CSP violations from the app itself');
  console.log(`\nSMOKE PASSED (${results.length} checks)`);
} catch (e) {
  console.error(`\nSMOKE FAILED: ${e.stack ?? e}`);
  console.error(`--- main process log ---\n${mainLog}`);
  console.error(`--- page console (last 30) ---\n${pageLog.slice(-30).join('\n')}`);
  for (const f of [join(userData, 'logs', 'server.log'), join(runnerHome, 'logs', 'runner.log')]) if (existsSync(f)) console.error(`--- ${f} (last 30) ---\n${readFileSync(f, 'utf8').split('\n').slice(-30).join('\n')}`);
  process.exitCode = 1;
} finally {
  await cleanup();
}
