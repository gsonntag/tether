// The page's place in the URL hash, so reload and the phone's back button work:
//   #/                                 Home (runners)
//   #/l/<code>                          a session, by its short link (runner modules/links): what the bar shows
//   #/s/<runnerId>/<sessionId>          a session (both URI-encoded): old links, and until the session's code is known; then replaced by its #/l/…
//   #/settings/runners (owners: rename and share runners),
//   #/host/<hostId>                    an SSH host's page (the desktop app only: desktop.ts)
//   #/new/<runnerId>[?path=<folder>]   a new session not started yet (DraftSession.tsx); both URI-encoded
//   #/settings/credentials, #/settings/azure, #/settings/notifications, #/settings/agents, #/settings/updates, #/settings/usage   Settings' subpages

import { splitRemote } from "../../shared/peerLink";
import { harnessLoginHref } from "../../shared/harnessLogin";
import { HARNESS_LABELS, type HarnessId } from "../../shared/transcript";
import { useSyncExternalStore } from "react";
import { linkCache, type LinkCache } from "./linkCache";

export type Route = { page: "home" } | { page: "accounts" } | { page: "runners" } | { page: "credentials"; runnerId?: string; harness?: HarnessId } | { page: "azure" } | { page: "bedrock" } | { page: "notifications" } | { page: "display" } | { page: "agents" } | { page: "updates" } | { page: "usage" } | { page: "foliation" } | { page: "session"; runnerId: string; sessionId: string; code?: string } | { page: "link"; code: string } | { page: "host"; hostId: string } | { page: "new"; runnerId: string; path?: string };

export function parseRoute(hash: string): Route {
  const draft = /^#?\/?new\/([^?/]+)\/?(?:\?(.*))?$/.exec(hash);
  if (draft) {
    try {
      const path = new URLSearchParams(draft[2] ?? "").get("path")?.trim();
      return { page: "new", runnerId: decodeURIComponent(draft[1]!), ...(path ? { path } : {}) };
    } catch {
      return { page: "home" };
    }
  }
  const parts = hash.replace(/^#\/?/, "").split("/");
  if (parts[0] === "settings" && parts[1] === "accounts") return { page: "accounts" };
  if (parts[0] === "settings" && parts[1] === "runners") return { page: "runners" };
  if (parts[0] === "settings" && parts[1] === "bedrock") return { page: "bedrock" };
  if (parts[0] === "settings" && parts[1] === "azure") return { page: "azure" };
  if (parts[0] === "settings" && parts[1] === "notifications") return { page: "notifications" };
  if (parts[0] === "settings" && (parts[1] === "display" || parts[1] === "appearance")) return { page: "display" };
  if (parts[0] === "settings" && parts[1] === "agents") return { page: "agents" };
  if (parts[0] === "settings" && parts[1] === "updates") return { page: "updates" };
  if (parts[0] === "settings" && parts[1] === "usage") return { page: "usage" };
  if (parts[0] === "settings" && parts[1] === "foliation") return { page: "foliation" };
  if (parts[0] === "display") return { page: "display" };
  if (parts[0] === "settings" && parts[1] === "credentials" && parts[2] && parts[3] && Object.hasOwn(HARNESS_LABELS, parts[3])) {
    try { return { page: "credentials", runnerId: decodeURIComponent(parts[2]), harness: parts[3] as HarnessId }; } catch {}
  }
  if (parts[0] === "credentials" || parts[0] === "settings") return { page: "credentials" };
  if (parts[0] === "host" && parts[1] && /^h_[a-f0-9]{8,32}$/.test(parts[1])) return { page: "host", hostId: parts[1] };
  // Any code: one that can't be a code shows "doesn't exist" (ShortLink.tsx), not Home.
  if (parts[0] === "l" && parts[1]) return { page: "link", code: parts.slice(1).join("/").replace(/\/+$/, "") };
  if (parts[0] === "s" && parts[1] && parts[2]) {
    try {
      return { page: "session", runnerId: decodeURIComponent(parts[1]), sessionId: decodeURIComponent(parts.slice(2).join("/")) };
    } catch {
      return { page: "home" };
    }
  }
  return { page: "home" };
}

/** The route, with a short link this browser knows (linkCache.ts) as its session. */
export function resolveRoute(r: Route, cache: Pick<LinkCache, "session"> = linkCache): Route {
  if (r.page !== "link") return r;
  const s = cache.session(r.code);
  return s ? { page: "session", ...s, code: r.code } : r;
}

/** What a device looks at (presence.ts): a session while the page is visible, else nothing. */
export function presenceFor(hash: string, visible: boolean, cache: Pick<LinkCache, "session"> = linkCache): { runnerId?: string; sessionId?: string } {
  const r = resolveRoute(parseRoute(hash), cache);
  return visible && r.page === "session" ? { runnerId: r.runnerId, sessionId: r.sessionId } : {};
}

export function formatRoute(r: Route): string {
  if (r.page === "credentials" && r.runnerId && r.harness) return harnessLoginHref(r.runnerId, r.harness);
  if (r.page === "link" || (r.page === "session" && r.code)) return `#/l/${r.code}`;
  if (r.page === "host") return `#/host/${r.hostId}`;
  if (r.page === "new") return `#/new/${encodeURIComponent(r.runnerId)}${r.path ? `?path=${encodeURIComponent(r.path)}` : ""}`;
  return r.page === "session" ? `#/s/${encodeURIComponent(r.runnerId)}/${encodeURIComponent(r.sessionId)}` : r.page === "accounts" ? "#/settings/accounts" : r.page === "runners" ? "#/settings/runners" : r.page === "credentials" ? "#/settings/credentials" : r.page === "azure" ? "#/settings/azure" : r.page === "bedrock" ? "#/settings/bedrock" : r.page === "notifications" ? "#/settings/notifications" : r.page === "display" ? "#/settings/display" : r.page === "agents" ? "#/settings/agents" : r.page === "updates" ? "#/settings/updates" : r.page === "usage" ? "#/settings/usage" : r.page === "foliation" ? "#/settings/foliation" : "#/";
}

export function navigate(r: Route) {
  const h = formatRoute(r);
  if (location.hash !== h) location.hash = h;
}

/** A session's place: its short link when its code is known, else the long form (shortenHash replaces it once the code comes). */
export function sessionRoute(runnerId: string, sessionId: string, cache: Pick<LinkCache, "code"> = linkCache): Route {
  const code = cache.code(runnerId, sessionId);
  return { page: "session", runnerId, sessionId, ...(code ? { code } : {}) };
}

/**
 * Opens a session another session named: its own id (on `runnerId`), or one on another of the
 * person's computers, `<id>@<runner>` (shared/peerLink.ts).
 */
export const openPeer = (runnerId: string, name: string) => {
  const at = splitRemote(name);
  openSession(at.runner ?? runnerId, at.sessionId);
};

export const openSession = (runnerId: string, sessionId: string) => {
  navigate(sessionRoute(runnerId, sessionId));
};

/** A new session's draft (DraftSession.tsx): `replace`, in place of the page in the history (a draft changing its runner or folder). */
export const openDraft = (runnerId: string, path?: string, replace = false) => {
  const h = formatRoute({ page: "new", runnerId, ...(path ? { path } : {}) });
  if (location.hash === h) return;
  if (replace) location.replace(h);
  else location.hash = h;
};

/** The same, in place of the page in the history: Back doesn't land on a session that only moves on. */
export const replaceSession = (runnerId: string, sessionId: string) => {
  location.replace(formatRoute(sessionRoute(runnerId, sessionId)));
};

/** The hash the bar should show for `hash`: a session's short link once its code is known (`want`: asks for one when it isn't). */
export function shortHash(hash: string, cache: Pick<LinkCache, "code" | "session" | "want"> = linkCache): string | undefined {
  const r = resolveRoute(parseRoute(hash), cache);
  if (r.page !== "session") return undefined;
  cache.want(r.runnerId, r.sessionId);
  const code = cache.code(r.runnerId, r.sessionId);
  return code && hash !== `#/l/${code}` && parseRoute(hash).page === "session" ? `#/l/${code}` : undefined;
}

/** A session shown by its long #/s/… becomes its #/l/<code> in place (same entry in the history), once the code is known. */
export function shortenHash() {
  const h = shortHash(location.hash);
  if (h) location.replace(h);
}

/** Keeps the bar short: on navigation, and when a code arrives (store.ts start()). */
export function startShortUrls() {
  window.addEventListener("hashchange", shortenHash);
  linkCache.subscribe(shortenHash);
  shortenHash();
}

const subscribe = (fn: () => void) => {
  window.addEventListener("hashchange", fn);
  const off = linkCache.subscribe(fn);
  return () => {
    window.removeEventListener("hashchange", fn);
    off();
  };
};

/** The current route (a known short link as its session); re-renders on navigation, and when a short link's session becomes known. */
export function useRoute(): Route {
  const snap = useSyncExternalStore(subscribe, () => `${linkCache.version}\u0000${location.hash}`);
  return resolveRoute(parseRoute(snap.slice(snap.indexOf("\u0000") + 1)));
}
