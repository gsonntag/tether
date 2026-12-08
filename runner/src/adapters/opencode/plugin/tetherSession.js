// An OpenCode plugin Tether adds to its shared server's config (tools.ts):
// - every call of Tether's own MCP tools carries the calling session's id in `_tetherSession`, put
//   there by OpenCode's `tool.execute.before` hook after the model chose the arguments, so the model
//   can't name another session. Tether's MCP server (modules/peers/mcp.ts) takes it out of the
//   arguments, and the runner checks that session is really making that call (peers/server.ts).
// - commands the agent runs (the bash tool, `!` commands, terminals) don't get the server's
//   password or its inline config (which holds the peers token) in their environment:
//   `shell.env` blanks them. That keeps them out of casual reach (an `env` in a transcript), not a
//   boundary: a command running as the same user can still read the server's /proc/<pid>/environ.
// Plain JavaScript with no imports: OpenCode loads it as it is (probed on 1.19.6).

/** Tether's tools as OpenCode names them (`<server>_<tool>`); modules.test.ts keeps this in step with shared/peers.ts. Not exported: OpenCode calls every export as a plugin. */
const TETHER_TOOLS = ["tether_tether_sessions", "tether_tether_send", "tether_tether_ask", "tether_tether_broadcast", "tether_tether_start", "tether_tether_models", "tether_tether_archive", "tether_text_person"];

/** What a command the agent runs mustn't inherit from the server. */
const HIDDEN_ENV = ["OPENCODE_CONFIG_CONTENT", "OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME"];

export const TetherSession = async () => ({
  "tool.execute.before": async (input, output) => {
    if (typeof input?.tool === "string" && TETHER_TOOLS.includes(input.tool) && output?.args && typeof output.args === "object") output.args._tetherSession = input.sessionID;
  },
  "shell.env": async (_input, output) => {
    if (!output || typeof output !== "object") return;
    output.env ??= {};
    for (const k of HIDDEN_ENV) output.env[k] = "";
  },
});
