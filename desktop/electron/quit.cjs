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

/**
 * The quit decision. Every step is injected, so it is tested without Electron:
 *   listBusy()            busy sessions on This Mac now ([] when there are none or it can't tell)
 *   ask(busy)             the dialog's answer: "stop" | "keep" | "cancel"
 *   stopAll()             the runner's stopAll result ({ stopped, notStopped })
 *   progress(on)          shows or hides "Stopping sessions…"
 *   reportNotStopped(l)   tells the person which sessions didn't stop (or why stopAll failed)
 *   stopRunner()          ends This Mac's runner service
 * Resolves "quit" or "cancel".
 */
async function quitFlow({ listBusy, ask, stopAll, progress = () => {}, reportNotStopped = async () => {}, stopRunner, log = () => {} }) {
  const busy = await listBusy().catch(() => []);
  if (!busy.length) return 'quit';
  const choice = await ask(busy);
  if (choice === 'cancel') return 'cancel';
  if (choice === 'keep') return 'quit';
  progress(true);
  try {
    let notStopped = [];
    try {
      const res = await stopAll();
      notStopped = Array.isArray(res?.notStopped) ? res.notStopped : [];
    } catch (e) {
      log(`stopAll failed: ${e.message}`);
      notStopped = [{ id: '', title: "This Mac's sessions", why: `Tether couldn't confirm they stopped (${e.message}). Its runner is stopped now.` }];
    }
    progress(false);
    if (notStopped.length) await reportNotStopped(notStopped);
    progress(true);
    await stopRunner().catch((e) => log(`stopping the runner failed: ${e.message}`));
  } finally {
    progress(false);
  }
  return 'quit';
}

module.exports = { isBusy, busySessions, describeBusy, quitFlow, CHOICES, BUTTONS };
