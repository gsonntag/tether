// Quitting (docs/notes/desktop-plan.md, PR 3). If any session on This Mac is working, or has queued
// or scheduled messages that aren't already held, ask:
//   "Sessions are still running on This Mac."
//   Stop sessions and quit | Keep running in background | Cancel
// Stop: stopAll, with progress; report the sessions that didn't stop; stop the runner's service; quit.
// Keep running: quit the app only (the runner keeps working; reopening catches up from it).
// Remote hosts are never stopped by quitting. Nothing to ask: quit the app only.

/** Whether a session (SessionSummary) would still do something if the app quit now. */
function isBusy(s) {
  if (!s) return false;
  if (s.status === 'running') return true;
  if ((s.backgroundSubagents ?? 0) > 0) return true;
  if (s.watching) return true;
  // Queued or scheduled messages count unless the queue is already held (after Stop, a failure,
  // a restart): held ones wait for the person anyway.
  if (!s.queuePaused && ((s.queued ?? 0) > 0 || typeof s.scheduledAt === 'number')) return true;
  return false;
}

const busySessions = (sessions) => sessions.filter(isBusy);

/** What the dialog says about the busy sessions: up to `max` titles. */
function describeBusy(busy, max = 6) {
  const name = (s) => s.title || s.projectPath?.split('/').filter(Boolean).pop() || s.id;
  const lines = busy.slice(0, max).map((s) => `• ${name(s)}${s.status === 'running' ? '' : (s.queued ?? 0) > 0 ? ' (queued messages)' : typeof s.scheduledAt === 'number' ? ' (a scheduled message)' : ''}`);
  if (busy.length > max) lines.push(`and ${busy.length - max} more`);
  return lines.join('\n');
}

/**
 * What runs on This Mac, for the quit dialog: the runner's own list, fetched now. Without it (the
 * runner isn't connected, or the list didn't come) it is unknown, unless the runner's service is
 * positively known not to be running (then there is nothing to stop).
 *   client: { runner(), refreshSessions(ms) }   status(): RunnerService.status()
 */
async function busyState({ client, status }) {
  if (client?.runner()) {
    try {
      return { known: true, busy: busySessions(await client.refreshSessions(5000)) };
    } catch (e) {
      return { known: false, why: `its session list didn't come (${e.message})` };
    }
  }
  let st;
  try {
    st = await status();
  } catch (e) {
    st = { running: false, unknown: e.message };
  }
  if (st.unknown) return { known: false, why: `its runner isn't connected, and its service couldn't be checked (${st.unknown})` };
  if (!st.running && !st.loaded) return { known: true, busy: [] };
  return { known: false, why: "its runner is running but isn't connected to Tether" };
}

/**
 * The quit dialog's line for a Mac on the web app (mac-web.cjs): stopping its runner takes it offline
 * there too. Empty when it isn't on the web app.
 */
function webNote(onWeb, { stopLabel = 'Stop', computer = 'This Mac' } = {}) {
  return onWeb ? `\n\n${stopLabel}: ${computer} goes offline in the web app until you open Tether again. Kept running, it stays there.` : '';
}

const CHOICES = ['stop', 'keep', 'cancel'];
const BUTTONS = ['Stop sessions and quit', 'Keep running in background', 'Cancel'];
/** When Tether can't tell what runs on This Mac (its runner isn't connected, or the list didn't come). */
const UNKNOWN_BUTTONS = ['Stop the runner and quit', 'Keep running in background', 'Cancel'];

/**
 * The quit decision. Every step is injected, so it is tested without Electron:
 *   listBusy()            { known: true, busy } (busy sessions on This Mac now, [] for none), or
 *                         { known: false, why }: the list couldn't be had or checked. Only a runner
 *                         positively known not to run may say { known: true, busy: [] } without a list.
 *   ask(busy)             the dialog's answer: "stop" | "keep" | "cancel"
 *   askUnknown(why)       the same, when it can't tell
 *   stopAll({ quick })    the runner's stopAll result ({ stopped, notStopped, cancelled? }); it
 *                         throws when the runner can't be reached. `quick` when the list just
 *                         failed (a runner that didn't answer it gets little time to answer this)
 *   progress(on)          shows or hides "Stopping sessions…"
 *   reportNotStopped(l)   tells the person which sessions didn't stop (or why stopAll failed)
 *   reportCancelled(l)    stopAll was cut short by a resumeAll: nothing more was stopped
 *   stopRunner()          ends This Mac's runner service; throws when it couldn't
 *   askStopFailed(err)    the runner couldn't be stopped: "quit" (anyway) | "cancel"
 *   killTerminals()       ends the desktop runner's own tmux server (its TUIs and shells); called
 *                         once the runner is stopped when stopAll didn't confirm every session
 *                         stopped. Throws when it couldn't.
 *   reportTerminals(err)  tells the person terminals on This Mac may keep running
 * Resolves "quit" or "cancel" (back to the window).
 */
async function quitFlow(d) {
  const log = d.log ?? (() => {});
  const progress = d.progress ?? (() => {});
  let state;
  try {
    state = await d.listBusy();
  } catch (e) {
    state = { known: false, why: e.message };
  }
  if (!state || typeof state.known !== 'boolean') state = { known: false, why: 'no answer' };
  if (state.known && !state.busy.length) return 'quit';
  const choice = state.known ? await d.ask(state.busy) : await d.askUnknown(state.why);
  if (choice === 'cancel') return 'cancel';
  if (choice === 'keep') return 'quit';
  progress(true);
  try {
    let notStopped = [];
    let confirmed = false;
    try {
      const res = await d.stopAll({ quick: !state.known });
      notStopped = Array.isArray(res?.notStopped) ? res.notStopped : [];
      confirmed = Array.isArray(res?.notStopped) && !notStopped.length && !res.cancelled;
      if (res?.cancelled === 'resumed') {
        // Someone resumed This Mac's runner while it was stopping: what it hadn't stopped still
        // runs. Not a Stop: back to the window, the runner left as it is.
        log('stopAll was cancelled by a resumeAll');
        progress(false);
        await (d.reportCancelled ?? (async () => {}))(notStopped);
        return 'cancel';
      }
    } catch (e) {
      log(`stopAll failed: ${e.message}`);
      notStopped = [{ id: '', title: 'Local sessions', why: `Tether couldn't confirm they stopped (${e.message}). Its runner is stopped next.` }];
    }
    progress(false);
    if (notStopped.length) await d.reportNotStopped(notStopped);
    progress(true);
    try {
      await d.stopRunner();
    } catch (e) {
      log(`stopping the runner failed: ${e.message}`);
      progress(false);
      return (await d.askStopFailed(e)) === 'quit' ? 'quit' : 'cancel';
    }
    // Not every session confirmed stopped: what still runs in the runner's own tmux (TUIs, shells)
    // is ended with it. When that fails, the person is told terminals may keep running.
    if (!confirmed && d.killTerminals) {
      try {
        await d.killTerminals();
      } catch (e) {
        log(`ending the runner's terminals failed: ${e.message}`);
        progress(false);
        await (d.reportTerminals ?? (async () => {}))(e);
      }
    }
  } finally {
    progress(false);
  }
  return 'quit';
}

module.exports = { isBusy, busySessions, busyState, describeBusy, quitFlow, webNote, CHOICES, BUTTONS, UNKNOWN_BUTTONS };
