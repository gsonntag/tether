// Small pieces of the app's lifecycle, kept apart from Electron so they can be tested.

/**
 * `window-all-closed`: on macOS the app stays (the Dock icon and the menu bar; `activate` opens the
 * window again), elsewhere closing the last window quits, through the quit dialog.
 */
const quitsWhenAllClosed = (platform) => platform !== 'darwin';

/**
 * A message box with the window as its parent when there is one, and without when it's gone (the
 * window closed on macOS, or not open yet): never a destroyed window.
 *   dialog: Electron's dialog   win: () => BrowserWindow | undefined
 */
function messageBox(dialog, win, options) {
  const parent = win?.();
  return parent && !parent.isDestroyed() ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
}

/**
 * The window's renderer crashed: reload it, at most `max` times in `windowMs`; after that, say so
 * instead of reloading forever. Returns "reload" or "give-up".
 */
function crashLimiter({ max = 3, windowMs = 60_000, now = Date.now } = {}) {
  const at = [];
  return () => {
    const t = now();
    while (at.length && t - at[0] > windowMs) at.shift();
    at.push(t);
    return at.length > max ? 'give-up' : 'reload';
  };
}

/** Whether the app should call resumeAll when This Mac's runner first connects in a launch. */
const shouldResume = (info) => !!info && info.stopAll === true && info.paused === 'stopped';

module.exports = { quitsWhenAllClosed, messageBox, crashLimiter, shouldResume };
