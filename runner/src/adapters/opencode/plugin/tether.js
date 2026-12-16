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
//   host runs OpenCode with a HOME, XDG folders and npm settings of its own; its shells get the
//   person's back (TETHER_OC_HOME, TETHER_OC_RESTORE). (Any process of
//   the same user can still read the server's environment from /proc: this keeps them out of the
//   agent's ordinary reach.)
// - Tool gates (runner toolGate.ts, SPEC §10 Checkpoints): before each call, its tool, arguments,
//   session and call id go to the runner (TETHER_OC_GATE, a Unix socket, with TETHER_OC_GATE_TOKEN;
//   Bun only), with only the arguments' paths and command, never a file's content, and the time it
//   asked; the call waits for the answer: the runner takes a point of the files first. After it, the
//   same, not waited on for long. Always fails open: no runner, a slow one or any error, and the
//   call runs as it would have.

/** Tether's tools as OpenCode names them (`<server>_<tool>`); modules.test.ts keeps this in step with shared/peers.ts. Not exported: OpenCode calls every export as a plugin. */
const TETHER_TOOLS = ["tether_tether_sessions", "tether_tether_send", "tether_tether_ask", "tether_tether_broadcast", "tether_tether_start", "tether_tether_models", "tether_tether_archive", "tether_notify_person"];

/** Tether's own config, as it names it: its config file (daemon.ts), or its plugin inside inline config. */
const tethers = (name, value) =>
  name === "OPENCODE_SERVER_PASSWORD" || name === "OPENCODE_SERVER_USERNAME" || name.startsWith("TETHER_") ||
  (name === "OPENCODE_CONFIG" && /opencode-(daemon|side)\.config\.json$/.test(value ?? "")) ||
  (name === "OPENCODE_CONFIG_CONTENT" && (value ?? "").includes("/plugin/tether.js"));

/** Past this, an argument's value isn't sent (a file's whole new content): its key is, empty. */
const ARG_MAX = 4096;

/** The arguments whose values the runner reads: the paths a call names and the command it runs. */
const KEPT = new Set(["filePath", "file_path", "path", "notebook_path", "paths", "command", "cmd", "workdir", "cwd"]);

/**
 * What the runner needs of a call's arguments: the paths and command it names (every other key is
 * there, empty, for an unknown tool's kind), never a file's content. A patch: its file headers only.
 * Not exported (see TETHER_TOOLS).
 */
const slim = (args) => {
  const out = {};
  if (!args || typeof args !== "object") return out;
  for (const [k, v] of Object.entries(args)) {
    if (k === "patchText" && typeof v === "string") out[k] = v.split("\n").filter((l) => l.startsWith("*** ")).join("\n");
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (!KEPT.has(k)) out[k] = typeof v === "string" ? "" : Array.isArray(v) ? [] : v && typeof v === "object" ? {} : v;
    else if (typeof v === "string") out[k] = v.length <= ARG_MAX ? v : "";
    else if (v && typeof v === "object") {
      let n = Infinity;
      try {
        n = JSON.stringify(v).length;
      } catch {}
      out[k] = n <= ARG_MAX ? v : Array.isArray(v) ? [] : {};
    }
  }
  return out;
};

/** Tells the runner about a call (the tool gates), waiting at most `ms`; never throws. Not exported (see TETHER_TOOLS). */
const gate = async (phase, input, args, ms, error) => {
  const unix = process.env.TETHER_OC_GATE;
  const token = process.env.TETHER_OC_GATE_TOKEN;
  // Bun's fetch only: it reaches the runner's Unix socket. Any other runtime would ignore `unix`, so nothing is sent.
  if (typeof Bun === "undefined" || !unix || !token || typeof input?.tool !== "string" || typeof input?.sessionID !== "string") return;
  try {
    // A loopback host: should `unix` ever be ignored, the request stays on this machine.
    const res = await fetch("http://localhost/tool-gate", {
      unix,
      method: "POST",
      headers: { "content-type": "application/json" },
      // `at`: when the call asked, for the runner's wait (a point done later than that is late).
      body: JSON.stringify({ token, phase, sessionID: input.sessionID, callID: input.callID, tool: input.tool, args: slim(args), at: Date.now(), ...(error ? { error: true } : {}) }),
      signal: AbortSignal.timeout(ms),
    });
    await res.body?.cancel?.();
  } catch {}
};

export const Tether = async () => ({
  "tool.execute.before": async (input, output) => {
    if (typeof input?.tool === "string" && TETHER_TOOLS.includes(input.tool) && output?.args && typeof output.args === "object") output.args._tetherSession = input.sessionID;
    // The runner waits up to 3 s for its point; a little more for the trip.
    else await gate("before", input, output?.args, 5000);
  },
  "tool.execute.after": async (input, output) => {
    if (typeof input?.tool === "string" && !TETHER_TOOLS.includes(input.tool)) await gate("after", input, input?.args, 1000, output?.metadata?.error === true);
  },
  "shell.env": async (_input, output) => {
    if (!output || typeof output !== "object") return;
    output.env ??= {};
    const home = process.env.TETHER_OC_HOME;
    let restore = {};
    try {
      restore = JSON.parse(process.env.TETHER_OC_RESTORE ?? "{}") ?? {};
    } catch {}
    for (const [name, value] of Object.entries(process.env)) if (tethers(name, value)) output.env[name] = "";
    // A private host's: the person's HOME, XDG folders and npm settings, not the host's.
    if (home) output.env.HOME = home;
    for (const [name, value] of Object.entries(restore)) if (typeof value === "string" && /^(XDG_(CONFIG|DATA|STATE|CACHE)_HOME|npm_config_cache|npm_config_prefer_offline)$/.test(name)) output.env[name] = value;
  },
});
