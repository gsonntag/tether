// A one-shot side query (Adapter.ask: a commit message, a PR's text) on the session's own source: a
// throwaway session with every tool denied (OpenCode then offers the model no tools at all; probed on
// 1.19.6), one synchronous prompt (`POST /session/:id/message` answers with the reply), then the
// session is deleted. On OpenCode's own config, in the shared server with the config's model; on a
// Tether-managed source, in a throwaway private host on that credential, whose cost goes to the
// session's ledger and which is removed after.

import type { Adapter } from "../../core/adapter";
import { daemon } from "./daemon";
import { isOcSource } from "./gateway";
import { discardHost, hostCost, newHost } from "./sources";
import type { OcPart } from "./parts";
import type { OcClient } from "./client";

const NO_TOOLS = [{ permission: "*", pattern: "*", action: "deny" }];

export const opencodeAsk: NonNullable<Adapter["ask"]> = async (projectPath, prompt, opts) => {
  const keyed = opts.credential && opts.credential.source !== "subscription" ? opts.credential : undefined;
  if (keyed && !isOcSource(keyed.source)) throw new Error("OpenCode can't use that source.");
  const made = keyed ? await newHost(keyed, keyed.deployment) : undefined;
  try {
    return await askOn(made?.client ?? (await daemon()), projectPath, prompt, opts);
  } finally {
    if (made) {
      const { id: _, ...cost } = hostCost(made.host.id);
      opts.onCost?.(cost);
      await discardHost(made.host.id);
    }
  }
};

async function askOn(c: OcClient, projectPath: string, prompt: string, opts: { system: string; timeoutMs: number }): Promise<string> {
  const dir = { directory: projectPath };
  const s = await c.req<{ id?: string }>("POST", "/session", { ...dir, body: { title: "Tether one-shot", permission: NO_TOOLS } });
  if (!s?.id) throw new Error("OpenCode didn't make the session.");
  try {
    const r = await c.req<{ info?: { error?: { data?: { message?: string }; name?: string } }; parts?: OcPart[] }>("POST", `/session/${s.id}/message`, {
      ...dir,
      body: { parts: [{ type: "text", text: prompt }], system: opts.system, agent: "build" },
      timeoutMs: opts.timeoutMs,
    });
    if (r?.info?.error) throw new Error(`OpenCode: ${r.info.error.data?.message ?? r.info.error.name ?? "failed"}`);
    const text = (r?.parts ?? [])
      .filter((p) => p.type === "text" && !p.synthetic)
      .map((p) => p.text ?? "")
      .join("")
      .trim();
    if (!text) throw new Error("OpenCode gave no answer.");
    return text;
  } finally {
    await c.req("DELETE", `/session/${s.id}`, dir).catch(() => {});
  }
}
