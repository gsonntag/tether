#!/usr/bin/env node
// A stand-in for the system ssh in unit tests (after Railyard's tests/fake-ssh.cjs). It runs the
// remote command locally with `sh -c`, as sshd would, in a home folder per alias:
// <root>/<alias>/home, where <root> is $TETHER_FAKE_SSH_ROOT or this computer's HOME's parent. Nothing real is reached. The alias picks the behaviour:
//   unreachable*  "Could not resolve hostname" (exit 255)
//   refused*      "Permission denied (publickey,password)." (exit 255)
//   hostkey*      "Host key verification failed." (exit 255)
//   changed*      "REMOTE HOST IDENTIFICATION HAS CHANGED" (exit 255)
// It refuses any call without -o StrictHostKeyChecking=yes, UpdateHostKeys=no, RemoteCommand=none,
// ControlMaster=no and ControlPath=none (exit 255), so a code path that forgets them fails its test.
// ssh -G for an alias starting with "forwards" lists a LocalForward and a DynamicForward.
//   anything else runs the command. With -N (a tunnel) it waits until killed; drop* exits at once.
// Service managers are shims that fail (systemctl, loginctl, launchctl, busctl), so a host here is
// always "detached": nothing is ever started under this machine's real user manager. Each call is
// logged to $TETHER_FAKE_SSH_ROOT/shims.log ("<alias> <command> <args>"), so a test can check what
// was asked of them. One exception, for a stand-in cloud runner: `systemctl --user is-active … <unit>`
// answers "active" for a unit listed in the host home's .fake-active-units (one per line).
// Every call's arguments are appended to $TETHER_FAKE_SSH_ROOT/calls.log.

const { spawn } = require('node:child_process');
const { appendFileSync, mkdirSync, writeFileSync, chmodSync } = require('node:fs');
const { join } = require('node:path');

// The app passes ssh only PATH, HOME and the like (host-common.cjs sshEnv): the tests put this
// computer's HOME inside the fake's folder, so that folder is HOME's parent.
const root = process.env.TETHER_FAKE_SSH_ROOT || (process.env.HOME && require('node:path').dirname(process.env.HOME));
if (!root || !require('node:fs').existsSync(join(root, 'calls.log'))) {
  console.error('no fake ssh folder (TETHER_FAKE_SSH_ROOT, or calls.log beside HOME)');
  process.exit(2);
}
const args = process.argv.slice(2);
appendFileSync(join(root, 'calls.log'), `${JSON.stringify(args)}\n`);
if (args.includes('-G')) {
  const alias = args.at(-1);
  process.stdout.write(`hostname ${alias.replace(/^.*@/, '')}\nport 22\nuserknownhostsfile ${join(root, 'known_hosts')}\nidentityfile ${join(root, 'id_ed25519')}\n${/^forwards/.test(alias) ? 'localforward 127.0.0.1:9999 127.0.0.1:22\ndynamicforward 1080\n' : ''}`);
  process.exit(0);
}
const dd = args.indexOf('--');
const alias = args[dd + 1];
const command = args[dd + 2];
if (/^unreachable/.test(alias)) {
  process.stderr.write(`ssh: Could not resolve hostname ${alias}: Name or service not known\n`);
  process.exit(255);
}
if (/^refused/.test(alias)) {
  process.stderr.write(`${alias}: Permission denied (publickey,password).\n`);
  process.exit(255);
}
const opt = (o) => args.some((a, i) => a === o && args[i - 1] === '-o');
if (!['StrictHostKeyChecking=yes', 'UpdateHostKeys=no', 'RemoteCommand=none', 'ControlMaster=no', 'ControlPath=none'].every(opt)) {
  process.stderr.write('fake ssh: called without the app\'s host key and connection options\n');
  process.exit(255);
}
if (/^changed/.test(alias)) {
  process.stderr.write('@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.\n');
  process.exit(255);
}
if (/^hostkey/.test(alias)) {
  process.stderr.write(`No ED25519 host key is known for ${alias} and you have requested strict checking.\nHost key verification failed.\n`);
  process.exit(255);
}
if (args.includes('-N')) {
  if (/^drop/.test(alias)) {
    process.stderr.write('Error: remote port forwarding failed for listen path\n');
    process.exit(255);
  }
  setInterval(() => {}, 1 << 30);
  process.on('SIGTERM', () => process.exit(0));
  return;
}
const home = join(root, alias, 'home');
const shims = join(root, 'shims');
mkdirSync(home, { recursive: true });
mkdirSync(shims, { recursive: true });
for (const name of ['systemctl', 'loginctl', 'launchctl', 'busctl']) {
  const active = name === 'systemctl' ? 'if [ "$1" = --user ] && [ "$2" = is-active ]; then for u in "$@"; do :; done; [ -f "$HOME/.fake-active-units" ] && grep -qx "$u" "$HOME/.fake-active-units" && exit 0; fi\n' : '';
  writeFileSync(join(shims, name), `#!/bin/sh\necho "$FAKE_SSH_ALIAS ${name} $*" >> "$FAKE_SSH_ROOT/shims.log"\n${active}exit 1\n`);
  chmodSync(join(shims, name), 0o755);
}
const env = { HOME: home, PATH: `${shims}:${process.env.PATH}`, SHELL: '/bin/sh', LANG: 'C.UTF-8', USER: 'tester', FAKE_SSH_ROOT: root, FAKE_SSH_ALIAS: alias };
const child = spawn('sh', ['-c', command ?? 'true'], { cwd: home, env, stdio: ['pipe', 'inherit', 'inherit'] });
process.stdin.pipe(child.stdin);
child.stdin.on('error', () => {});
child.on('close', (code) => process.exit(code ?? 1));
