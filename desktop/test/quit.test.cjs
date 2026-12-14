// The quit dialog's decisions (electron/quit.cjs).

const test = require('node:test');
const assert = require('node:assert/strict');
const { isBusy, busySessions, describeBusy, quitFlow, BUTTONS, CHOICES } = require('../electron/quit.cjs');

const s = (o) => ({ id: 'claude:x', title: 'A session', status: 'idle', projectPath: '/p/proj', ...o });

test('busy: working, background work, waiting to be woken, or queued/scheduled messages not already held', () => {
  assert.equal(isBusy(s({ status: 'running' })), true);
  assert.equal(isBusy(s({ backgroundSubagents: 2 })), true);
  assert.equal(isBusy(s({ watching: { count: 1 } })), true);
  assert.equal(isBusy(s({ queued: 1 })), true);
  assert.equal(isBusy(s({ scheduledAt: Date.now() + 60_000 })), true);
  assert.equal(isBusy(s({ queued: 2, queuePaused: true })), false);
  assert.equal(isBusy(s({ scheduledAt: 1, queuePaused: true })), false);
  assert.equal(isBusy(s({ status: 'waiting' })), false);
  assert.equal(isBusy(s({})), false);
  assert.equal(isBusy(undefined), false);
  assert.deepEqual(busySessions([s({ id: 'a' }), s({ id: 'b', status: 'running' })]).map((x) => x.id), ['b']);
});

test('the dialog\'s list and buttons', () => {
  assert.deepEqual(BUTTONS, ['Stop sessions and quit', 'Keep running in background', 'Cancel']);
  assert.deepEqual(CHOICES, ['stop', 'keep', 'cancel']);
  const text = describeBusy([s({ title: 'Fix it', status: 'running' }), s({ title: '', queued: 3 }), s({ title: 'Later', scheduledAt: 5 })]);
  assert.equal(text, '• Fix it\n• proj (queued messages)\n• Later (a scheduled message)');
  assert.match(describeBusy(Array.from({ length: 9 }, (_, i) => s({ title: `S${i}`, status: 'running' }))), /and 3 more$/);
});

function deps(o = {}) {
  const calls = [];
  return {
    calls,
    d: {
      listBusy: async () => (calls.push('list'), o.busy ?? []),
      ask: async (busy) => (calls.push(`ask:${busy.length}`), o.answer ?? 'cancel'),
      stopAll: async () => {
        calls.push('stopAll');
        if (o.stopAllError) throw new Error(o.stopAllError);
        return o.stopResult ?? { stopped: [], notStopped: [] };
      },
      progress: (on) => calls.push(`progress:${on}`),
      reportNotStopped: async (l) => calls.push(`report:${l.map((x) => x.title).join(',')}`),
      stopRunner: async () => calls.push('stopRunner'),
    },
  };
}

test('nothing busy: quit at once, no question', async () => {
  const { d, calls } = deps();
  assert.equal(await quitFlow(d), 'quit');
  assert.deepEqual(calls, ['list']);
});

test('the list can\'t be read: quit (the runner keeps running)', async () => {
  const { d, calls } = deps();
  d.listBusy = async () => {
    throw new Error('offline');
  };
  assert.equal(await quitFlow(d), 'quit');
  assert.deepEqual(calls, []);
});

test('Cancel: nothing happens', async () => {
  const { d, calls } = deps({ busy: [s({ status: 'running' })], answer: 'cancel' });
  assert.equal(await quitFlow(d), 'cancel');
  assert.deepEqual(calls, ['list', 'ask:1']);
});

test('Keep running: quit the app only', async () => {
  const { d, calls } = deps({ busy: [s({ status: 'running' })], answer: 'keep' });
  assert.equal(await quitFlow(d), 'quit');
  assert.deepEqual(calls, ['list', 'ask:1']);
});

test('Stop: stopAll with progress, then the runner stops', async () => {
  const { d, calls } = deps({ busy: [s({ status: 'running' })], answer: 'stop' });
  assert.equal(await quitFlow(d), 'quit');
  assert.deepEqual(calls, ['list', 'ask:1', 'progress:true', 'stopAll', 'progress:false', 'progress:true', 'stopRunner', 'progress:false']);
});

test('Stop: sessions that didn\'t stop are reported before the runner stops', async () => {
  const { d, calls } = deps({ busy: [s({ status: 'running' })], answer: 'stop', stopResult: { stopped: [], notStopped: [{ id: 'x', title: 'Stuck', why: 'still busy after 15 s' }] } });
  assert.equal(await quitFlow(d), 'quit');
  assert.deepEqual(calls, ['list', 'ask:1', 'progress:true', 'stopAll', 'progress:false', 'report:Stuck', 'progress:true', 'stopRunner', 'progress:false']);
});

test('Stop: stopAll fails (runner gone, timeout): said, and the runner is stopped anyway', async () => {
  const { d, calls } = deps({ busy: [s({ status: 'running' })], answer: 'stop', stopAllError: "stopAll didn't answer in time." });
  assert.equal(await quitFlow(d), 'quit');
  assert.ok(calls.includes('stopRunner'));
  assert.ok(calls.some((c) => c.startsWith('report:')));
});
