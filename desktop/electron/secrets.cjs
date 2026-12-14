// The per-launch browser key, the token file and the runner's URL file.
//
// runner-tokens.json (server/src/local.ts TokenFile), mode 600, name → token:
//   "app":          the app's main process (the privileged app client); new every launch
//   "runner-local": This Mac's runner; kept across launches (the runner may be running already)
//   "runner-<host>": an SSH host's runner (hosts.cjs); kept while the host is in the app's list
// The server re-reads it when it changes and refuses it when others may read it.

const { randomBytes } = require('node:crypto');
const { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { dirname } = require('node:path');
const { RUNNER_ID } = require('./paths.cjs');

/** A random secret: 32 bytes, base64url (43 printable characters, no ";"), well over the server's minimum. */
const randomSecret = () => randomBytes(32).toString('base64url');

/** A folder only its owner may enter. */
function privateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

/** Written whole with mode 600, then put in place, so a reader never sees half a file or a readable one. */
function writePrivateFile(path, text) {
  privateDir(dirname(path));
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

const writePrivateJson = (path, value) => writePrivateFile(path, `${JSON.stringify(value, null, 2)}\n`);

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

const usable = (t) => typeof t === 'string' && t.length >= 24 && /^[\x21-\x7e]+$/.test(t);

/**
 * The tokens for this launch: a new app token, and the runner's (kept when the file has a usable
 * one). `keep`: SSH hosts' runner token names (hosts.json), kept when usable. Every other entry is
 * dropped (a host removed while the app was closed loses its token). Writes the file.
 */
function prepareTokens(file, keep = []) {
  const old = readJson(file) ?? {};
  const runner = usable(old[RUNNER_ID]) ? old[RUNNER_ID] : randomSecret();
  const tokens = { app: randomSecret(), [RUNNER_ID]: runner };
  for (const name of keep) if (name !== RUNNER_ID && name !== 'app' && /^runner-[A-Za-z0-9._-]{1,64}$/.test(name) && usable(old[name])) tokens[name] = old[name];
  writePrivateJson(file, tokens);
  return { app: tokens.app, runner };
}

/**
 * A host runner's token, made and saved when the file has none (or an unusable one). The file's
 * other entries stay as they are, so the app's and This Mac's tokens don't change.
 */
function ensureToken(file, name) {
  if (!/^runner-[A-Za-z0-9._-]{1,64}$/.test(name) || name === RUNNER_ID) throw new Error(`not a host runner's token name: ${name}`);
  const tokens = readJson(file) ?? {};
  if (usable(tokens[name])) return tokens[name];
  tokens[name] = randomSecret();
  writePrivateJson(file, tokens);
  return tokens[name];
}

/** Takes a host runner's token out of the file: its runner can't connect again. */
function dropToken(file, name) {
  if (name === RUNNER_ID || name === 'app') return;
  const tokens = readJson(file);
  if (!tokens || !(name in tokens)) return;
  delete tokens[name];
  writePrivateJson(file, tokens);
}

/** The runner's TETHER_URL_FILE: the local server's base URL and the runner's token. */
function writeUrlFile(file, port, token) {
  writePrivateJson(file, { url: `http://127.0.0.1:${port}`, token });
}

module.exports = { randomSecret, privateDir, writePrivateFile, writePrivateJson, readJson, prepareTokens, ensureToken, dropToken, writeUrlFile };
