// The window's security (docs/notes/desktop-plan.md, PR 3, after Railyard's electron/main.cjs):
// context isolation and the sandbox on, no Node in the page, a strict navigation guard, new windows
// refused (web links go to the system browser), only clipboard writes and notifications allowed,
// and the content security policy on every answer from the local server. The server sends the
// same policy itself in local mode (server/src/local.ts localCsp); setting it here too means the
// window is covered even by an answer that lacks it.

const appOrigin = (port) => `http://127.0.0.1:${port}`;

/** Must stay the same as server/src/local.ts localCsp. */
function contentPolicy(port) {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src-elem 'self' 'unsafe-inline'",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    `connect-src 'self' ws://127.0.0.1:${port}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

function parse(url) {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

/** A page of the app itself: exactly its origin, no credentials in the URL. */
function isAppUrl(url, origin) {
  const u = parse(url);
  return !!u && u.origin === origin && !u.username && !u.password;
}

/** A link worth opening in the system browser: http(s) or mailto, never file:, javascript: or a custom scheme. */
function isExternalUrl(url) {
  const u = parse(url);
  return !!u && (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:');
}

const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write', 'notifications']);

/** Whether the page may have a permission: only those two, and only for the app's own origin. */
function permissionAllowed(permission, requestingUrl, origin) {
  if (!ALLOWED_PERMISSIONS.has(permission)) return false;
  const u = parse(requestingUrl ?? '');
  return !!u && u.origin === origin;
}

/**
 * What to do with a navigation: "allow" (inside the app), "external" (open in the system browser,
 * refuse here) or "refuse".
 */
function navigationDecision(url, origin) {
  if (isAppUrl(url, origin)) return 'allow';
  if (isExternalUrl(url)) return 'external';
  return 'refuse';
}

/**
 * Guards a window's contents: no navigation away from the app (web links open in the system
 * browser instead), no frames from elsewhere, no webviews, no new windows.
 */
function guardContents(contents, origin, openExternal) {
  const onNavigate = (event, url) => {
    const d = navigationDecision(url, origin);
    if (d === 'allow') return;
    event.preventDefault();
    if (d === 'external') openExternal(url);
  };
  contents.on('will-navigate', (event) => onNavigate(event, event.url));
  contents.on('will-redirect', (event) => {
    if (!isAppUrl(event.url, origin)) event.preventDefault();
  });
  contents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && !isAppUrl(event.url, origin)) event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    if (!isAppUrl(url, origin) && isExternalUrl(url)) openExternal(url);
    return { action: 'deny' };
  });
}

/** The session's permission handlers and the CSP on the local server's answers. */
function secureSession(ses, port) {
  const origin = appOrigin(port);
  ses.setPermissionRequestHandler((_contents, permission, callback, details) => callback(permissionAllowed(permission, details?.requestingUrl, origin)));
  ses.setPermissionCheckHandler((_contents, permission, requestingOrigin) => permissionAllowed(permission, requestingOrigin, origin));
  const policy = contentPolicy(port);
  ses.webRequest.onHeadersReceived({ urls: [`${origin}/*`] }, (details, callback) => {
    callback({ responseHeaders: withPolicy(details.responseHeaders, policy) });
  });
}

/** Response headers with any CSP replaced by `policy`. */
function withPolicy(headers = {}, policy) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() !== 'content-security-policy') out[k] = v;
  out['Content-Security-Policy'] = [policy];
  return out;
}

/** The window's web preferences: nothing of Node in the page. */
function webPreferences({ preload, partition }) {
  return { partition, preload, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webviewTag: false, webSecurity: true, allowRunningInsecureContent: false, spellcheck: true };
}

module.exports = { appOrigin, contentPolicy, isAppUrl, isExternalUrl, permissionAllowed, navigationDecision, guardContents, secureSession, withPolicy, webPreferences, ALLOWED_PERMISSIONS };
