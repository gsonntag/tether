// Tether's MCP server for OpenCode sessions (peers, SPEC §9a). OpenCode starts MCP servers per
// server instance from its config, not per session, so the server goes into the shared server's
// config (daemon.ts) under the wildcard identity `opencode:*`, and a plugin
// (plugin/tether.js, in every server Tether starts) adds each call's session to its arguments. Its tools are
// `<name>_<tool>` (`tether_tether_send`); the driver approves them without asking, and each
// prompt carries the instructions (`system`).

import type { ToolServer } from "../../core/adapter";
import { PEER_SERVER, PEER_TOOLS, NOTIFY_PERSON } from "../../../../shared/peers";
import { addConfig, daemon } from "./daemon";
import { getSession, quiet } from "./db";
import type { OcPart } from "./parts";
import { existingHost, hostOf, setHostExtra } from "./sources";
export { PLUGIN } from "./paths";

let current: ToolServer | undefined;

/** OpenCode's config for Tether's MCP server (the plugin that names sessions is always there). */
export function toolConfig(server: ToolServer): Record<string, unknown> {
  return { mcp: { [server.name]: { type: "local", command: [server.command, ...server.args], environment: server.env("opencode:*"), enabled: true, timeout: server.timeoutMs } } };
}

export function setToolServer(server: ToolServer): () => void {
  current = server;
  addConfig("tether-tools", toolConfig(server));
  // A private host started from now on gets it too, in its own config file.
  setHostExtra(() => (current ? toolConfig(current) : undefined));
  return () => {
    if (current !== server) return;
    current = undefined;
    addConfig("tether-tools", undefined);
  };
}

/** The server sessions get now; undefined when the peers module is off. */
export const toolServer = () => current;

/** Tether's tools by OpenCode's names for them (`<server>_<tool>`): only these, so a server of the person's named like Tether's isn't taken for it. */
export const tetherToolNames = (server = PEER_SERVER) => [...Object.values(PEER_TOOLS), NOTIFY_PERSON].map((t) => `${server}_${t}`);

/** Whether an OpenCode permission request is for one of Tether's own tools. */
export const isTetherTool = (permission: unknown) => {
  const s = current;
  return !!s && typeof permission === "string" && tetherToolNames(s.name).includes(permission);
};

/**
 * Whether a session is running a call of Tether's `tool` now: the plugin names the session a call
 * comes from, and this checks OpenCode itself has that session's call of it running, so a name
 * forged from elsewhere finds none unless that session happens to be making the same call. It
 * keeps sessions apart; it isn't a security boundary against code running as the same user (see
 * peers/server.ts). Asked of the main server, where live sessions run.
 */
export async function callingNow(nativeId: string, tool: string): Promise<boolean> {
  const name = `${current?.name ?? PEER_SERVER}_${tool}`;
  if (!tetherToolNames(current?.name ?? PEER_SERVER).includes(name)) return false;
  // A key's session runs on its private host; anyone else's on the main server.
  const host = hostOf(nativeId);
  const c = host ? await existingHost(host.id) : await daemon();
  if (!c) return false;
  const directory = quiet(() => getSession(nativeId))?.directory;
  const list = await c.req<{ parts?: OcPart[] }[]>("GET", `/session/${nativeId}/message`, { ...(directory ? { directory } : {}), query: { limit: "5" }, timeoutMs: 10_000 });
  return (Array.isArray(list) ? list : []).some((m) => (m?.parts ?? []).some((p) => p?.type === "tool" && p.tool === name && (p.state?.status === "running" || p.state?.status === "pending")));
}
