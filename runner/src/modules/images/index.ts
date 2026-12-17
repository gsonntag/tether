// The images module (SPEC §10 "Images on the runner"): `localImage` reads an image a session's
// replies name by a path on this computer, for the browser to show (read.ts says what it will
// read: only the destination of an image or link in one of the session's replies, only an image by
// its bytes, only so big). A view op (shared/access.ts VIEW_OPS): someone who may read the session
// sees the images its replies show, and nothing the transcript doesn't name.

import { homedir } from "node:os";
import type { Module } from "..";
import { namedSources } from "../../../../shared/localImages";
import type { Msg } from "../../../../shared/transcript";
import { readLocalImage } from "./read";

/** Sessions whose replies' destinations are kept: one image's chunks don't each scan the transcript. */
const KEEP = 32;

export const imagesModule: Module = {
  name: "images",
  start(ctx) {
    // Per session: its destinations, for the transcript as it was (its length and last message).
    const named = new Map<string, { at: string; set: Set<string> }>();
    const namedIn = (id: string, messages: readonly Msg[]) => {
      const last = messages.at(-1);
      const at = `${messages.length}:${last?.id ?? ""}:${last?.parts.length ?? 0}:${last?.streaming ? 1 : 0}`;
      const had = named.get(id);
      if (had?.at === at) return had.set;
      const set = namedSources(messages);
      named.delete(id);
      named.set(id, { at, set });
      while (named.size > KEEP) named.delete(named.keys().next().value!);
      return set;
    };
    ctx.ops.register("localImage", async ({ sessionId, src, offset, version }) => {
      if (typeof sessionId !== "string" || !sessionId) throw new Error("sessionId is required.");
      const s = ctx.session(sessionId) ?? (await ctx.sessions.open(sessionId));
      const messages = (await ctx.sessions.messages?.(sessionId)) ?? [];
      return readLocalImage({ src, folder: s.summary.projectPath, home: homedir(), messages, named: namedIn(sessionId, messages), offset, version });
    });
  },
};
