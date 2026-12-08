// A history put into an OpenCode session (SPEC §15's native route, which a source change's carry
// and a private session's fork copy use too). OpenCode has no API for it, but its CLI does:
// `opencode import <file>` takes the JSON `opencode export` writes (`{info, messages: [{info, parts}]}`)
// and inserts it into its database, into the session already made for it (probed on 1.19.6: an
// existing session keeps its row and gets the messages; a running server sees them at once).
// It's run with the session's own store's environment: the person's, or the private host's folders.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PortableItem } from "../../../../shared/move";
import type { ImportRequest } from "../../core/adapter";
import { childEnv } from "../../childEnv";
import { HARNESS_BINS } from "../detect";
import { ocId } from "./client";
import { hostEnv, hostHome, hostHomeDir } from "./hostConfig";
import type { HostRef } from "./sources";

/** What a moved-in reply says produced it: no model of the session's (readers skip it). */
export const MOVED_MODEL = { providerID: "tether", modelID: "moved" };

/** The export-format document for a session's imported history. */
export function importDoc(r: ImportRequest, now = Date.now()) {
  let prev: string | undefined;
  const messages = r.items.map((item: PortableItem, i) => {
    const id = ocId("msg", now + i);
    const at = item.ts || now + i;
    const parts = [
      ...(item.text ? [{ id: ocId("prt", now + i), sessionID: r.nativeId, messageID: id, type: "text", text: item.text }] : []),
      ...(item.images ?? []).map((img, k) => ({ id: ocId("prt", now + i), sessionID: r.nativeId, messageID: id, type: "file", mime: img.mimeType, filename: `image-${i}-${k}`, url: `data:${img.mimeType};base64,${img.data}` })),
    ];
    const info =
      item.role === "user"
        ? { id, sessionID: r.nativeId, role: "user", time: { created: at }, agent: "build", model: MOVED_MODEL }
        : { id, sessionID: r.nativeId, role: "assistant", ...(prev ? { parentID: prev } : {}), time: { created: at, completed: at }, ...MOVED_MODEL, mode: "build", agent: "build", path: { cwd: r.projectPath, root: r.projectPath }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, finish: "stop" };
    if (item.role === "user") prev = id;
    return { info, parts };
  });
  return { info: { id: r.nativeId, slug: "moved", projectID: "global", directory: r.projectPath, title: r.title, version: "tether", time: { created: now, updated: now } }, messages };
}

/** Runs `opencode import` on the session's store. Throws when it fails. */
export async function runImport(r: ImportRequest, host: HostRef | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "tether-oc-import-"));
  const file = join(dir, "session.json");
  try {
    writeFileSync(file, JSON.stringify(importDoc(r)), { mode: 0o600 });
    if (host) mkdirSync(hostHomeDir(hostHome(host.id)), { recursive: true, mode: 0o700 });
    const env = host ? hostEnv(hostHome(host.id), "") : childEnv({ OPENCODE_DISABLE_AUTOUPDATE: "1" });
    const p = Bun.spawn([HARNESS_BINS.opencode, "import", file], { cwd: r.projectPath, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 120_000 });
    const [code, out] = await Promise.all([p.exited, new Response(p.stdout).text()]);
    if (code !== 0 || !out.includes(r.nativeId)) throw new Error(`OpenCode didn't import the history (${code}).`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
