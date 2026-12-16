// The connection to an SSH host's runner (docs/notes/desktop-plan.md, PR 4): the app keeps
//   ssh -N -o StreamLocalBindUnlink=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=15
//       -R <remote home>/.tether/run/app.sock:<the local server's Unix socket> <host>
// (a guest of the runner already on the host uses its own <remote home>/.tether/run/<instance>.sock)
// open, and starts it again with backoff when it ends. The runner on the host dials that socket
// (its endpoint.json says {"socket": …}). No TCP port opens on the host, and the socket sits in a
// folder only its owner may enter (~/.tether/run, mode 700; sshd makes the socket itself 600), so
// while the app is closed no other user there can listen where the runner dials. The forward
// always targets the server's Unix socket (TETHER_LOCAL_SOCKET), never its TCP port: over TCP the
// runner's ws+unix dial would arrive with `Host: localhost` and fail the server's Host check.
//
// StreamLocalBindUnlink=yes is the plan's, but on the client it only affects local (-L) socket
// forwards: for -R, sshd's own StreamLocalBindUnlink decides (default no), so a socket left by a
// dropped connection would block the bind. The check before each start (ssh-host.cjs ensureRunning,
// `clear`) removes it, while no tunnel of this app is up.
//
// The user's ssh config still applies to the tunnel's connection (host name, user, keys, proxy),
// but not its RemoteCommand or connection sharing (host-common.cjs CONNECTION_OPTIONS). Its
// LocalForward/RemoteForward/DynamicForward for the alias can't be dropped: ClearAllForwardings=yes
// would clear this -R too (checked with OpenSSH 9.6). The setup's first step warns when the alias
// has some (ssh -G), and a forward that fails says so here.

const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { CONNECTION_OPTIONS, HOST_KEY_OPTIONS, remotePath, sshEnv, validateAlias } = require('./host-common.cjs');

const BACKOFF_MS = [1000, 2000, 4000, 8000, 15_000, 30_000];
/** A tunnel that stayed up this long counts as having worked: the next failure starts the backoff over. */
const STABLE_MS = 20_000;

/** The ssh arguments for the tunnel. `-o` options from the app come first, so they win over ssh_config's. */
function tunnelArgs({ alias, remoteSocket, localSocket, configFile }) {
  // ~/.tether/run/app.sock for a runner this app installed; ~/.tether/run/<instance>.sock for a guest
  // of the runner already there (hosts.cjs), one per computer.
  if (!remotePath(remoteSocket) || !/\/\.tether\/run\/(?:app|[0-9a-f]{16,56})\.sock$/u.test(remoteSocket)) throw new Error('invalid remote socket path');
  if (typeof localSocket !== 'string' || !localSocket.startsWith('/') || /[\0-\x1f\x7f:]/u.test(localSocket)) throw new Error('invalid local socket path');
  return [
    '-N',
    '-T',
    '-o', 'BatchMode=yes',
    ...HOST_KEY_OPTIONS,
    ...CONNECTION_OPTIONS,
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'StreamLocalBindUnlink=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=20',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'SetEnv=TETHER_DESKTOP=1',
    ...(configFile ? ['-F', configFile] : []),
    '-R', `${remoteSocket}:${localSocket}`,
    '--',
    validateAlias(alias),
  ];
}

/**
 * One host's tunnel. Events: 'state' ('connecting' | 'up' | 'down' | 'stopped', detail). `beforeStart`
 * runs before each start (the host check that the runner runs and no stale socket is in the way);
 * a failure there counts as a failed start. `failure`: why the last try failed, kept while the next
 * one runs (so a host that can't be reached doesn't read as just connecting on every try); cleared
 * once the tunnel is up or stopped.
 */
class HostTunnel extends EventEmitter {
  constructor({ alias, remoteSocket, localSocket, configFile = process.env.TETHER_DESKTOP_SSH_CONFIG || undefined, sshPath = 'ssh', env = process.env, beforeStart, log = () => {}, backoff = BACKOFF_MS, upAfterMs = 1500 }) {
    super();
    this.args = tunnelArgs({ alias, remoteSocket, localSocket, configFile });
    this.alias = alias;
    this.sshPath = sshPath;
    this.env = env;
    this.beforeStart = beforeStart;
    this.log = log;
    this.backoff = backoff;
    this.upAfterMs = upAfterMs;
    this.child = undefined;
    this.timer = undefined;
    this.attempt = 0;
    this.wanted = false;
    this.state = 'stopped';
    this.detail = '';
    this.failure = '';
  }

  set(state, detail = '') {
    if (state === 'down') this.failure = detail;
    else if (state === 'up' || state === 'stopped') this.failure = '';
    if (this.state === state && this.detail === detail) return;
    this.state = state;
    this.detail = detail;
    this.emit('state', state, detail);
  }

  start() {
    if (this.wanted) return;
    this.wanted = true;
    this.attempt = 0;
    void this.open();
  }

  async open() {
    clearTimeout(this.timer);
    if (!this.wanted || this.child) return;
    this.set('connecting');
    if (this.beforeStart) {
      try {
        await this.beforeStart();
      } catch (e) {
        if (!this.wanted) return;
        this.log(`tunnel to ${this.alias}: the check before starting failed: ${e?.message ?? e}`);
        this.retry(e?.message || 'The host could not be reached.');
        return;
      }
      if (!this.wanted || this.child) return;
    }
    let stderr = '';
    const started = Date.now();
    const child = spawn(this.sshPath, this.args, { stdio: ['ignore', 'ignore', 'pipe'], env: sshEnv(this.env) });
    this.child = child;
    child.stderr.on('data', (c) => {
      if (stderr.length < 16_384) stderr += c;
    });
    // ssh says nothing when the forward is up; still running after a moment means it is.
    const upTimer = setTimeout(() => {
      if (this.child === child) this.set('up');
    }, this.upAfterMs);
    child.on('error', () => {});
    child.on('close', (code) => {
      clearTimeout(upTimer);
      if (this.child !== child) return;
      this.child = undefined;
      if (!this.wanted) return this.set('stopped');
      if (Date.now() - started > STABLE_MS) this.attempt = 0;
      const why = /remote port forwarding failed/iu.test(stderr)
        ? "The host refused the connection's socket forward: an old socket may still be in the way (Tether clears it before the next try), or sshd there doesn't allow it (AllowStreamLocalForwarding or DisableForwarding in its sshd_config). Trying again."
        : /local forwarding|port forwarding failed|cannot listen to port|Address already in use/iu.test(stderr)
          ? `Your ssh config forwards ports for ${this.alias} (LocalForward, RemoteForward or DynamicForward), and one of them failed, which ends the connection. Give Tether a Host entry without them. Trying again.`
        : /Permission denied/iu.test(stderr)
          ? 'The host did not accept the SSH sign-in.'
          : /HOST IDENTIFICATION HAS CHANGED|Host key for .{1,300} has changed/iu.test(stderr)
            ? "The host's key has CHANGED, so Tether won't connect. Check again on this page to see what to do."
            : /Host key verification failed|host key is known/iu.test(stderr)
              ? "The host's key isn't trusted on this computer. Check again on this page to compare and trust it."
            : code === 255
              ? 'The host could not be reached.'
              : 'The connection ended.';
      this.log(`tunnel to ${this.alias} ended (exit ${code}): ${why}`);
      this.retry(why);
    });
  }

  /** A try now instead of after the wait (Retry): only while it's waiting to try again. */
  retryNow() {
    if (!this.wanted || this.child || this.state !== 'down') return false;
    this.attempt = 0;
    void this.open();
    return true;
  }

  retry(why) {
    const ms = this.backoff[Math.min(this.attempt, this.backoff.length - 1)];
    this.attempt++;
    this.set('down', why);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.open(), ms);
    this.timer.unref?.();
  }

  /** Stops the tunnel (the runner on the host keeps running and keeps trying to reconnect). */
  stop() {
    this.wanted = false;
    clearTimeout(this.timer);
    const child = this.child;
    this.child = undefined;
    if (child) {
      try {
        child.kill('SIGTERM');
      } catch {}
    }
    this.set('stopped');
  }
}

module.exports = { HostTunnel, tunnelArgs, BACKOFF_MS };
