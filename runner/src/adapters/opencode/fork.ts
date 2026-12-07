// Forking an OpenCode session (SPEC §16): the server's own `POST /session/:id/fork` (probed on
// 1.19.6). It copies the messages **before** `messageID` (all of them without it) into a new
// session with new ids, starts no turn, and leaves the original untouched. So "Fork from here" at a
// transcript message (an OpenCode message id) passes the message that follows it.
//
// A side chat's fork (§16a) gets the read-only rules (modes.ts) before anything runs in it.

import type { AdapterFork, ForkRequest } from "../../core/adapter";
import { daemon } from "./daemon";
import { getSession, rawHistory } from "./db";
import { readOnlyRules } from "./modes";

/** The message a fork through `upTo` stops before; undefined to take them all. Throws when `upTo` isn't one of them. */
export function forkBefore(ids: string[], upTo: string | undefined): string | undefined {
  if (!upTo) return undefined;
  const i = ids.indexOf(upTo);
  if (i < 0) throw new Error("That message can't be forked from. Fork from a later reply.");
  return ids[i + 1];
}

async function discard(nativeId: string) {
  const c = await daemon();
  const s = getSession(nativeId);
  await c.req("DELETE", `/session/${nativeId}`, s ? { directory: s.directory } : {}).catch(() => {});
}

export const opencodeFork: AdapterFork = {
  discard: (nativeId) => discard(nativeId),

  async fork({ nativeId, projectPath, upTo, title, readOnly }: ForkRequest) {
    const all = rawHistory(nativeId);
    if (!all.length) throw new Error("Nothing to fork yet.");
    const at = forkBefore(all.map((m) => m.info.id), upTo);
    const kept = at ? all.findIndex((m) => m.info.id === at) : all.length;
    const last = all[kept - 1];
    if (last?.info.role === "assistant" && !last.info.time?.completed && !last.info.error) throw new Error("That turn hasn't finished.");
    const c = await daemon();
    const dir = { directory: projectPath };
    const r = await c.req<{ id?: string }>("POST", `/session/${nativeId}/fork`, { ...dir, body: at ? { messageID: at } : {} });
    const id = r?.id;
    if (!id) throw new Error("OpenCode didn't make the fork.");
    try {
      await c.req("PATCH", `/session/${id}`, { ...dir, body: { title, ...(readOnly ? { permission: readOnlyRules() } : {}) } });
      const got = await c.req<unknown[]>("GET", `/session/${id}/message`, dir);
      if (!Array.isArray(got) || got.length !== kept) throw new Error("The fork didn't read back as the conversation.");
    } catch (e) {
      await discard(id);
      throw e;
    }
    return id;
  },
};
