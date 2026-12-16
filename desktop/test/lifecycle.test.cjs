// electron/lifecycle.cjs: closing the last window, parentless message boxes, crash reloads, resume.

const test = require('node:test');
const assert = require('node:assert/strict');
const { quitsWhenAllClosed, messageBox, crashLimiter, shouldResume } = require('../electron/lifecycle.cjs');

test('closing the last window quits except on macOS', () => {
  assert.equal(quitsWhenAllClosed('darwin'), false);
  assert.equal(quitsWhenAllClosed('linux'), true);
  assert.equal(quitsWhenAllClosed('win32'), true);
});

test('message boxes: over the window when there is one, on their own when it is closed or destroyed', async () => {
  const calls = [];
  const dialog = { showMessageBox: async (...a) => (calls.push(a), { response: 0 }) };
  const win = { isDestroyed: () => false };
  await messageBox(dialog, () => win, { message: 'a' });
  await messageBox(dialog, () => undefined, { message: 'b' });
  await messageBox(dialog, () => ({ isDestroyed: () => true }), { message: 'c' });
  await messageBox(dialog, undefined, { message: 'd' });
  assert.deepEqual(calls, [[win, { message: 'a' }], [{ message: 'b' }], [{ message: 'c' }], [{ message: 'd' }]]);
});

test('a crashing page is reloaded at most 3 times a minute', () => {
  let t = 0;
  const crashed = crashLimiter({ now: () => t });
  assert.deepEqual([crashed(), crashed(), crashed()], ['reload', 'reload', 'reload']);
  t = 30_000;
  assert.equal(crashed(), 'give-up');
  t = 200_000;
  assert.equal(crashed(), 'reload', 'a minute later it may reload again');
});

test('resumeAll at launch only for a runner paused by "Stop sessions and quit"', () => {
  assert.equal(shouldResume({ stopAll: true, paused: 'stopped' }), true);
  assert.equal(shouldResume({ stopAll: true }), false);
  assert.equal(shouldResume({ paused: 'stopped' }), false);
  assert.equal(shouldResume(undefined), false);
});
