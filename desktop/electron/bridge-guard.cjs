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

module.exports = { assertAppFrame };
