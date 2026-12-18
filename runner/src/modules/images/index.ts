// The images module (SPEC §10 "Images on the runner"): `localImage` reads an image a session's
// replies name by a path on this computer, for the browser to show (read.ts says what it will
// read: only the destination of an image or link in one of the session's replies, only an image by
// its bytes, only so big). A view op (shared/access.ts VIEW_OPS): someone who may read the session
// sees the images its replies show, and nothing the transcript doesn't name.

import { homedir } from "node:os";
import type { Module } from "..";
import { namedSources } from "../../../../shared/localImages";
import { readLocalImage } from "./read";

export const imagesModule: Module = {
  name: "images",
  start(ctx) {
    // Each reply text part's destinations: a part is replaced, never changed, when its text changes (core/transcript.ts).
    const known = new WeakMap<object, string[]>();
    ctx.ops.register("localImage", async ({ sessionId, src, offset, version }) => {
      if (typeof sessionId !== "string" || !sessionId) throw new Error("sessionId is required.");
      const s = ctx.session(sessionId) ?? (await ctx.sessions.open(sessionId));
      const messages = (await ctx.sessions.messages?.(sessionId)) ?? [];
      return readLocalImage({ src, folder: s.summary.projectPath, home: homedir(), messages, named: namedSources(messages, known), offset, version });
    });
  },
};
