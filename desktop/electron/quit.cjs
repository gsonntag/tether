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
 *   stopAll()             the runner's stopAll result ({ stopped, notStopped, cancelled? }); it
 *                         throws when the runner can't be reached
 *   progress(on)          shows or hides "Stopping sessions…"
 *   reportNotStopped(l)   tells the person which sessions didn't stop (or why stopAll failed)
 *   reportCancelled(l)    stopAll was cut short by a resumeAll: nothing more was stopped
 *   stopRunner()          ends This Mac's runner service; throws when it couldn't
 *   askStopFailed(err)    the runner couldn't be stopped: "quit" (anyway) | "cancel"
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
    try {
      const res = await d.stopAll();
      notStopped = Array.isArray(res?.notStopped) ? res.notStopped : [];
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
      notStopped = [{ id: '', title: "This Mac's sessions", why: `Tether couldn't confirm they stopped (${e.message}). Its runner is stopped next.` }];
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
  } finally {
    progress(false);
  }
  return 'quit';
}

module.exports = { isBusy, busySessions, describeBusy, quitFlow, CHOICES, BUTTONS, UNKNOWN_BUTTONS };
