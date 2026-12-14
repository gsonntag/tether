// Window security (electron/security.cjs, bridge-guard.cjs) without Electron: the decisions, and
// the guard wired to a stand-in for webContents.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const { appOrigin, contentPolicy, isAppUrl, navigationDecision, permissionAllowed, guardContents, withPolicy, webPreferences, secureSession } = require('../electron/security.cjs');
const { assertAppFrame } = require('../electron/bridge-guard.cjs');
const { which } = require('../electron/runtime.cjs');

const O = appOrigin(18999);

test('the CSP is the plan\'s, with this port', () => {
  assert.equal(contentPolicy(18999), "default-src 'self'; script-src 'self'; style-src-elem 'self' 'unsafe-inline'; style-src-attr 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self' ws://127.0.0.1:18999; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
});

test('the CSP is the same as the server sends in local mode (server/src/local.ts localCsp)', { skip: !which('bun', process.env.PATH) && 'no bun' }, () => {
  const local = join(__dirname, '..', '..', 'server', 'src', 'local.ts');
  const out = execFileSync('bun', ['-e', `import { localCsp } from ${JSON.stringify(local)}; console.log(localCsp(18999))`], { encoding: 'utf8' }).trim();
  assert.equal(out, contentPolicy(18999));
});

test('app URLs: exactly the origin, no credentials', () => {
  assert.ok(isAppUrl(`${O}/`, O));
  assert.ok(isAppUrl(`${O}/#/s/runner-local/x`, O));
  for (const u of ['http://localhost:18999/', 'http://127.0.0.1:18998/', 'https://127.0.0.1:18999/', `http://user:pw@127.0.0.1:18999/`, 'file:///etc/passwd', 'not a url', 'http://127.0.0.1.evil.example:18999/']) assert.equal(isAppUrl(u, O), false, u);
});

test('navigations: inside the app allowed; web links go outside; anything else refused', () => {
  assert.equal(navigationDecision(`${O}/settings`, O), 'allow');
  assert.equal(navigationDecision('https://github.com/x/y/pull/1', O), 'external');
  assert.equal(navigationDecision('http://example.com/', O), 'external');
  assert.equal(navigationDecision('mailto:a@b.c', O), 'external');
  for (const u of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi', 'tether://x', 'chrome://settings', 'about:blank']) assert.equal(navigationDecision(u, O), 'refuse', u);
});

test('permissions: only clipboard writes and notifications, only for the app', () => {
  assert.ok(permissionAllowed('clipboard-sanitized-write', `${O}/`, O));
  assert.ok(permissionAllowed('notifications', O, O));
  for (const p of ['clipboard-read', 'media', 'geolocation', 'midi', 'midiSysex', 'openExternal', 'fullscreen', 'pointerLock', 'display-capture', 'hid', 'serial', 'usb', 'fileSystem', 'unknown']) assert.equal(permissionAllowed(p, O, O), false, p);
  assert.equal(permissionAllowed('notifications', 'https://example.com', O), false);
  assert.equal(permissionAllowed('notifications', undefined, O), false);
});

test('the session: permission handlers and the CSP on the local server\'s answers', () => {
  const calls = {};
  const ses = {
    setPermissionRequestHandler: (f) => (calls.request = f),
    setPermissionCheckHandler: (f) => (calls.check = f),
    webRequest: { onHeadersReceived: (filter, f) => Object.assign(calls, { filter, headers: f }) },
  };
  secureSession(ses, 18999);
  assert.deepEqual(calls.filter, { urls: [`${O}/*`] });
  const answers = [];
  calls.request(null, 'media', (ok) => answers.push(ok), { requestingUrl: `${O}/` });
  calls.request(null, 'notifications', (ok) => answers.push(ok), { requestingUrl: `${O}/` });
  calls.request(null, 'clipboard-sanitized-write', (ok) => answers.push(ok), { requestingUrl: 'https://evil.example/' });
  assert.deepEqual(answers, [false, true, false]);
  assert.equal(calls.check(null, 'geolocation', O), false);
  assert.equal(calls.check(null, 'clipboard-sanitized-write', O), true);
  let got;
  calls.headers({ responseHeaders: { 'content-security-policy': ["default-src *"], 'Content-Type': ['text/html'] } }, (r) => (got = r));
  assert.deepEqual(got.responseHeaders, { 'Content-Type': ['text/html'], 'Content-Security-Policy': [contentPolicy(18999)] });
  assert.deepEqual(withPolicy(undefined, 'x'), { 'Content-Security-Policy': ['x'] });
});

test('web preferences: sandbox, isolation, no Node, no webviews', () => {
  const w = webPreferences({ preload: '/p.cjs', partition: 'persist:tether' });
  assert.equal(w.sandbox, true);
  assert.equal(w.contextIsolation, true);
  assert.equal(w.nodeIntegration, false);
  assert.equal(w.nodeIntegrationInSubFrames, false);
  assert.equal(w.webviewTag, false);
  assert.equal(w.webSecurity, true);
});

function fakeContents() {
  const c = new EventEmitter();
  c.setWindowOpenHandler = (f) => (c.openHandler = f);
  return c;
}
const ev = (url, extra = {}) => {
  const e = { url, prevented: false, ...extra };
  e.preventDefault = () => (e.prevented = true);
  return e;
};

test('the guard: navigation, redirects, frames, webviews and new windows', () => {
  const c = fakeContents();
  const opened = [];
  guardContents(c, O, (u) => opened.push(u));
  const inApp = ev(`${O}/#/settings`);
  c.emit('will-navigate', inApp);
  assert.equal(inApp.prevented, false);
  const away = ev('https://example.com/');
  c.emit('will-navigate', away);
  assert.equal(away.prevented, true);
  const file = ev('file:///etc/passwd');
  c.emit('will-navigate', file);
  assert.equal(file.prevented, true);
  assert.deepEqual(opened, ['https://example.com/']);
  const redirect = ev('https://example.com/r');
  c.emit('will-redirect', redirect);
  assert.equal(redirect.prevented, true);
  const frame = ev('https://example.com/f', { isMainFrame: false });
  c.emit('will-frame-navigate', frame);
  assert.equal(frame.prevented, true);
  const ownFrame = ev(`${O}/x`, { isMainFrame: false });
  c.emit('will-frame-navigate', ownFrame);
  assert.equal(ownFrame.prevented, false);
  const webview = ev('');
  c.emit('will-attach-webview', webview);
  assert.equal(webview.prevented, true);
  assert.deepEqual(c.openHandler({ url: 'https://github.com/pr/1' }), { action: 'deny' });
  assert.deepEqual(c.openHandler({ url: `${O}/other` }), { action: 'deny' });
  assert.deepEqual(c.openHandler({ url: 'file:///x' }), { action: 'deny' });
  assert.deepEqual(opened, ['https://example.com/', 'https://github.com/pr/1']);
});

test('the bridge answers only the app window\'s main frame on the app origin', () => {
  const mainFrame = { url: `${O}/#/s/a/b` };
  const contents = { mainFrame };
  const win = { webContents: contents, isDestroyed: () => false };
  assert.doesNotThrow(() => assertAppFrame({ sender: contents, senderFrame: mainFrame }, win, O));
  assert.throws(() => assertAppFrame({ sender: contents, senderFrame: { url: `${O}/` } }, win, O), /not available/);
  assert.throws(() => assertAppFrame({ sender: { mainFrame: { url: `${O}/` } }, senderFrame: mainFrame }, win, O), /not available/);
  const foreign = { url: 'https://example.com/' };
  assert.throws(() => assertAppFrame({ sender: { mainFrame: foreign }, senderFrame: foreign }, { webContents: { mainFrame: foreign }, isDestroyed: () => false }, O), /not available/);
  assert.throws(() => assertAppFrame({ sender: contents, senderFrame: mainFrame }, undefined, O), /not available/);
});
