// Desktop notifications (notices.cjs): what is shown, what isn't, and where a click goes.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Notices } = require('../electron/notices.cjs');

function setup({ supported = true, focused = false } = {}) {
  const made = [];
  class Notification extends EventEmitter {
    static isSupported = () => supported;
    constructor(o) {
      super();
      this.o = o;
      this.closed = false;
      made.push(this);
    }
    show() {
      this.shownAt = made.length;
    }
    close() {
      this.closed = true;
      this.emit('close');
    }
  }
  const opened = [];
  const notices = new Notices({ Notification, focused: () => focused, open: (r, s) => opened.push([r, s]) });
  return { notices, made, opened };
}

test('a notice is shown with its title and body; a click opens its session', () => {
  const { notices, made, opened } = setup();
  assert.equal(notices.show('runner-local', { kind: 'request', title: 'app · Claude', body: 'Claude wants to run a command.', sessionId: 'claude:a', tag: 'req-1' }), true);
  assert.deepEqual(made[0].o, { title: 'app · Claude', body: 'Claude wants to run a command.', silent: false });
  made[0].emit('click');
  assert.deepEqual(opened, [['runner-local', 'claude:a']]);
});

test('finished is quiet; a long body is cut short', () => {
  const { notices, made } = setup();
  notices.show('r', { kind: 'finished', title: 't', body: 'x'.repeat(500) });
  assert.equal(made[0].o.silent, true);
  assert.equal(made[0].o.body.length, 300);
  assert.match(made[0].o.body, /…$/);
});

test('the same tag replaces the earlier one', () => {
  const { notices, made } = setup();
  notices.show('r', { kind: 'request', title: 't', body: 'one', tag: 'end-a' });
  notices.show('r', { kind: 'finished', title: 't', body: 'two', tag: 'end-a' });
  assert.equal(made[0].closed, true);
  assert.equal(made[1].closed, false);
  // Another runner's same tag is its own.
  notices.show('other', { kind: 'finished', title: 't', body: 'three', tag: 'end-a' });
  assert.equal(made[1].closed, false);
});

test('not shown: the window is in front on that session, notifications unsupported, or nothing to say', () => {
  const front = setup({ focused: true });
  assert.equal(front.notices.show('r', { kind: 'finished', title: 't', body: 'b', sessionId: 's', viewed: true }), false);
  // In front but looking elsewhere: shown.
  assert.equal(front.notices.show('r', { kind: 'finished', title: 't', body: 'b', sessionId: 's' }), true);
  // Looked at, but the window is behind: shown.
  assert.equal(setup().notices.show('r', { kind: 'finished', title: 't', body: 'b', viewed: true }), true);
  assert.equal(setup({ supported: false }).notices.show('r', { kind: 'finished', title: 't', body: 'b' }), false);
  assert.equal(setup().notices.show('r', { kind: 'finished', title: 't' }), false);
});
