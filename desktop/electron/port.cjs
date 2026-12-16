// The local server's port: chosen once and kept in the app's data folder, because the page's
// localStorage (drafts, settings, read state) belongs to its origin, http://127.0.0.1:<port>.

const net = require('node:net');
const { randomInt } = require('node:crypto');
const { readJson, writePrivateJson } = require('./secrets.cjs');

// Outside the ephemeral ranges of macOS (49152-65535) and Linux (32768-60999), so an outgoing
// connection rarely takes it while the app is closed.
const LOW = 20000;
const HIGH = 29999;

const validPort = (p) => Number.isInteger(p) && p >= 1024 && p <= 65535;

/** Whether 127.0.0.1:<port> can be listened on now. */
function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

function savedPort(file) {
  const v = readJson(file);
  return v && validPort(v.port) ? v.port : undefined;
}

function savePort(file, port) {
  writePrivateJson(file, { port });
}

/** A port nobody listens on now, from the range above (or `preferred` when it is free). */
async function pickPort({ isFree = isPortFree, preferred, tries = 50 } = {}) {
  if (validPort(preferred) && (await isFree(preferred))) return preferred;
  for (let i = 0; i < tries; i++) {
    const p = randomInt(LOW, HIGH + 1);
    if (await isFree(p)) return p;
  }
  throw new Error('Could not find a free port for the local server.');
}

/**
 * The saved port, or a new one saved now (TETHER_DESKTOP_PORT names it for tests). `fresh`: it was
 * just chosen. Whether a saved port is free now is the caller's question (it may be our own server).
 */
async function loadOrChoosePort(file, { env = process.env, isFree = isPortFree } = {}) {
  const saved = savedPort(file);
  if (saved) return { port: saved, fresh: false };
  const port = await pickPort({ isFree, preferred: Number(env.TETHER_DESKTOP_PORT) });
  savePort(file, port);
  return { port, fresh: true };
}

module.exports = { isPortFree, savedPort, savePort, pickPort, loadOrChoosePort, validPort, LOW, HIGH };
