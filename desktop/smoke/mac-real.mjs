// The packaged app on a real Mac, as a person runs it (not a test setup): the real data folder,
// ~/.tether-desktop, the launchd agent, the login shell's PATH and the real harnesses. Opt-in and
// slow; it spends a little of each harness's usage (one short turn each).
//
//   node smoke/mac-real.mjs [harness… | none]   (default: every harness the runner reports as installed)
//
// It launches with a Finder-like environment (PATH=/usr/bin:/bin:/usr/sbin:/sbin), so the runner's
// PATH must come from the login shell. It ends with the agent booted out and its plist removed; it
// leaves the app's data folder and ~/.tether-desktop. One more real Claude turn runs for the quit dialog.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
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
const require = createRequire(import.meta.url);
const { AppClient } = require('../electron/app-client.cjs');

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const executablePath = join(desktop, 'out', `Tether-darwin-${process.arch}`, 'Tether.app', 'Contents', 'MacOS', 'Tether');
assert.ok(existsSync(executablePath), `no packaged app at ${executablePath}`);
const home = homedir();
const uid = process.getuid();
const userData = join(home, 'Library', 'Application Support', 'Tether');
const runnerHome = join(home, '.tether-desktop');
const plist = join(home, 'Library', 'LaunchAgents', 'dev.tether.desktop.runner.plist');
const label = `gui/${uid}/dev.tether.desktop.runner`;
const output = join(desktop, 'smoke', 'output', 'mac-real');
mkdirSync(output, { recursive: true });
// A check folder under the person's main project (grouped under it in the sidebar); its sessions are archived as each check ends.
const project = process.env.MAC_REAL_PROJECT || checkFolder(join(home, 'tether'), 'mac-real');
mkdirSync(project, { recursive: true });
// Only when it isn't inside a repo already (MAC_REAL_PROJECT elsewhere): the checks expect git.
if (spawnSync('git', ['rev-parse', '--git-dir'], { cwd: project }).status !== 0) {
  writeFileSync(join(project, 'README.md'), '# A scratch project for the Mac check\n');
  execFileSync('git', ['init', '-q'], { cwd: project });
  execFileSync('git', ['add', '.'], { cwd: project });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'start'], { cwd: project });
}

// What a Finder or Dock launch gets from launchd: no shell PATH, no shell exports.
const env = { HOME: home, USER: userInfo().username, LOGNAME: userInfo().username, SHELL: userInfo().shell || '/bin/zsh', TMPDIR: process.env.TMPDIR, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => console.log(`ok - ${s}`);
const note = (s) => console.log(`   ${s}`);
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
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}
const mode = (p) => (statSync(p).mode & 0o777).toString(8);
const launchctlPrint = () => {
  try {
    return execFileSync('launchctl', ['print', label], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
};
const agentPid = () => Number(/^\s*pid = (\d+)/m.exec(launchctlPrint() ?? '')?.[1]) || undefined;
const texts = (snap) => snap.messages.flatMap((m) => m.parts.filter((p) => p.type === 'text').map((p) => `${m.role}: ${p.text}`));

let app;
let client;
let mainLog = '';
async function launch(tag) {
  mainLog = '';
  app = await electron.launch({ executablePath, env, timeout: 90_000 });
  app.process().stdout.on('data', (c) => (mainLog += c));
  app.process().stderr.on('data', (c) => (mainLog += c));
  const page = await app.firstWindow();
  await until('the app page', async () => /^http:\/\/127\.0\.0\.1:\d+\//.test(page.url()), 60_000);
  const port = JSON.parse(readFileSync(join(userData, 'port.json'), 'utf8')).port;
  const tokens = JSON.parse(readFileSync(join(userData, 'runner-tokens.json'), 'utf8'));
  client = new AppClient({ url: `http://127.0.0.1:${port}`, token: tokens.app, runnerId: 'runner-local' });
  client.start();
  const info = await client.waitForRunner(60_000);
  await page.screenshot({ path: join(output, `${tag}.png`) });
  return { page, info, port };
}
async function quit(button) {
  client.close();
  await app.evaluate(({ dialog }, answer) => {
    dialog.showMessageBox = async (a, b) => {
      const opts = b ?? a;
      console.log(`[mac-real] dialog: ${opts.message} | ${(opts.buttons ?? []).join(' / ')}`);
      return { response: opts.buttons?.length === 3 ? answer : 0, checkboxChecked: false };
    };
  }, button);
  const exited = new Promise((r) => app.process().once('exit', r));
  await app.evaluate(({ app }) => setTimeout(() => app.quit(), 0));
  await Promise.race([exited, sleep(90_000).then(() => Promise.reject(new Error('the app did not exit')))]);
  app = undefined;
  return mainLog;
}
const rpc = (op, args, ms) => client.rpc('runner-local', op, args, ms);
/** A check's session goes to the archive once it has done its part: the sidebar stays the person's. */
const archive = (sessionId) => rpc('setSessionArchived', { sessionId, archived: true }, 30_000).catch((e) => note(`couldn't archive ${sessionId}: ${e.message}`));

try {
  // 1. First launch: files, the agent, This Mac.
  let { page, info, port } = await launch('launch1');
  assert.equal(info.name, 'Local');
  step(`launch: port ${port}, Local connected`);
  for (const f of [join(userData, 'runner-tokens.json'), join(runnerHome, 'config', 'endpoint.json'), join(userData, 'port.json')]) note(`${f}: ${mode(f)}`);
  assert.equal(mode(join(userData, 'runner-tokens.json')), '600');
  assert.equal(mode(join(runnerHome, 'config', 'endpoint.json')), '600');
  assert.ok(existsSync(plist), 'the plist is written');
  const pid1 = agentPid();
  assert.ok(pid1, `launchctl print ${label} shows a pid`);
  step(`launchd agent running (pid ${pid1}); files are private`);
  const plistPath = /<key>PATH<\/key>\s*<string>([^<]*)<\/string>/.exec(readFileSync(plist, 'utf8'))?.[1];
  note(`plist PATH: ${plistPath}`);
  const cmd = execFileSync('ps', ['-o', 'command=', '-p', String(pid1)], { encoding: 'utf8' }).trim();
  note(`runner: ${cmd}`);
  note(`xattr on bun: ${execFileSync('xattr', [cmd.split(' /')[0]], { encoding: 'utf8' }).trim() || '(none)'}`);
  note(`runner hello: ${JSON.stringify({ harnesses: info.harnesses ?? info.adapters, terminal: info.terminal, version: info.version })}`);

  // 2. A real turn with each harness.
  const wanted = process.argv.slice(2);
  const available = (info.harnesses ?? info.adapters ?? []).filter((h) => (typeof h === 'string' ? true : h.available !== false)).map((h) => (typeof h === 'string' ? h : h.id ?? h.name));
  // `none`: skip the real turns (to check only the app's own flows).
  const harnesses = wanted[0] === 'none' ? [] : wanted.length ? wanted : available;
  note(`harnesses: ${harnesses.join(', ')}`);
  const results = {};
  for (const harness of harnesses) {
    try {
      const { sessionId } = await rpc('newSession', { harness, projectPath: project }, 60_000);
      await rpc('send', { sessionId, text: 'This is a connectivity check. Reply with exactly the one word: pong. Do not run any tools.' }, 240_000).catch((e) => note(`${harness} send: ${e.message}`));
      const snap = await until(`${harness}'s reply`, async () => {
        const s = await rpc('subscribe', { sessionId });
        return texts(s).some((t) => /^assistant: .*pong/is.test(t)) ? s : undefined;
      }, 240_000);
      results[harness] = 'pong';
      step(`${harness}: a real turn answered (${sessionId}): ${texts(snap).filter((t) => t.startsWith('assistant')).pop()?.slice(0, 80)}`);
      await page.evaluate(([r, s]) => (location.hash = `#/s/${encodeURIComponent(r)}/${encodeURIComponent(s)}`), ['runner-local', sessionId]);
      await sleep(1500);
      await page.screenshot({ path: join(output, `session-${harness}.png`) });
      await archive(sessionId);
    } catch (e) {
      results[harness] = `FAILED: ${e.message}`;
      console.log(`not ok - ${harness}: ${e.message}`);
    }
  }

  // 3. The terminal through launchd's runner and its private tmux socket.
  try {
    await page.getByRole('button', { name: /Terminal/ }).first().click();
    const term = page.locator('.xterm').first();
    await term.waitFor({ timeout: 15_000 });
    await term.click();
    await sleep(1500);
    await page.keyboard.type('echo mac-$((6*7)) $(command -v claude codex tmux | wc -l)');
    await page.keyboard.press('Enter');
    await until("the shell's answer", async () => (await page.locator('.xterm-rows').first().innerText()).includes('mac-42'), 15_000);
    await page.screenshot({ path: join(output, 'terminal.png') });
    const sock = join(runnerHome, 'tmux', `tmux-${uid}`, 'tether-desktop');
    assert.ok(existsSync(sock), `tmux socket at ${sock}`);
    step(`terminal: a shell ran under launchd's runner (socket ${sock}, ${Buffer.byteLength(sock)} bytes)`);
  } catch (e) {
    console.log(`not ok - terminal: ${e.message}`);
  }

  // 4. Keep running, relaunch: the same agent.
  let log = await quit(1);
  note((/\[mac-real\] dialog: [^\n]*/.exec(log) ?? ['(no dialog: nothing busy)'])[0]);
  assert.equal(agentPid(), pid1, 'the agent kept running');
  step('quit with Keep running: the agent kept running');
  ({ page, info } = await launch('relaunch'));
  assert.equal(agentPid(), pid1, 'the same agent after relaunch');
  step('relaunch: same agent, This Mac connected');

  // 5. A real turn still running, then "Stop sessions and quit": stopAll, the agent booted out and its plist removed.
  const { sessionId: busy } = await rpc('newSession', { harness: 'claude', projectPath: project }, 60_000);
  rpc('send', { sessionId: busy, text: 'Write a 600-word story about a lighthouse keeper. Do not run any tools.' }, 240_000).catch(() => {});
  await until('the long turn running', async () => (await rpc('subscribe', { sessionId: busy })).state.status === 'running', 30_000);
  log = await quit(0);
  const asked = /\[mac-real\] dialog: [^\n]*/.exec(log)?.[0];
  note(asked ?? '(no dialog)');
  assert.match(asked ?? '', /Sessions are still running on this Mac\./);
  await until('the agent booted out', () => !launchctlPrint(), 60_000);
  assert.ok(!existsSync(plist), 'the plist is removed');
  step('busy turn, quit with Stop: the dialog asked, the agent is booted out and its plist removed');

  // 6. Relaunch after Stop: a new agent, resumed; the stopped turn didn't continue.
  ({ page, info } = await launch('after-stop'));
  const pid2 = agentPid();
  assert.ok(pid2 && pid2 !== pid1, 'a new agent');
  const after = await rpc('subscribe', { sessionId: busy });
  note(`the stopped session: ${after.state.status}`);
  assert.notEqual(after.state.status, 'running');
  step(`relaunch after Stop: new agent (pid ${pid2}), the stopped session is ${after.state.status}`);
  await archive(busy);

  // 7. Closing the window keeps the app (macOS); the Dock icon (activate) brings it back.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await sleep(1500);
  assert.ok(app.process().exitCode === null, 'the app still runs with no window');
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 0);
  await app.evaluate(({ app }) => app.emit('activate', {}, false));
  await until('a window again', async () => (await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.isVisible()).length)) === 1, 15_000);
  step('closing the window keeps the app running; activate (the Dock icon) opens it again');

  // 8. The runner can't answer (stopped with SIGSTOP): the "can't tell" dialog, never a silent quit.
  //    "Stop the runner and quit" then ends it (launchd kills what doesn't take SIGTERM).
  execFileSync('launchctl', ['kill', 'SIGSTOP', label]);
  try {
    await sleep(500);
    log = await quit(0);
  } finally {
    try {
      execFileSync('launchctl', ['kill', 'SIGCONT', label], { stdio: 'ignore' });
    } catch {}
  }
  const unknown = /\[mac-real\] dialog: [^\n]*/.exec(log)?.[0];
  note(unknown ?? '(no dialog)');
  assert.match(unknown ?? '', /can't tell/i);
  await until('the agent booted out', () => !launchctlPrint(), 60_000);
  assert.ok(!existsSync(plist), 'the plist is removed');
  step('runner frozen: the "can\'t tell" dialog asked; "Stop the runner and quit" ended it');
  console.log(`\nRESULTS ${JSON.stringify(results)}`);
} catch (e) {
  console.error(`\nMAC-REAL FAILED: ${e.stack || e}`);
  console.error(`--- main process log ---\n${mainLog}`);
  for (const f of [join(userData, 'logs', 'server.log'), join(runnerHome, 'logs', 'runner.log')]) if (existsSync(f)) console.error(`--- ${f} (last 40) ---\n${readFileSync(f, 'utf8').split('\n').slice(-40).join('\n')}`);
  process.exitCode = 1;
} finally {
  if (app) await app.close().catch(() => {});
}
