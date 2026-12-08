// What Tether's MCP server (mcp.ts) passes on of a call: its arguments and its metadata. OpenCode
// names its session in the arguments (its plugin, adapters/opencode/plugin/tetherSession.js): moved
// to the metadata, where the runner reads a wildcard caller's session (server.ts callerOf).

export function withSession(params: any): { args: Record<string, unknown>; meta: Record<string, unknown> } {
  const { _tetherSession, ...args } = (params?.arguments ?? {}) as Record<string, unknown>;
  const meta = { ...(params?._meta ?? {}) } as Record<string, unknown>;
  if (typeof _tetherSession === "string") meta.tetherSession = _tetherSession;
  return { args, meta };
}
