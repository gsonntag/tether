// Every call through the preload's bridge must come from the app's own window, its main frame,
// showing the app's own origin (after Railyard's electron/bridge-guard.cjs).

function assertAppFrame(event, window, origin) {
  const frame = event.senderFrame;
  if (!window || window.isDestroyed() || event.sender !== window.webContents || !frame || frame !== event.sender.mainFrame) reject();
  let url;
  try {
    url = new URL(frame.url);
  } catch {
    reject();
  }
  if (url.origin !== origin || url.username || url.password) reject();
}

function reject() {
  throw new Error('This request is not available to this window.');
}

/**
 * The arguments a bridge call sent, checked against its types: 'string' (≤ 4096 characters),
 * 'string?' (or undefined/null), 'boolean', 'int' (a safe integer), 'string[]' (≤ 16 strings). No
 * more arguments than types.
 */
function checkArgs(args, types) {
  if (!Array.isArray(args) || args.length > types.length) throw new Error('Invalid request.');
  types.forEach((type, i) => {
    const v = args[i];
    const str = (x) => typeof x === 'string' && x.length <= 4096;
    const ok =
      type === 'string' ? str(v)
      : type === 'string?' ? v === undefined || v === null || str(v)
      : type === 'boolean' ? typeof v === 'boolean'
      : type === 'int' ? Number.isSafeInteger(v)
      : type === 'string[]' ? Array.isArray(v) && v.length <= 16 && v.every(str)
      : false;
    if (!ok) throw new Error('Invalid request.');
  });
}

module.exports = { assertAppFrame, checkArgs };
