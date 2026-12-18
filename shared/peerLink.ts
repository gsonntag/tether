// Sessions talking across computers (SPEC §9a, "Other computers"): a runner's peers module reaches
// the sessions of the person's other runners through the server, which only forwards these frames
// between runners of one person (server/src/relay.ts, `peerLinks`: on in the desktop app's local
// mode, so while Tether on the Mac is open its server relays between This Mac and its SSH hosts).
//
// A session on another runner is named `<session id>@<runner id>` (claude:abc@runner-dev). The
// messages it sends carry that name as their sender, so an answer with tether_send finds its way
// back.

/** A frame between two runners' peers modules: a request, or the answer to one. */
export type PeerLinkFrame =
  | { k: "req"; rid: string; op: PeerLinkOp; args: Record<string, unknown> }
  | { k: "res"; rid: string; ok: boolean; data?: unknown; error?: string };

/**
 * `list`: the sessions it can be messaged at; `deliver`: a message or a question for one of them;
 * `start`: a new session there (tether_start with `computer`), `cancelStart`: the asker stopped
 * waiting for one; `report`: a session started that way reports a turn back to its starter.
 */
export type PeerLinkOp = "list" | "deliver" | "start" | "cancelStart" | "report";
const OPS: ReadonlySet<string> = new Set<PeerLinkOp>(["list", "deliver", "start", "cancelStart", "report"]);

/**
 * This Mac's runner in the desktop app. Only the token the app keeps for its own runner may claim
 * this id (local mode, server/src/runnerIds.ts: a token named N claims N or `N:<anything>`; the app
 * never names a host's token this: desktop/electron/hosts.cjs, host-scripts.cjs), so a peer frame
 * the server says is from `runner-local` is from the Mac, whatever the other runners send.
 */
export const MAC_RUNNER_ID = "runner-local";

/**
 * This Mac's runner on a cloud web app (Foliation, foliation-signin §3): its cloud upstream's own id
 * there, `runner-mac-<slug>` (core/upstreams.ts `runnerId`). Never with `:`: a token named
 * `runner-mac-x` may also claim `runner-mac-x:<anything>` (server/src/runnerIds.ts), and those
 * aren't the Mac.
 */
export const MAC_CLOUD_ID = /^runner-mac-[a-z0-9-]+$/;

/**
 * Whether a peer frame the server says is from runner `from` comes from the person's Mac (#250's
 * levels: the Mac starts sessions on its hosts without asking).
 *
 * - Through any server but a cloud app's (`cloud` false): only `runner-local`, as above.
 * - Through a cloud app's server (`cloud`: the upstream is `kind: "cloud"` and its server said so in
 *   `welcome`, core/upstreams.ts cloudApp): only `runner-mac-*`. There a runner id is the name of
 *   the Foliation service token it connected with (runnerIds.ts: a token named N claims N or
 *   `N:*`, and the owner token `runner` can never claim a `runner-` id), and only the app's owners
 *   (and org admins) mint service tokens, picking their names. Those people can already run
 *   anything on every runner of the app from the web, so letting a token they named `runner-mac-*`
 *   start sessions on a host adds no power. The relay forwards peer frames only between one
 *   person's runners (relay.ts sameTenant). Whoever mints them keeps the prefix to Macs: a host's
 *   token is never named `runner-mac-*` (desktop/electron/hosts.cjs runnerIdFor), or that host
 *   would pass as the Mac to the others.
 * - Not on a local server, whatever its kind says: there token names come from the desktop app's
 *   host names (a host called mac-mini was `runner-mac-mini` before hosts.cjs avoided it) or from
 *   whoever edits the token file, and a runner whose TETHER_URL points at one still calls it
 *   "cloud" (runner/src/index.ts). Only the server's own word (`welcome.cloud`) counts; a server
 *   that doesn't say it (an older one, the desktop app's) leaves the rule off.
 * - `runner-local` through a cloud app isn't the Mac: the Mac is `runner-mac-*` there (a cloud
 *   upstream file may not use `runner-local`), and nothing on the web app ties that name to the Mac.
 */
export const isMacPeer = (from: string, cloud: boolean): boolean => (cloud ? MAC_CLOUD_ID.test(from) : from === MAC_RUNNER_ID);

/**
 * What agents on the person's other computers may do on a runner (Settings → Runners, the Mac app):
 * `none`: its sessions aren't listed to or reachable from them; `message`: they may list and message
 * its sessions; `start`: also start a session there, each start asked of the person first. A start
 * from the Mac on one of its SSH hosts (`message` or `start` there) needs no asking: the Mac controls
 * its hosts already; at `none` the Mac can't reach the host either. The runner that receives a
 * request decides (runner/src/modules/peers).
 *
 * Cross-computer access is opt-in: every runner, the Mac and its hosts alike, is `none` until the
 * person picks another level. A saved level is always the person's choice (only the card's select
 * writes it), so it's kept as set.
 */
export type PeerAccess = "none" | "message" | "start";
export const PEER_ACCESS: readonly PeerAccess[] = ["none", "message", "start"];
/** Every runner's level until the person picks one: off. */
export const DEFAULT_PEER_ACCESS: PeerAccess = "none";
export const isPeerAccess = (v: unknown): v is PeerAccess => typeof v === "string" && (PEER_ACCESS as readonly string[]).includes(v);
/** A runner's level: its setting, else off. */
export const peerAccessOf = (setting: unknown): PeerAccess => (isPeerAccess(setting) ? setting : DEFAULT_PEER_ACCESS);

/**
 * What a runner at `none` answers another computer's list, message, question or start. Readable as
 * it is (a runner from before this names no computer), and recognised by the asking runner, which
 * says it again naming that computer (peerOffOn).
 */
export const PEER_OFF =
  'Cross-computer access is off on the computer you tried to reach: agents on the person\'s other computers can\'t list, message or start sessions there. It\'s off unless the person turns it on, in Tether on their Mac: Settings → Runners, "Agents on other computers can".';
/** What a runner at `none` said before PEER_OFF (#250). */
const PEER_OFF_BEFORE = "The person doesn't let agents on other computers reach sessions on this one";
/** Whether another runner's refusal says its cross-computer access is off. */
export const isPeerOff = (error: string) => error === PEER_OFF || error.startsWith(PEER_OFF_BEFORE);
/** PEER_OFF as the asking agent reads it: naming the computer. */
export const peerOffOn = (computer: string) =>
  `Cross-computer access is off on ${computer}: agents on the person's other computers can't list, message or start sessions there. It's off unless the person turns it on, in Tether on their Mac: Settings → Runners → ${computer}, "Agents on other computers can". Don't try to get around it; if it matters, tell the person in your reply.`;

/**
 * A start an agent on another computer asked for, waiting for the person (RunnerInfo.peerStarts, in
 * the hello to every server the runner serves, each showing it to the runner's owners only: the
 * Mac's window and the web app alike). Answered with the `answerPeerStart` op from any of them, the
 * first answer winning; declined by itself at `expiresAt`.
 */
export interface PeerStartRequest {
  id: string;
  /** the computer asking: its runner id and name */
  fromRunner: { id: string; name: string };
  /** the session asking, as that computer named it */
  fromSession: { id: string; title: string };
  /**
   * The Mac passing on a chain that came from another computer (SPEC §9a `relayed`): asked like any
   * computer's start, though it's from the Mac. Only the Mac sends it; the runner keeps it only then.
   */
  relayed?: true;
  /** where that chain started, when the Mac knows: the Mac's word for it */
  origin?: { id: string; name: string };
  /** where it would run on this runner */
  folder: string;
  /** "new" or an existing worktree's path, when asked for */
  worktree?: string;
  harness: string;
  model?: string;
  effort?: string;
  /** its permission mode here (never looser than the asker's, nor this runner's default) */
  mode: string;
  modeWords: string;
  /** the asking session's permissions as its computer says (nothing here can check them) */
  askerSays?: string;
  source: string;
  /** an API key, not a subscription: billed per use */
  apiKey?: boolean;
  title?: string;
  prompt: string;
  at: number;
  expiresAt: number;
}

/** The most starts a hello may carry, and the longest first message one may show. */
export const PEER_STARTS_MAX = 10;
export const PEER_START_PROMPT_MAX = 20_000;

/**
 * Characters a person can't see but an agent reads: control characters (tabs and newlines aside),
 * format characters (bidi overrides, zero-width, Unicode tags), variation selectors and the other
 * default-ignorables. A start from another computer with any of them is refused, so what the person
 * approves is what the session gets.
 */
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\p{Default_Ignorable_Code_Point}\uFE00-\uFE0F\u{E0000}-\u{E0FFF}]/u;
export const hasHidden = (t: string) => HIDDEN.test(t);

/** A short field (a name, a path, a title): one line, no control or format characters, cut. */
export const oneLine = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const t = [...v.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim()].slice(0, max).join("");
  return t || undefined;
};

const relayedOrigin = (v: unknown): { origin?: { id: string; name: string } } => {
  if (!isObj(v)) return {};
  const id = isId(v.id) ? oneLine(v.id, 200) : undefined;
  return id ? { origin: { id, name: oneLine(v.name, 200) ?? id } } : {};
};

/** hello's `peerStarts`, rebuilt from the fields that count; a malformed entry is left out. */
export function parsePeerStarts(v: unknown): PeerStartRequest[] {
  if (!Array.isArray(v)) return [];
  const out: PeerStartRequest[] = [];
  for (const r of v.slice(0, PEER_STARTS_MAX)) {
    if (!isObj(r) || !isObj(r.fromRunner) || !isObj(r.fromSession)) continue;
    const id = isId(r.id) ? oneLine(r.id, 200) : undefined;
    const runnerId = isId(r.fromRunner.id) ? oneLine(r.fromRunner.id, 200) : undefined;
    const sessionId = isId(r.fromSession.id) ? oneLine(r.fromSession.id, 300) : undefined;
    const folder = oneLine(r.folder, 4096);
    const harness = oneLine(r.harness, 40);
    const mode = oneLine(r.mode, 80);
    const modeWords = oneLine(r.modeWords, 200);
    const source = oneLine(r.source, 120);
    const at = typeof r.at === "number" && Number.isFinite(r.at) ? r.at : undefined;
    const expiresAt = typeof r.expiresAt === "number" && Number.isFinite(r.expiresAt) ? r.expiresAt : undefined;
    if (!id || !runnerId || !sessionId || !folder || !harness || !mode || !modeWords || !source || at === undefined || expiresAt === undefined) continue;
    // The runner refuses a first message with hidden characters; one that has them anyway isn't shown.
    if (typeof r.prompt !== "string" || !r.prompt.trim() || r.prompt.length > PEER_START_PROMPT_MAX || hasHidden(r.prompt)) continue;
    const opt = (k: string, max: number) => {
      const x = oneLine(r[k], max);
      return x ? { [k]: x } : {};
    };
    out.push({
      id,
      fromRunner: { id: runnerId, name: oneLine(r.fromRunner.name, 200) ?? runnerId },
      fromSession: { id: sessionId, title: oneLine(r.fromSession.title, 200) ?? "" },
      // Only the Mac passes requests on: `relayed` on anyone else's would name the Mac falsely.
      ...(r.relayed === true && runnerId === MAC_RUNNER_ID ? { relayed: true as const, ...relayedOrigin(r.origin) } : {}),
      folder,
      ...opt("worktree", 4096),
      harness,
      ...opt("model", 200),
      ...opt("effort", 40),
      mode,
      modeWords,
      ...opt("askerSays", 200),
      source,
      ...(r.apiKey === true ? { apiKey: true } : {}),
      ...opt("title", 200),
      prompt: r.prompt,
      at,
      expiresAt,
    });
  }
  return out;
}

/** A session an agent on another computer started (SessionSummary.startedFrom): who, from where. */
export interface StartedFrom {
  /** that computer's runner id and name */
  runnerId: string;
  computer: string;
  /** the starting session, as that computer names it */
  sessionId: string;
  title: string;
  /** the person approved it here; absent: the Mac started it on its host without asking */
  approved?: boolean;
}

/** Another runner of the person's, as the server names it to this one. */
export interface PeerRunner {
  id: string;
  name: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200;

/** A peer link frame, or null when it isn't one. Rebuilt from the fields that count. */
export function parsePeerFrame(v: unknown): PeerLinkFrame | null {
  if (!isObj(v) || !isId(v.rid)) return null;
  if (v.k === "req") return typeof v.op === "string" && OPS.has(v.op) && isObj(v.args) ? { k: "req", rid: v.rid, op: v.op as PeerLinkOp, args: v.args } : null;
  if (v.k === "res" && typeof v.ok === "boolean")
    return { k: "res", rid: v.rid, ok: v.ok, ...(v.data !== undefined ? { data: v.data } : {}), ...(typeof v.error === "string" ? { error: v.error.slice(0, 2000) } : {}) };
  return null;
}

/** The runners list the server sends, or null when it isn't one. */
export function parsePeerRunners(v: unknown): PeerRunner[] | null {
  if (!Array.isArray(v) || v.length > 100) return null;
  const out: PeerRunner[] = [];
  for (const r of v) {
    if (!isObj(r) || !isId(r.id) || typeof r.name !== "string") return null;
    out.push({ id: r.id, name: r.name.slice(0, 200) });
  }
  return out;
}

/** A session's name on another runner. */
export const remoteId = (sessionId: string, runnerId: string) => `${sessionId}@${runnerId}`;

/** A session name split into its session and, for another runner's, that runner (an id or a name). */
export function splitRemote(name: string): { sessionId: string; runner?: string } {
  const at = name.lastIndexOf("@");
  // Session ids have no "@" (`<harness>:<native id>`); a title may, so only `x@y` with a session-like x counts.
  if (at > 0 && /^[a-z]+:[\w.-]+$/.test(name.slice(0, at)) && name.length - at > 1) return { sessionId: name.slice(0, at), runner: name.slice(at + 1) };
  return { sessionId: name };
}
