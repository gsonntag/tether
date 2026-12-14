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

/** `list`: the sessions it can be messaged at; `deliver`: a message or a question for one of them. */
export type PeerLinkOp = "list" | "deliver";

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
  if (v.k === "req") return (v.op === "list" || v.op === "deliver") && isObj(v.args) ? { k: "req", rid: v.rid, op: v.op, args: v.args } : null;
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
