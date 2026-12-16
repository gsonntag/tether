// The session ops browsers call (shared/protocol.ts Ops), wired to the core. Arguments come off
// the wire: each handler checks what it reads.

import { randomUUID } from "node:crypto";
import { exportName, transcriptMarkdown } from "../../../shared/export";
import { defang } from "../../../shared/fromTether";
import { MESSAGE_TEXT_MAX } from "../../../shared/limits";
import { isBillingSource } from "../../../shared/credentials";
import type { WorktreeCleanup } from "../../../shared/protocol";
import type { HarnessId } from "../../../shared/transcript";
import type { LiveControl } from "./live";
import type { OpRegistry } from "./ops";
import { CloneJobs, listFolders } from "./addProject";
import { checkFolder, type SessionCore } from "./sessions";

const str = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !v) throw new Error(`${what} is required.`);
  return v;
};
const optStr = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const optNum = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const harness = (v: unknown): HarnessId => (v === "codex" || v === "antigravity" || v === "opencode" ? v : v === "claude" || v === undefined ? "claude" : (str(undefined, "A known harness") as never));

/** An exported transcript's slice, in characters: well under a frame (shared/limits.ts) even escaped. */
const EXPORT_CHUNK = 256 * 1024;
/** Downloads held at once (each a whole transcript): the oldest goes first. */
const EXPORTS_MAX = 8;

/** How long an archive with "remove" waits for the cleanup's word before answering `slow`. */
export const CLEANUP_WAIT_MS = 30_000;

/** The next worktreeCleaned word on `id`, `slow` past `ms`; `off` stops listening. */
function cleanupWord(core: SessionCore, id: string, ms: number): { done: Promise<WorktreeCleanup>; off: () => void } {
  let off = () => {};
  const done = new Promise<WorktreeCleanup>((resolve) => {
    const timer = setTimeout(() => resolve({ slow: true }), ms);
    const unsub = core.o.bus.on("worktreeCleaned", ({ sessionId, removed, why }) => {
      if (sessionId !== id) return;
      clearTimeout(timer);
      resolve({ ...(removed !== undefined ? { removed } : {}), ...(why ? { why } : {}) });
    });
    off = () => {
      clearTimeout(timer);
      unsub();
    };
  });
  return { done, off };
}

export function registerSessionOps(ops: OpRegistry, core: SessionCore, live: LiveControl, cleanupWaitMs = CLEANUP_WAIT_MS) {
  ops.register("renameSession", async (a) => {
    const s = await core.open(str(a.sessionId, "sessionId"));
    const title = str(a.title, "A title").trim();
    if (!title || title.length > 200 || /[\x00-\x1f\x7f]/.test(title)) throw new Error("Use a title of 1–200 characters.");
    core.o.prefs.set(s.id, { title });
    core.o.prefs.flush();
    core.touch(s, { title });
    return null;
  });
  ops.register("setSessionArchived", async (a) => {
    if (typeof a.archived !== "boolean") throw new Error("archived must be true or false.");
    if (a.worktree !== undefined && a.worktree !== "remove" && a.worktree !== "keep") throw new Error('worktree must be "remove" or "keep".');
    const s = await core.open(str(a.sessionId, "sessionId"));
    const worktree = a.archived ? a.worktree : undefined;
    // "remove": the answer says what the cleanup decided (the worktrees module's word), so the person sees why one stays.
    const cleaned = worktree === "remove" && core.o.prefs.get(s.id).worktree ? cleanupWord(core, s.id, cleanupWaitMs) : undefined;
    try {
      const changed = await core.setArchived(s, a.archived, worktree, `person: ${typeof a.via === "string" && a.via ? a.via : "app"}`);
      if (!cleaned || !changed) return null;
      return { worktree: await cleaned.done };
    } finally {
      cleaned?.off();
    }
  });
  ops.register("pinSession", async (a) => {
    if (typeof a.pinned !== "boolean") throw new Error("pinned must be true or false.");
    const id = str(a.sessionId, "sessionId");
    // A pinned session that's gone from its harness can still be unpinned.
    const s = await core.open(id).catch((e) => {
      if (a.pinned || !core.o.prefs.get(id).pinned) throw e;
    });
    if (s) await core.setPinned(s, a.pinned);
    else core.dropPin(id);
    return null;
  });
  ops.register("setRetryThrottled", async (a) => {
    if (typeof a.on !== "boolean") throw new Error("on must be true or false.");
    await live.setRetryThrottled(str(a.sessionId, "sessionId"), a.on);
    return null;
  });
  ops.register("listProjects", async () => ({ projects: await core.listProjects() }));
  ops.register("listSessions", (a) =>
    core.listSessions({ projectPath: optStr(a.projectPath), parentSessionId: optStr(a.parentSessionId), sideOf: optStr(a.sideOf), query: optStr(a.query), limit: optNum(a.limit) }),
  );
  ops.register("subscribe", (a, ctx) => core.subscribe(str(a.sessionId, "sessionId"), optNum(a.limit), ctx.upstream));
  ops.register("history", async (a) => core.history(await core.open(str(a.sessionId, "sessionId")), str(a.before, "before"), optNum(a.limit)));
  const exports = new Map<string, { sessionId: string; name: string; text: string; timer: ReturnType<typeof setTimeout> }>();
  ops.register("exportTranscript", async (a) => {
    const sessionId = str(a.sessionId, "sessionId");
    const s = await core.open(sessionId);
    let e = typeof a.exportId === "string" ? exports.get(a.exportId) : undefined;
    if (a.exportId !== undefined && e?.sessionId !== sessionId) throw new Error("That download has expired. Type /export again.");
    let exportId = a.exportId as string;
    if (!e) {
      await core.load(s);
      const at = Date.now();
      const text = transcriptMarkdown(s.transcript?.messages ?? [], { title: s.summary.title, harness: s.summary.harness, projectPath: s.summary.projectPath, at });
      exportId = randomUUID();
      // One download per session at a time (a new /export replaces the last), and a few in all:
      // each holds a whole transcript.
      for (const [k, x] of exports)
        if (x.sessionId === sessionId || exports.size >= EXPORTS_MAX) {
          clearTimeout(x.timer);
          exports.delete(k);
        }
      e = { sessionId, name: exportName(s.summary.title, at), text, timer: setTimeout(() => exports.delete(exportId), 60_000) };
      e.timer.unref?.();
      exports.set(exportId, e);
    }
    const offset = Math.max(0, Math.floor(optNum(a.offset) ?? 0));
    const chunk = e.text.slice(offset, offset + EXPORT_CHUNK);
    const done = offset + chunk.length >= e.text.length;
    if (done) {
      clearTimeout(e.timer);
      exports.delete(exportId);
    }
    return { exportId, name: e.name, chunk, done };
  });
  ops.register("answerCommand", async (a) => {
    if (typeof a.run !== "boolean") throw new Error("run must be true or false.");
    await live.answerCommand(str(a.sessionId, "sessionId"), str(a.msgId, "msgId"), a.run, typeof a.clientId === "string" && a.clientId ? a.clientId.slice(0, 100) : undefined);
    return null;
  });
  ops.register("fullPart", async (a) => core.fullPart(await core.open(str(a.sessionId, "sessionId")), str(a.msgId, "msgId"), optNum(a.part) ?? -1, optNum(a.offset)));
  ops.register("listModels", (a) => live.listModels(harness(a.harness), optStr(a.sessionId)));
  ops.register("listCommands", async (a) => ({ commands: await live.commands.list(str(a.sessionId, "sessionId")) }));
  // A draft's menu (SPEC §9 Commands): the folder's, with no session (RunnerInfo.folderCommands).
  ops.register("listFolderCommands", async (a) => ({ commands: await live.commands.folder(harness(a.harness), str(a.projectPath, "A folder"), isBillingSource(a.source) ? a.source : undefined) }));
  ops.register("newSession", (a) =>
    live.newSession({ harness: harness(a.harness), projectPath: str(a.projectPath, "A folder"), model: optStr(a.model), effort: optStr(a.effort), permissionMode: optStr(a.permissionMode), terminal: a.terminal === true, createFolder: a.createFolder === true, source: a.source }, true),
  );
  ops.register("checkFolder", (a) => checkFolder(str(a.projectPath, "A folder")));
  ops.register("listFolders", (a) => listFolders(str(a.path, "A folder")));
  const clones = new CloneJobs();
  ops.register("cloneRepo", (a) => clones.start(str(a.repo, "A repo"), str(a.path, "A folder")));
  ops.register("cloneStatus", (a) => clones.status(str(a.cloneId, "cloneId")));
  ops.register("activeClones", () => ({ clones: clones.active() }));
  ops.register("cancelClone", (a) => (clones.cancel(str(a.cloneId, "cloneId")), null));
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  // What a person types never passes for one of Tether's own messages (shared/fromTether.ts).
  const typed = (v: unknown) => defang(text(v));
  /** Attachments a message names, checked against the session's own folder (a subagent's: its main session's too). */
  const files = async (sessionId: string, list: unknown) => {
    if (list === undefined) return [];
    const s = await core.open(sessionId);
    return live.attachments.check([sessionId, ...(s.summary.parentSessionId ? [s.summary.parentSessionId] : [])], list);
  };
  ops.register("send", async (a) => {
    const id = str(a.sessionId, "sessionId");
    const list = await files(id, a.attachments);
    await live.send(id, typed(a.text), list, { stop: a.stop === true, ...(typeof a.clientId === "string" && a.clientId ? { clientId: a.clientId.slice(0, 100) } : {}) });
    live.attachments.markUsed(list);
    return null;
  });
  const clientIdOf = (a: Record<string, unknown>) => (typeof a.clientId === "string" && a.clientId ? { clientId: a.clientId.slice(0, 100) } : {});
  ops.register("steer", async (a) => {
    const id = str(a.sessionId, "sessionId");
    const list = await files(id, a.attachments);
    await live.steer(id, typed(a.text), list, clientIdOf(a));
    live.attachments.markUsed(list);
    return null;
  });
  ops.register("queue", async (a) => {
    const id = str(a.sessionId, "sessionId");
    const s = await core.open(id);
    const t = typed(a.text);
    // A command Tether answers takes no files, whenever it would go (now, after the turn, or at a
    // time): refused before it waits, so nothing attached is dropped later.
    if (!s.summary.parentSessionId) live.commands.refuseAttachments(s, t, Array.isArray(a.attachments) ? a.attachments.length : 0);
    // Diff, Copy, /status and the like change nothing: answered now, not after the turn (SPEC §9 Commands).
    if ((a.at === undefined || a.at === null) && s.state.status !== "idle" && !s.summary.parentSessionId && !core.o.prefs.get(id).sideOf && live.commands.instant(s, t)) {
      await live.commands.run(s, t, clientIdOf(a));
      return { id: "" };
    }
    const list = await files(id, a.attachments);
    const r = await live.queue.add(id, typed(a.text), list, { ...(a.at === undefined || a.at === null ? {} : { at: a.at as number }), ...clientIdOf(a) });
    live.attachments.markUsed(list);
    return r;
  });
  ops.register("editQueued", async (a) => (await live.queue.edit(str(a.sessionId, "sessionId"), str(a.id, "id"), typed(a.text), a.at === undefined || a.at === null ? undefined : (a.at as number)), null));
  ops.register("cancelQueued", async (a) => (await live.queue.cancel(str(a.sessionId, "sessionId"), str(a.id, "id")), null));
  ops.register("scheduleQueued", async (a) => (await live.queue.schedule(str(a.sessionId, "sessionId"), str(a.id, "id"), a.at === null ? null : (a.at as number)), null));
  ops.register("moveQueued", async (a) => (await live.queue.move(str(a.sessionId, "sessionId"), str(a.id, "id"), optNum(a.to) ?? 0), null));
  ops.register("resumeQueue", async (a) => (await live.queue.resume(str(a.sessionId, "sessionId")), null));
  ops.register("uploadAttachment", async (a) => {
    const id = str(a.sessionId, "sessionId");
    // The session must exist: nothing is written for a made-up id.
    await core.open(id);
    return live.attachments.receive({ sessionId: id, uploadId: str(a.uploadId, "uploadId"), name: text(a.name), mimeType: text(a.mimeType), size: optNum(a.size) ?? 0, offset: optNum(a.offset) ?? -1, data: text(a.data) });
  });
  ops.register("setRead", async (a) => (live.read.set(str(a.sessionId, "sessionId"), a.read === false), null));
  ops.register("interrupt", async (a) => (await live.interrupt(str(a.sessionId, "sessionId")), null));
  ops.register("retryNow", async (a) => (await live.retryNow(str(a.sessionId, "sessionId")), null));
  ops.register("cancelRetry", async (a) => (await live.cancelRetry(str(a.sessionId, "sessionId")), null));
  ops.register("backgroundSubagent", async (a) => (await live.backgroundSubagent(str(a.sessionId, "sessionId"), str(a.toolId, "toolId")), null));
  ops.register("stopBackground", async (a) => (await live.stopBackground(str(a.sessionId, "sessionId")), null));
  ops.register("setModel", async (a) => (await live.setModel(str(a.sessionId, "sessionId"), str(a.model, "model")), null));
  ops.register("setEffort", async (a) => (await live.setEffort(str(a.sessionId, "sessionId"), str(a.effort, "effort")), null));
  ops.register("setPermissionMode", async (a) => (await live.setPermissionMode(str(a.sessionId, "sessionId"), str(a.mode, "mode")), null));
  ops.register("answerRequest", async (args) => {
    const a = args as Record<string, unknown>;
    // A plan's feedback (a reason) and notes can be long: as long as a message.
    const long = (v: unknown) => (typeof v === "string" ? defang(v.slice(0, MESSAGE_TEXT_MAX)) : undefined);
    const reason = long(a.reason);
    const notes = long(a.notes);
    const answers = Array.isArray(a.answers) ? (a.answers as unknown[]).slice(0, 20).map((x) => (typeof x === "string" ? x.slice(0, 8000) : "")) : undefined;
    const answer = a.allow === true ? { allow: true as const, ...(answers ? { answers } : {}), ...(optStr(a.mode) ? { mode: optStr(a.mode) } : {}), ...(notes?.trim() ? { notes } : {}) } : { allow: false as const, ...(reason ? { reason } : {}) };
    await live.answerRequest(str(a.sessionId, "sessionId"), str(a.requestId, "requestId"), answer);
    return null;
  });
}
