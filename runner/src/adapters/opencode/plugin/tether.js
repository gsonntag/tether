// The OpenCode plugin Tether adds to every OpenCode server it starts (daemon.ts, privateHost.ts).
// Plain JavaScript with no imports: OpenCode loads it as it is (probed on 1.19.6).
//
// - Tether's own MCP tools: each call carries the calling session's id in `_tetherSession`, put
//   there by `tool.execute.before` after the model chose the arguments, so the model can't name
//   another session. Tether's MCP server (modules/peers/mcp.ts) takes it out of the arguments, and
//   the runner checks that session is really making that call (peers/server.ts).
// - Shells the agent runs (its bash tool, `!` commands, terminals): what Tether gave the server is
//   blanked in their environment (`shell.env`): its password, Tether's config (the peers token) and
//   anything TETHER_*; the person's own OPENCODE_CONFIG / OPENCODE_CONFIG_CONTENT stay. A private
//   host runs OpenCode with a HOME of its own; its shells get the person's HOME back. (Any process of
//   the same user can still read the server's environment from /proc: this keeps them out of the
//   agent's ordinary reach.)

/** Tether's tools as OpenCode names them (`<server>_<tool>`); modules.test.ts keeps this in step with shared/peers.ts. Not exported: OpenCode calls every export as a plugin. */
const TETHER_TOOLS = ["tether_tether_sessions", "tether_tether_send", "tether_tether_ask", "tether_tether_broadcast", "tether_tether_start", "tether_tether_models", "tether_tether_archive", "tether_text_person"];

/** Tether's own config, as it names it: its config file (daemon.ts), or its plugin inside inline config. */
const tethers = (name, value) =>
  name === "OPENCODE_SERVER_PASSWORD" || name === "OPENCODE_SERVER_USERNAME" || name.startsWith("TETHER_") ||
  (name === "OPENCODE_CONFIG" && /opencode-(daemon|side)\.config\.json$/.test(value ?? "")) ||
  (name === "OPENCODE_CONFIG_CONTENT" && (value ?? "").includes("/plugin/tether.js"));

export const Tether = async () => ({
  "tool.execute.before": async (input, output) => {
    if (typeof input?.tool === "string" && TETHER_TOOLS.includes(input.tool) && output?.args && typeof output.args === "object") output.args._tetherSession = input.sessionID;
  },
  "shell.env": async (_input, output) => {
    if (!output || typeof output !== "object") return;
    output.env ??= {};
    const home = process.env.TETHER_OC_HOME;
    for (const [name, value] of Object.entries(process.env)) if (tethers(name, value)) output.env[name] = "";
    if (home) output.env.HOME = home;
  },
});
