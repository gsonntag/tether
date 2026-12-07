// A one-shot side query (Adapter.ask: a commit message, a PR's text) on OpenCode's own config: a
// throwaway session on the shared server with every tool denied (OpenCode then offers the model no
// tools at all; probed on 1.19.6), one synchronous prompt (`POST /session/:id/message` answers with
// the reply), then the session is deleted. Its model is the config's own (Default).

import type { Adapter } from "../../core/adapter";
import { daemon } from "./daemon";
import type { OcPart } from "./parts";

const NO_TOOLS = [{ permission: "*", pattern: "*", action: "deny" }];

export const opencodeAsk: NonNullable<Adapter["ask"]> = async (projectPath, prompt, opts) => {
  if (opts.credential && opts.credential.source !== "subscription") throw new Error("OpenCode answers only on its own config.");
  const c = await daemon();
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
};
