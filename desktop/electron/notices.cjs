// Desktop notifications (the desktop app's in place of texting and Web Push): a runner's notice
// (shared/protocol.ts AppNotice: a session needs you, finished, failed, or an agent's note for you)
// comes through the local server, and the system shows it. Not while the window is in front and
// looking at that session. Clicking one opens Tether on that session.

const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};

class Notices {
  /**
   * Notification: Electron's. focused(): the window is in front. open(runnerId, sessionId?): shows
   * the window, on that session.
   */
  constructor({ Notification, focused, open, log = () => {} }) {
    this.o = { Notification, focused, open, log };
    /** shown ones, so their clicks still work (and one with the same tag replaces it) */
    this.shown = new Map();
    this.seq = 0;
  }

  /** Shows `n` from runner `runnerId`; false when it isn't shown. */
  show(runnerId, n) {
    const { Notification } = this.o;
    if (!n || typeof n.title !== 'string' || typeof n.body !== 'string') return false;
    if (!Notification.isSupported()) return false;
    // In front and looking at that session: it's on screen already.
    if (n.viewed && this.o.focused()) return false;
    const key = n.tag ? `${runnerId}\n${n.tag}` : `#${++this.seq}`;
    this.shown.get(key)?.close();
    const note = new Notification({ title: clip(n.title, 120), body: clip(n.body, 300), silent: n.kind === 'finished' });
    note.on('click', () => this.o.open(runnerId, typeof n.sessionId === 'string' ? n.sessionId : undefined));
    note.on('close', () => this.shown.get(key) === note && this.shown.delete(key));
    // Keep at most a screenful: the oldest go first.
    this.shown.set(key, note);
    if (this.shown.size > 20) this.shown.delete(this.shown.keys().next().value);
    note.show();
    return true;
  }
}

module.exports = { Notices };
