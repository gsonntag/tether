// A read-only npm registry pass-through for the SSH end-to-end test: the Docker host has no
// internet, so its `bun install` reaches the registry through this (over an `ssh -R` the test opens,
// apart from the app's own tunnel). GET only; every answer comes from registry.npmjs.org.

import { createServer } from 'node:http';

export function startRegistryProxy(port, { upstream = 'https://registry.npmjs.org', log = () => {} } = {}) {
  const server = createServer(async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    try {
      const headers = {};
      for (const k of ['accept', 'accept-encoding', 'npm-command', 'user-agent']) if (req.headers[k]) headers[k] = req.headers[k];
      headers['accept-encoding'] = 'identity';
      const r = await fetch(upstream + req.url, { headers, redirect: 'follow', signal: AbortSignal.timeout(120_000) });
      const out = {};
      for (const k of ['content-type', 'etag', 'last-modified']) if (r.headers.get(k)) out[k] = r.headers.get(k);
      const body = Buffer.from(await r.arrayBuffer());
      out['content-length'] = String(body.length);
      res.writeHead(r.status, out);
      res.end(req.method === 'HEAD' ? undefined : body);
      log(`${r.status} ${req.url}`);
    } catch (e) {
      log(`proxy error ${req.url}: ${e.message}`);
      res.writeHead(502).end();
    }
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
