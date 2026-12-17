// The quit dialog's decisions (electron/quit.cjs).

const test = require('node:test');
const assert = require('node:assert/strict');
const { isBusy, busySessions, busyState, describeBusy, quitFlow, webNote, BUTTONS, CHOICES, UNKNOWN_BUTTONS } = require('../electron/quit.cjs');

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
  assert.deepEqual(UNKNOWN_BUTTONS, ['Stop the runner and quit', 'Keep running in background', 'Cancel']);
  const text = describeBusy([s({ title: 'Fix it', status: 'running' }), s({ title: '', queued: 3 }), s({ title: 'Later', scheduledAt: 5 })]);
  assert.equal(text, '• Fix it\n• proj (queued messages)\n• Later (a scheduled message)');
  assert.match(describeBusy(Array.from({ length: 9 }, (_, i) => s({ title: `S${i}`, status: 'running' }))), /and 3 more$/);
});

test('a Mac on the web app: stopping its runner takes it offline there, said on the stop choice', () => {
  assert.equal(webNote(false), '');
  assert.equal(webNote(undefined), '');
  assert.equal(webNote(true, { stopLabel: 'Stop the runner', computer: 'This Mac' }), '\n\nStop the runner: This Mac goes offline in the web app until you open Tether again. Kept running, it stays there.');
  assert.match(webNote(true, { stopLabel: 'Stop sessions' }), /^\n\nStop sessions: This Mac goes offline in the web app/);
});

function deps(o = {}) {
  const calls = [];
  const stopAllOpts = [];
  return {
    calls,
    stopAllOpts,
    d: {
      listBusy: async () => (calls.push('list'), o.state ?? { known: true, busy: o.busy ?? [] }),
      ask: async (busy) => (calls.push(`ask:${busy.length}`), o.answer ?? 'cancel'),
      askUnknown: async (why) => (calls.push(`askUnknown:${why}`), o.answer ?? 'cancel'),
      stopAll: async (opts) => {
        calls.push('stopAll');
        stopAllOpts.push(opts);
        if (o.stopAllError) throw new Error(o.stopAllError);
        return o.stopResult ?? { stopped: [], notStopped: [] };
      },
      progress: (on) => calls.push(`progress:${on}`),
      reportNotStopped: async (l) => calls.push(`report:${l.map((x) => x.title).join(',')}`),
      reportCancelled: async (l) => calls.push(`cancelled:${l.map((x) => x.title).join(',')}`),
      stopRunner: async () => {
        calls.push('stopRunner');
        if (o.stopRunnerError) throw new Error(o.stopRunnerError);
      },
      askStopFailed: async (e) => (calls.push(`stopFailed:${e.message}`), o.afterFail ?? 'cancel'),
      killTerminals: async () => {
        calls.push('killTerminals');
        if (o.killError) throw new Error(o.killError);
      },
      reportTerminals: async (e) => calls.push(`terminals:${e.message}`),
    },
  };
}

const running = [s({ status: 'running' })];

test('nothing busy, and that is known: quit at once, no question', async () => {
  const { d, calls } = deps();
  assert.equal(await quitFlow(d), 'quit');
  assert.deepEqual(calls, ['list']);
});

test('unknown (runner not connected, list failed): it asks, never quits silently', async () => {
  for (const answer of ['cancel', 'keep']) {
    const { d, calls } = deps({ state: { known: false, why: "its runner isn't connected" }, answer });
    assert.equal(await quitFlow(d), answer === 'keep' ? 'quit' : 'cancel');
    assert.deepEqual(calls, ['list', "askUnknown:its runner isn't connected"]);
  }
  // listBusy throwing, or answering nothing usable, is unknown too.
  const { d, calls } = deps();
  d.listBusy = async () => {
    throw new Error('offline');
  };
  assert.equal(await quitFlow(d), 'cancel');
  assert.deepEqual(calls, ['askUnknown:offline']);
  const x = deps();
  x.d.listBusy = async () => undefined;
  assert.equal(await quitFlow(x.d), 'cancel');
  assert.deepEqual(x.calls, ['askUnknown:no answer']);
});

test('unknown, then "Stop the runner and quit": stopAll is tried, its failure said, the runner stopped', async () => {
  const { d, calls, stopAllOpts } = deps({ state: { known: false, why: 'x' }, answer: 'stop', stopAllError: 'Not connected to the local server.' });
  assert.equal(await quitFlow(d), 'quit');
  assert.deepEqual(calls.filter((c) => !c.startsWith('progress')), ['list', 'askUnknown:x', 'stopAll', 'report:Local sessions', 'stopRunner', 'killTerminals']);
  // The runner didn't answer the list: it isn't waited on long for stopAll either.
  assert.deepEqual(stopAllOpts, [{ quick: true }]);
});

test('Cancel: nothing happens', async () => {
  const { d, calls } = deps({ busy: running, answer: 'cancel' });
  assert.equal(await quitFlow(d), 'cancel');
  assert.deepEqual(calls, ['list', 'ask:1']);
});

test('Keep running: quit the app only', async () => {
  const { d, calls } = deps({ busy: running, answer: 'keep' });
  assert.equal(await quitFlow(d), 'quit');
  assert.deepEqual(calls, ['list', 'ask:1']);
});

test('Stop: stopAll with progress, then the runner stops', async () => {
  const { d, calls, stopAllOpts } = deps({ busy: running, answer: 'stop' });
  assert.equal(await quitFlow(d), 'quit');
  assert.deepEqual(calls, ['list', 'ask:1', 'progress:true', 'stopAll', 'progress:false', 'progress:true', 'stopRunner', 'progress:false']);
  assert.deepEqual(stopAllOpts, [{ quick: false }]);
});

test('Stop: sessions that didn\'t stop are reported before the runner stops', async () => {
  const { d, calls } = deps({ busy: running, answer: 'stop', stopResult: { stopped: [], notStopped: [{ id: 'x', title: 'Stuck', why: "didn't answer the interrupt" }] } });
  assert.equal(await quitFlow(d), 'quit');
  assert.deepEqual(calls, ['list', 'ask:1', 'progress:true', 'stopAll', 'progress:false', 'report:Stuck', 'progress:true', 'stopRunner', 'killTerminals', 'progress:false']);
});

test('Stop: stopAll fails (runner gone, timeout): said, and the runner is stopped anyway', async () => {
  const { d, calls } = deps({ busy: running, answer: 'stop', stopAllError: "stopAll didn't answer in time." });
  assert.equal(await quitFlow(d), 'quit');
  assert.ok(calls.includes('stopRunner'));
  assert.ok(calls.some((c) => c.startsWith('report:')));
});

test('Stop cut short by a resumeAll (cancelled: "resumed"): said, the runner left alone, back to the window', async () => {
  const { d, calls } = deps({ busy: running, answer: 'stop', stopResult: { stopped: [], notStopped: [{ id: 'x', title: 'Busy one', why: "resumeAll came first; it wasn't stopped" }], cancelled: 'resumed' } });
  assert.equal(await quitFlow(d), 'cancel');
  assert.ok(calls.includes('cancelled:Busy one'));
  assert.ok(!calls.includes('stopRunner'));
  assert.ok(!calls.some((c) => c.startsWith('report:')));
  assert.equal(calls.at(-1), 'progress:false');
});

test('Stop: the runner can\'t be stopped: said, and the person chooses (back to the window by default)', async () => {
  const a = deps({ busy: running, answer: 'stop', stopRunnerError: 'the launchd agent dev.tether.desktop.runner is still loaded' });
  assert.equal(await quitFlow(a.d), 'cancel');
  assert.ok(a.calls.includes('stopFailed:the launchd agent dev.tether.desktop.runner is still loaded'));
  const b = deps({ busy: running, answer: 'stop', stopRunnerError: 'x', afterFail: 'quit' });
  assert.equal(await quitFlow(b.d), 'quit');
});

test('the runner\'s terminals are ended only when stopAll didn\'t confirm, and only after the runner stopped', async () => {
  // Confirmed (every session stopped): its tmux (shells the person opened) is left.
  const ok = deps({ busy: running, answer: 'stop' });
  await quitFlow(ok.d);
  assert.ok(!ok.calls.includes('killTerminals'));
  // stopAll failed: ended, after stopRunner.
  const failed = deps({ busy: running, answer: 'stop', stopAllError: 'timeout' });
  await quitFlow(failed.d);
  assert.ok(failed.calls.indexOf('killTerminals') > failed.calls.indexOf('stopRunner'));
  // The runner couldn't be stopped: its terminals aren't touched.
  const stuck = deps({ busy: running, answer: 'stop', stopAllError: 'timeout', stopRunnerError: 'still loaded' });
  await quitFlow(stuck.d);
  assert.ok(!stuck.calls.includes('killTerminals'));
  // Ending them failed: the person is told terminals may keep running, and it quits.
  const kf = deps({ busy: running, answer: 'stop', stopAllError: 'timeout', killError: 'tmux kill-server failed: x' });
  assert.equal(await quitFlow(kf.d), 'quit');
  assert.ok(kf.calls.includes('terminals:tmux kill-server failed: x'));
  // Cancelled by a resume: nothing ended.
  const c = deps({ busy: running, answer: 'stop', stopResult: { stopped: [], notStopped: [], cancelled: 'resumed' } });
  await quitFlow(c.d);
  assert.ok(!c.calls.includes('killTerminals') && !c.calls.includes('stopRunner'));
});

test('busyState: the list when connected; unknown when it fails; known-empty only when the service is known not to run', async () => {
  const connected = (list) => ({ runner: () => ({ id: 'runner-local' }), refreshSessions: async () => (Array.isArray(list) ? list : Promise.reject(list)) });
  const noStatus = async () => {
    throw new Error('status must not be asked');
  };
  assert.deepEqual(await busyState({ client: connected([s({ id: 'a', status: 'running' }), s({ id: 'b' })]), status: noStatus }), { known: true, busy: [s({ id: 'a', status: 'running' })] });
  assert.deepEqual(await busyState({ client: connected([]), status: noStatus }), { known: true, busy: [] });
  assert.deepEqual(await busyState({ client: connected(new Error('listSessions didn\'t answer in time.')), status: noStatus }), { known: false, why: "its session list didn't come (listSessions didn't answer in time.)" });
  const offline = { runner: () => undefined };
  assert.deepEqual(await busyState({ client: offline, status: async () => ({ running: false }) }), { known: true, busy: [] });
  assert.deepEqual(await busyState({ client: undefined, status: async () => ({ running: false }) }), { known: true, busy: [] });
  assert.deepEqual(await busyState({ client: offline, status: async () => ({ running: true, pid: 5 }) }), { known: false, why: "its runner is running but isn't connected to Tether" });
  assert.deepEqual(await busyState({ client: offline, status: async () => ({ running: false, loaded: true }) }), { known: false, why: "its runner is running but isn't connected to Tether" });
  assert.deepEqual(await busyState({ client: offline, status: async () => ({ running: false, unknown: 'launchctl print failed: x' }) }), { known: false, why: "its runner isn't connected, and its service couldn't be checked (launchctl print failed: x)" });
  assert.equal((await busyState({ client: offline, status: async () => { throw new Error('boom'); } })).known, false);
});
