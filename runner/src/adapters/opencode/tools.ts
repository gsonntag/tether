// Tether's MCP server for OpenCode sessions (peers, SPEC §9a). OpenCode starts MCP servers per
// server instance from its config, not per session, so the server goes into the shared server's
// config (daemon.ts) under the wildcard identity `opencode:*`, and a plugin
// (plugin/tether.js, in every server Tether starts) adds each call's session to its arguments. Its tools are
// `<name>_<tool>` (`tether_tether_send`); the driver approves them without asking, and each
// prompt carries the instructions (`system`).

import type { ToolServer } from "../../core/adapter";
import { addConfig } from "./daemon";
import { setHostExtra } from "./sources";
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

/** Whether an OpenCode permission request is for one of Tether's own tools. */
export const isTetherTool = (permission: unknown) => {
  const s = current;
  return !!s && typeof permission === "string" && permission.startsWith(`${s.name}_`);
};
