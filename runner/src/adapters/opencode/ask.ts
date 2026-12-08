// A one-shot side query (Adapter.ask: a commit message, a PR's text) on the session's source: a
// throwaway session with every tool denied (OpenCode then offers the model no tools at all; probed
// on 1.19.6), one synchronous prompt (`POST /session/:id/message` answers with the reply), then the
// session is deleted. Its model is the config's own (Default). It runs on the side server
// (daemon.ts), where no approval given in a live session can reach it.
//
// What it cost is reported first (`onCost`): deleting the session deletes its messages, so the
// usage scan won't see it. A prompt that runs out of time is aborted before the delete (deleting a
// busy session doesn't stop its turn), and the delete is tried again before giving up.
//
// On a Tether-managed source it runs on a throwaway private host on that credential instead
// (sources.ts), confirmed like any key session's before the prompt goes; its gateway's ledger is
// the cost, and the host is removed after.

import { reasonValue, type SessionCost } from "../../../../shared/costs";
import type { Adapter } from "../../core/adapter";
import type { OcClient } from "./client";
import { daemon } from "./daemon";
import { confirmHost } from "./driver";
import { isOcSource } from "./gateway";
import { discardHost, hostCost, newHost } from "./sources";
import { usedTokens, type OcMessage, type OcPart } from "./parts";

const NO_TOOLS = [{ permission: "*", pattern: "*", action: "deny" }];

/** The answer's cost as the ledger takes it: OpenCode's own figure; 0 for tokens used is a model it has no price for. */
export function askCost(info: OcMessage | undefined): SessionCost | undefined {
  if (!info) return undefined;
  const used = usedTokens(info.tokens) ?? 0;
  const cost = typeof info.cost === "number" && Number.isFinite(info.cost) && info.cost >= 0 ? info.cost : undefined;
  if (cost !== undefined && (cost > 0 || !used)) return { usd: cost, estimated: true, complete: true };
  if (!used && cost === undefined) return undefined;
  return { estimated: true, complete: false, reasons: [info.modelID ? `model:${reasonValue(info.modelID)}` : "no-usage"] };
}

/** What the session's answers cost so far (a prompt that ran out of time may still have spent). */
async function spent(c: OcClient, id: string, dir: { directory: string }): Promise<SessionCost | undefined> {
  const list = await c.req<{ info?: OcMessage }[]>("GET", `/session/${id}/message`, { ...dir, timeoutMs: 10_000 }).catch(() => undefined);
  const last = (Array.isArray(list) ? list : []).map((m) => m?.info).filter((m): m is OcMessage => m?.role === "assistant").at(-1);
  return askCost(last);
}

/**
 * Removes the throwaway session: when its prompt may still run, aborted first and what it spent
 * reported (the delete takes its messages with it); the delete tried a few times.
 */
async function discard(c: OcClient, id: string, dir: { directory: string }, running: boolean, onCost?: (c: SessionCost) => void) {
  if (running) {
    await c.req("POST", `/session/${id}/abort`, { ...dir, timeoutMs: 10_000 }).catch(() => {});
    const cost = onCost ? await spent(c, id, dir) : undefined;
    if (cost) onCost!(cost);
  }
  for (let i = 0; i < 3; i++) {
    try {
      await c.req("DELETE", `/session/${id}`, { ...dir, timeoutMs: 10_000 });
      return;
    } catch {
      await Bun.sleep(500 * (i + 1));
    }
  }
  console.warn(`opencode: the one-shot session ${id} couldn't be deleted`);
}

export const opencodeAsk: NonNullable<Adapter["ask"]> = async (projectPath, prompt, opts) => {
  const keyed = opts.credential && opts.credential.source !== "subscription" ? opts.credential : undefined;
  if (keyed && !isOcSource(keyed.source)) throw new Error("OpenCode can't use that source.");
  if (!keyed) return askOn(await daemon("side"), projectPath, prompt, opts, true);
  const made = await newHost(keyed, keyed.deployment);
  try {
    await confirmHost(made.client, made.host, projectPath);
    return await askOn(made.client, projectPath, prompt, opts, false);
  } finally {
    const { id: _, ...cost } = hostCost(made.host.id);
    opts.onCost?.(cost);
    await discardHost(made.host.id);
  }
};

async function askOn(c: OcClient, projectPath: string, prompt: string, opts: Parameters<NonNullable<Adapter["ask"]>>[2], ownCost: boolean): Promise<string> {
  const dir = { directory: projectPath };
  const s = await c.req<{ id?: string }>("POST", "/session", { ...dir, body: { title: "Tether one-shot", permission: NO_TOOLS } });
  if (!s?.id) throw new Error("OpenCode didn't make the session.");
  let running = true;
  try {
    const r = await c.req<{ info?: OcMessage; parts?: OcPart[] }>("POST", `/session/${s.id}/message`, {
      ...dir,
      body: { parts: [{ type: "text", text: prompt }], system: opts.system, agent: "build" },
      timeoutMs: opts.timeoutMs,
    });
    running = false;
    // On a key, the host's ledger says what it cost (reported by the caller).
    const cost = ownCost ? askCost(r?.info) : undefined;
    if (cost) opts.onCost?.(cost);
    if (r?.info?.error) throw new Error(`OpenCode: ${r.info.error.data?.message ?? r.info.error.name ?? "failed"}`);
    const text = (r?.parts ?? [])
      .filter((p) => p.type === "text" && !p.synthetic)
      .map((p) => p.text ?? "")
      .join("")
      .trim();
    if (!text) throw new Error("OpenCode gave no answer.");
    return text;
  } finally {
    // On a key the host's ledger is the cost (reported once, by the caller): not OpenCode's own figure too.
    await discard(c, s.id, dir, running, ownCost ? opts.onCost : undefined);
  }
}
