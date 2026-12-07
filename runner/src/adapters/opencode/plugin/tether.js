// The OpenCode plugin Tether adds to every OpenCode server it starts (daemon.ts, privateHost.ts).
// Plain JavaScript with no imports: OpenCode loads it as it is (probed on 1.19.6).
//
// - Tether's own MCP tools (`tether_<tool>`): each call carries the calling session's id in
//   `_tetherSession`, put there by `tool.execute.before` after the model chose the arguments, so the
//   model can't name another session. Tether's MCP server (modules/peers/mcp.ts) takes it out again.
// - Shells the agent runs (its bash tool, `!` commands, terminals): the server's password, Tether's
//   config and anything TETHER_* are blanked in their environment (`shell.env`), so a command can't
//   read them there. (Any process of the same user can still read the server's own environment from
//   /proc; this keeps them out of the agent's ordinary reach.)
const SECRET = /^(TETHER_|OPENCODE_SERVER_PASSWORD$|OPENCODE_SERVER_USERNAME$|OPENCODE_CONFIG_CONTENT$|OPENCODE_CONFIG$)/;

export const Tether = async () => ({
  "tool.execute.before": async (input, output) => {
    if (typeof input?.tool === "string" && input.tool.startsWith("tether_") && output?.args && typeof output.args === "object") output.args._tetherSession = input.sessionID;
  },
  "shell.env": async (_input, output) => {
    if (!output || typeof output !== "object") return;
    output.env ??= {};
    for (const name of Object.keys(process.env)) if (SECRET.test(name)) output.env[name] = "";
  },
});
