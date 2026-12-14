// Assisted fixes' terminals (docs/notes/desktop-plan.md, PR 4: "SSH sign-in, assisted fix opens a
// terminal with ssh-copy-id"). The host page shows a small terminal running the exact command
// (host-assist.cjs); the person types their password or passphrase there. The PTY is the bundled
// Bun's (runtime/pty-host.ts), since Electron's main process has none. This code only starts the
// command, passes keystrokes from the window and output back to it, and learns the exit code; it
// never reads or logs what goes through.

const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { sshEnv } = require('./host-common.cjs');

const TERMINAL_ID = /^ft_[a-f0-9]{16}$/u;

class FixTerminals {
  /**
   * @param {{ bun: string, ptyHost: string, home: string, env?: object, send: (channel: string, payload: object) => void }} o
   * `send` goes to the window that opened the terminal.
   */
  constructor(o) {
    this.o = o;
    this.terms = new Map();
  }

  /** Opens a terminal running `command` ({ file, args }); `onExit(code)` runs when it ends. Returns its id. */
  open({ command, cols, rows, onExit }) {
    const id = `ft_${randomBytes(8).toString('hex')}`;
    const spec = JSON.stringify({ file: command.file, args: command.args, cwd: this.o.home, cols, rows });
    const env = { ...sshEnv(this.o.env ?? process.env), TERM: 'xterm-256color' };
    const child = spawn(this.o.bun, [this.o.ptyHost, spec], { stdio: ['pipe', 'pipe', 'ignore'], env, cwd: this.o.home });
    const t = { child, buf: '', exited: false };
    this.terms.set(id, t);
    const finish = (code) => {
      if (t.exited) return;
      t.exited = true;
      this.terms.delete(id);
      this.o.send('hosts:fix-exit', { terminalId: id, code });
      onExit?.(code);
    };
    child.stdout.on('data', (chunk) => {
      t.buf += chunk.toString('utf8');
      let nl;
      while ((nl = t.buf.indexOf('\n')) >= 0) {
        const line = t.buf.slice(0, nl);
        t.buf = t.buf.slice(nl + 1);
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.t === 'o' && typeof m.d === 'string') this.o.send('hosts:fix-data', { terminalId: id, data: m.d });
        else if (m.t === 'x') finish(Number.isInteger(m.code) ? m.code : null);
      }
    });
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdin.on('error', () => {});
    return id;
  }

  get(id) {
    if (typeof id !== 'string' || !TERMINAL_ID.test(id)) throw new Error('Invalid terminal.');
    return this.terms.get(id);
  }

  input(id, data) {
    if (typeof data !== 'string' || data.length > 65_536) throw new Error('Invalid input.');
    this.get(id)?.child.stdin.write(`${JSON.stringify({ t: 'i', d: data })}\n`);
  }

  resize(id, cols, rows) {
    const ok = (n) => Number.isInteger(n) && n > 0 && n <= 1000;
    if (!ok(cols) || !ok(rows)) throw new Error('Invalid terminal size.');
    this.get(id)?.child.stdin.write(`${JSON.stringify({ t: 'r', c: cols, r: rows })}\n`);
  }

  close(id) {
    const t = this.get(id);
    if (!t) return;
    try {
      t.child.stdin.write(`${JSON.stringify({ t: 'k' })}\n`);
      t.child.stdin.end();
    } catch {}
  }

  closeAll() {
    for (const id of [...this.terms.keys()]) this.close(id);
  }
}

module.exports = { FixTerminals, TERMINAL_ID };
