// An OpenCode plugin Tether adds to its shared server's config (tools.ts): every call of Tether's
// own MCP tools (`tether_<tool>`) carries the calling session's id in `_tetherSession`, put there
// by OpenCode's `tool.execute.before` hook after the model chose the arguments, so the model can't
// name another session. Tether's MCP server (modules/peers/mcp.ts) takes it out of the arguments.
// Plain JavaScript with no imports: OpenCode loads it as it is (probed on 1.19.6).
export const TetherSession = async () => ({
  "tool.execute.before": async (input, output) => {
    if (typeof input?.tool === "string" && input.tool.startsWith("tether_") && output?.args && typeof output.args === "object") output.args._tetherSession = input.sessionID;
  },
});
