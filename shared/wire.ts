// Parsing what comes off a socket. Browsers and runners are authenticated, but a malformed
// frame must still never throw inside the relay or reach a handler half-formed.

import { parsePeerFrame, parsePeerStarts } from "./peerLink";
import { cleanGrants } from "./access";
import { AZURE_COPY_PUBLIC_KEY } from "./credentials";
import type { BrowserToServer, HarnessInfo, OpName, RunnerBuild, RunnerInfo, RunnerToServer, RunnerUpstream, SummaryUpdate } from "./protocol";
import { HARNESS_LABELS, type HarnessId, type SessionEvent } from "./transcript";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

function json(raw: string | ArrayBuffer | Uint8Array): unknown {
  try {
    return JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
  } catch {
    return undefined;
  }
}

const MAX_ID = 512;
const isId = (v: unknown): v is string => isStr(v) && v.length <= MAX_ID;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
/** a renew ticket: two base64url parts (server/src/tickets.ts), well under 1 KB */
const TICKET = /^[A-Za-z0-9_-]{1,700}\.[A-Za-z0-9_-]{1,100}$/;
const optStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * A browser frame, or null when it isn't one the server understands. The result is rebuilt from
 * the fields the server uses, so nothing unexpected rides along.
 */
export function parseBrowserMessage(raw: string | ArrayBuffer | Uint8Array): BrowserToServer | null {
  const m = json(raw);
  if (!isObj(m)) return null;
  if (m.t === "ping") return { t: "ping" };
  if (m.t === "renew") return typeof m.ticket === "string" && TICKET.test(m.ticket) ? { t: "renew", ticket: m.ticket } : null;
  if (m.t === "presence") {
    if (!isId(m.deviceId)) return null;
    const both = isId(m.runnerId) && isId(m.sessionId);
    return { t: "presence", deviceId: m.deviceId, ...(both ? { runnerId: m.runnerId as string, sessionId: m.sessionId as string } : {}) };
  }
  if (m.t !== "rpc" || !isId(m.id) || !isId(m.runnerId) || !isId(m.op)) return null;
  // args is always an object: ops read named fields from it.
  if (m.args !== undefined && !isObj(m.args)) return null;
  return { t: "rpc", id: m.id, runnerId: m.runnerId, op: m.op as OpName, args: m.args ?? {} };
}

function parseHarness(v: unknown): HarnessInfo | null {
  if (!isObj(v) || !isStr(v.id) || !Object.hasOwn(HARNESS_LABELS, v.id) || typeof v.version !== "string") return null;
  return { id: v.id as HarnessId, version: v.version };
}

function parseRunnerBuild(v: unknown): RunnerBuild | undefined {
  if (!isObj(v) || typeof v.commit !== "string" || !v.commit || typeof v.date !== "string" || !v.date || typeof v.dirty !== "boolean") return undefined;
  const branch = typeof v.branch === "string" && v.branch ? v.branch : undefined;
  const behind = typeof v.behind === "number" && Number.isSafeInteger(v.behind) && v.behind >= 0 ? v.behind : undefined;
  return { commit: v.commit, date: v.date, ...(branch ? { branch } : {}), dirty: v.dirty, ...(behind !== undefined ? { behind } : {}) };
}

/** The most other servers a hello may name (the runner allows 8 by default). */
const MAX_UPSTREAMS = 16;

/** hello's `upstreams` (the other servers a runner also serves), rebuilt; anything malformed is left out. */
function cleanUpstreams(v: unknown): RunnerUpstream[] {
  if (!Array.isArray(v)) return [];
  const out: RunnerUpstream[] = [];
  for (const u of v.slice(0, MAX_UPSTREAMS)) {
    if (!isObj(u) || (u.kind !== "cloud" && u.kind !== "desktop") || typeof u.connected !== "boolean" || typeof u.label !== "string") continue;
    // Control and format characters (bidi overrides, zero-width) out, cut by code points; an entry
    // whose label is then empty is left out.
    const label = [...u.label.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim()].slice(0, 80).join("").trim();
    if (!label) continue;
    out.push({ kind: u.kind, label, connected: u.connected, ...(u.error === "token_revoked" ? { error: "token_revoked" as const } : {}) });
  }
  return out;
}

function parseRunnerInfo(v: unknown): Omit<RunnerInfo, "connectedAt"> | null {
  if (!isObj(v) || !isId(v.id) || typeof v.hostname !== "string" || typeof v.version !== "string" || !isNum(v.protocol) || !Array.isArray(v.harnesses)) return null;
  // Unknown harnesses (a newer runner) are left out rather than refusing the runner.
  const harnesses = v.harnesses.map(parseHarness).filter((h): h is HarnessInfo => !!h);
  const name = typeof v.name === "string" && v.name.trim() ? v.name : v.hostname || v.id;
  // An older runner's Home agent folder (its chats stay out of the lists): remove once no runner sends it.
  const homeFolder = typeof v.homeFolder === "string" && v.homeFolder.startsWith("/") && v.homeFolder.length <= 4096 ? v.homeFolder : undefined;
  const userHome = typeof v.userHome === "string" && v.userHome.startsWith("/") && v.userHome.length <= 4096 ? v.userHome : undefined;
  const shared = cleanGrants(v.shared);
  const upstreams = cleanUpstreams(v.upstreams);
  const build = parseRunnerBuild(v.build);
  const azureCopyKey = typeof v.azureCopyKey === "string" && AZURE_COPY_PUBLIC_KEY.test(v.azureCopyKey) ? v.azureCopyKey : undefined;
  // Starts agents on other computers asked for (the Mac app's approval dialog), checked field by field.
  const peerStarts = parsePeerStarts(v.peerStarts);
  return { id: v.id, name, hostname: v.hostname, version: v.version, protocol: v.protocol, harnesses, ...(homeFolder ? { homeFolder } : {}), ...(userHome ? { userHome } : {}), ...(v.git === true ? { git: true } : {}), ...(v.gitActions === true ? { gitActions: true } : {}), ...(v.agentDiff === true ? { agentDiff: true } : {}), ...(v.files === true ? { files: true } : {}), ...(v.localImages === true ? { localImages: true } : {}), ...(v.pinning === true ? { pinning: true } : {}), ...(v.spawnedFamily === true ? { spawnedFamily: true } : {}), ...(v.existingWorktrees === true ? { existingWorktrees: true } : {}), ...(v.archiveWorktree === true ? { archiveWorktree: true } : {}), ...(azureCopyKey ? { azureCopyKey } : {}), ...(shared.length ? { shared } : {}), ...(build ? { build } : {}), ...(v.stopAll === true ? { stopAll: true } : {}), ...(v.checkpointSteps === true ? { checkpointSteps: true } : {}), ...(v.folderCommands === true ? { folderCommands: true } : {}), ...(upstreams.length ? { upstreams } : {}), ...(v.paused === "stopped" ? { paused: "stopped" as const } : {}), ...(peerStarts.length ? { peerStarts } : {}) };
}

/** The most runners a cloud `runners` frame may list for the desktop app's bridge. */
const MAX_CLOUD_RUNNERS = 500;

/**
 * The runners in a `runners` frame from the web app on Foliation, as the desktop app's local server
 * shows them in its window (server/src/cloudBridge.ts): each rebuilt like a runner's hello, plus what
 * the cloud server set (connectedAt, access), and marked `via: "cloud"`. Malformed entries are left out.
 */
export function parseCloudRunners(v: unknown): RunnerInfo[] {
  if (!Array.isArray(v)) return [];
  const out: RunnerInfo[] = [];
  for (const r of v.slice(0, MAX_CLOUD_RUNNERS)) {
    const info = parseRunnerInfo(r);
    if (!info || !isObj(r)) continue;
    const connectedAt = isNum(r.connectedAt) ? r.connectedAt : undefined;
    const access = r.access === "drive" || r.access === "view" ? r.access : undefined;
    out.push({ ...info, ...(connectedAt !== undefined ? { connectedAt } : {}), ...(access ? { access } : {}), via: "cloud" });
  }
  return out;
}

/** A runner frame, or null when it isn't one the server understands. Rebuilt like browser frames. */
export function parseRunnerMessage(raw: string | ArrayBuffer | Uint8Array): RunnerToServer | null {
  const m = json(raw);
  if (!isObj(m)) return null;
  switch (m.t) {
    case "hello": {
      const runner = parseRunnerInfo(m.runner);
      return runner ? { t: "hello", runner } : null;
    }
    case "result":
      if (!isId(m.id) || typeof m.ok !== "boolean") return null;
      return { t: "result", id: m.id, ok: m.ok, data: m.data, error: optStr(m.error) };
    case "event":
      if (!isId(m.sessionId) || !Number.isSafeInteger(m.seq) || !isObj(m.event) || !isStr(m.event.type)) return null;
      return { t: "event", sessionId: m.sessionId, seq: m.seq as number, event: m.event as unknown as SessionEvent };
    case "summary":
      if (!isObj(m.summary) || !["all", "upsert", "remove"].includes(m.summary.kind as string) || !Number.isSafeInteger(m.summary.seq) || !isId(m.summary.epoch)) return null;
      return { t: "summary", summary: m.summary as unknown as SummaryUpdate };
    case "term":
      return isId(m.attachId) && typeof m.data === "string" ? { t: "term", attachId: m.attachId, data: m.data } : null;
    case "termEnd":
      return isId(m.attachId) ? { t: "termEnd", attachId: m.attachId, reason: optStr(m.reason) } : null;
    case "ping":
      return { t: "ping" };
    case "notify": {
      const n = m.n as Record<string, any> | undefined;
      const s = (v: unknown, max: number) => (typeof v === "string" && v.length <= max ? v : undefined);
      if (!n || typeof n !== "object" || !["request", "finished", "failed", "message"].includes(n.kind) || s(n.title, 300) === undefined || s(n.body, 2000) === undefined) return null;
      return { t: "notify", n: { kind: n.kind, title: n.title, body: n.body, ...(isId(n.sessionId) ? { sessionId: n.sessionId } : {}), ...(isId(n.tag) ? { tag: n.tag } : {}), ...(n.viewed === true ? { viewed: true } : {}) } };
    }
    case "peer": {
      const f = parsePeerFrame(m.m);
      return isId(m.to) && f ? { t: "peer", to: m.to, m: f } : null;
    }
  }
  return null;
}

/** Terminal bytes travel as base64 inside JSON frames. */
export function encodeChunk(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function decodeChunk(data: string): Uint8Array {
  const s = atob(data);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/**
 * The id of an rpc (from a browser) or result (from a runner) frame that didn't parse, so the
 * caller can answer it with an error instead of leaving it to time out.
 */
export function malformedId(raw: string | ArrayBuffer | Uint8Array, t: "rpc" | "result"): string | null {
  const m = json(raw);
  return isObj(m) && m.t === t && isId(m.id) ? m.id : null;
}
