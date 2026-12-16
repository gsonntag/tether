export {};

// A stand-in for `agy acp` in tests: just enough of Antigravity's ACP server (shapes recorded from
// 1.5.13) to drive a session. A prompt containing "permission" asks to run a command; "wait" runs
// until cancelled; "edit and run" edits a.txt and runs a command that writes made.txt, each call
// through the hooks of the folders given with `--add-dir` (hooks.json as 1.5.32 runs them);
// anything else answers "pong". `--version` prints FAKE_AGY_VERSION (1.5.32).

if (process.argv.includes("--version")) {
  console.log(`agy ${process.env.FAKE_AGY_VERSION ?? "1.5.32"}`);
  process.exit(0);
}

/** The folders given with `--add-dir`: their `.agents/hooks.json` hooks run. */
const addDirs = process.argv.flatMap((a, i, all) => (all[i - 1] === "--add-dir" ? [a] : []));

/**
 * Runs the hooks for one event and tool, as Antigravity does: each matching command through `sh -c`
 * in its folder, the input on stdin, awaited; its stdout parsed. Returns whether one denied the call.
 */
async function runHooks(event: "PreToolUse" | "PostToolUse", input: Record<string, unknown>, tool: string): Promise<boolean> {
  let denied = false;
  for (const dir of addDirs) {
    let spec: any;
    try {
      spec = JSON.parse(await Bun.file(`${dir}/.agents/hooks.json`).text());
    } catch {
      continue;
    }
    for (const hook of Object.values<any>(spec)) {
      if (hook?.enabled === false) continue;
      for (const group of hook?.[event] ?? []) {
        const m = group.matcher ?? "";
        if (m !== "*" && m !== "" && !new RegExp(`^(?:${m})$`).test(tool)) continue;
        for (const h of group.hooks ?? []) {
          const proc = Bun.spawn(["sh", "-c", h.command], { cwd: dir, env: process.env, stdin: new Blob([JSON.stringify({ ...input, hookEventName: event })]), stdout: "pipe", stderr: "ignore" });
          const timer = setTimeout(() => proc.kill(), (h.timeout ?? 30) * 1000);
          const out = await new Response(proc.stdout).text();
          await proc.exited;
          clearTimeout(timer);
          hookOutputs.push(out);
          try {
            if (JSON.parse(out)?.decision === "deny") denied = true;
          } catch {}
        }
      }
    }
  }
  return denied;
}
/** What the hooks printed, for tests to read back ("hooks?"). */
const hookOutputs: string[] = [];
let loadedCwd = process.cwd();

/** One tool call as Antigravity makes it: card, PreToolUse, the work, card done, PostToolUse. */
async function call(sid: string, id: string, name: string, kind: string, args: Record<string, unknown>, work: () => Promise<string>) {
  const c = { toolCallId: id, name, kind, title: name, rawInput: args, args };
  update(sid, { sessionUpdate: "tool_call", ...c, status: "in_progress" });
  const base = { conversationId: sid, rootConversationId: sid, cwd: loadedCwd, workspacePaths: [loadedCwd, ...addDirs], modelName: "fake", toolCall: { id, name, args } };
  if (await runHooks("PreToolUse", base, name)) {
    update(sid, { sessionUpdate: "tool_call_update", ...c, status: "failed", rawOutput: { output: "denied by a hook" } });
    return;
  }
  const result = await work();
  update(sid, { sessionUpdate: "tool_call_update", ...c, status: "completed", rawOutput: { output: result } });
  await runHooks("PostToolUse", { ...base, error: "", result }, name);
}

const config = (model: string, effort: string, mode: string) => [
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: model,
    options: [
      { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Thinking)" },
      { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
    ],
  },
  ...(model === "gpt-oss-120b-medium"
    ? []
    : [{ id: "thought_level", category: "thought_level", type: "select", currentValue: effort, options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] }]),
  { id: "mode", category: "mode", type: "select", currentValue: mode, options: [{ value: "default", name: "Default" }, { value: "accept-edits", name: "Accept edits" }, { value: "plan", name: "Plan" }] },
];
const availableModels = [
  { modelId: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
  { modelId: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
  { modelId: "claude-sonnet-4-6-low", name: "Claude Sonnet 4.6 (Low)" },
  { modelId: "claude-sonnet-4-6-high", name: "Claude Sonnet 4.6 (High)" },
  { modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
];
let model = "gemini-3.8-flash";
let effort = "high";
let mode = "default";
const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
const update = (sessionId: string, u: unknown) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const waiting = new Map<string, (r: any) => void>();
let cancel: (() => void) | undefined;

/** What the last session/load carried (MCP servers, _meta), for tests to read back. */
let loaded: any;

async function prompt(id: number, p: any) {
  const sid = p.sessionId;
  const text: string = p.prompt?.[0]?.text ?? "";
  update(sid, { sessionUpdate: "usage_update", used: 10000, size: 1048576 });
  if (text.includes("permission")) {
    const call = { toolCallId: "call_1", name: "run_command", kind: "execute", title: "echo hi", rawInput: { CommandLine: "echo hi" } };
    update(sid, { sessionUpdate: "tool_call", ...call, status: "in_progress" });
    const answer = await new Promise<any>((ok) => {
      waiting.set("p1", ok);
      out({ jsonrpc: "2.0", id: "p1", method: "session/request_permission", params: { sessionId: sid, toolCall: { sessionUpdate: "tool_call", ...call, status: "pending" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
    });
    const allowed = answer?.outcome?.optionId === "allow";
    update(sid, { sessionUpdate: "tool_call_update", ...call, status: allowed ? "completed" : "failed", rawOutput: { output: allowed ? "hi" : "denied" } });
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: allowed ? "ran it" : "skipped" } });
    return out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
  if (text.includes("edit and run")) {
    const a = `${loadedCwd}/a.txt`;
    await call(sid, "call_e1", "edit_file", "edit", { Path: a, Target: "hello", Replacement: "hi" }, async () => {
      await Bun.write(a, (await Bun.file(a).text()).replace("hello", "hi"));
      return `Made 1 replacement in ${a}`;
    });
    await call(sid, "call_r1", "run_command", "execute", { CommandLine: "echo made > made.txt", WaitMsBeforeAsync: 5000 }, async () => {
      await Bun.spawn(["sh", "-c", "echo made > made.txt"], { cwd: loadedCwd, env: process.env }).exited;
      return "Command exited with code 0.\n\nNo output from the command.";
    });
    // Read calls match no hook.
    await call(sid, "call_v1", "view_file", "read", { AbsolutePath: a }, async () => "hi");
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
    return out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
  if (text.includes("hooks?")) {
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(hookOutputs) } });
    return out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
  if (text.includes("loaded?")) {
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ mcpServers: loaded?.mcpServers, _meta: loaded?._meta }) } });
    return out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
  if (text.includes("tether tool")) {
    const call = { toolCallId: "call_t", name: "mcp_tether_tether_sessions", kind: "other", title: "Run mcp_tether_tether_sessions", rawInput: {} };
    update(sid, { sessionUpdate: "tool_call", ...call, status: "pending" });
    const answer = await new Promise<any>((ok) => {
      waiting.set("p2", ok);
      out({ jsonrpc: "2.0", id: "p2", method: "session/request_permission", params: { sessionId: sid, toolCall: call, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
    });
    update(sid, { sessionUpdate: "tool_call_update", ...call, status: answer?.outcome?.optionId === "allow" ? "completed" : "failed" });
    return out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
  if (text.includes("plan it")) {
    const path = `${process.env.FAKE_AGY_BRAIN ?? "/tmp"}/plan_${sid}.md`;
    const content = "# Plan\n\n1. Do the thing.\n";
    await Bun.write(path, content);
    const call = { toolCallId: "call_plan", name: "write_file", kind: "edit", title: "File plan.md", rawInput: { ArtifactMetadata: { RequestFeedback: true, UserFacing: true }, Content: content, Path: path } };
    update(sid, { sessionUpdate: "tool_call", ...call, status: "completed" });
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Please review the plan." } });
    return out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
  if (text.includes("report later")) {
    // The turn ends; then, as after a subagent's report, the agent goes on by itself.
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting for its report." } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    await Bun.sleep(300);
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " The report says hi." } });
    return;
  }
  if (text.includes("wait")) {
    update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking…" } });
    await new Promise<void>((ok) => (cancel = ok));
    return out({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
  }
  update(sid, { sessionUpdate: "session_info_update", title: "Ping" });
  update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "po" } });
  update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ng" } });
  out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 11, outputTokens: 2, cachedReadTokens: 7, cachedWriteTokens: 3, thoughtTokens: 5, totalTokens: 28 } } });
}

let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let n: number;
  while ((n = buf.indexOf("\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, n));
    buf = buf.slice(n + 1);
    if (m.method === undefined) {
      waiting.get(String(m.id))?.(m.result);
      continue;
    }
    const ok = (result: unknown) => out({ jsonrpc: "2.0", id: m.id, result });
    switch (m.method) {
      case "initialize":
        ok({ protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "Antigravity ACP Server", version: "1.5.19" } });
        break;
      case "session/new":
        ok({ sessionId: crypto.randomUUID(), models: { availableModels, currentModelId: `${model}-${effort}` }, modes: { currentModeId: mode }, configOptions: config(model, effort, mode) });
        break;
      case "session/load":
        if (m.params?.sessionId === "00000000-0000-4000-8000-000000000000") {
          out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Session not found: 00000000-0000-4000-8000-000000000000" } });
          break;
        }
        loaded = m.params;
        if (typeof m.params?.cwd === "string") loadedCwd = m.params.cwd;
        update(m.params.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "earlier" } });
        update(m.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before" } });
        ok({ sessionId: m.params.sessionId, models: { availableModels, currentModelId: `${model}-${effort}` }, modes: { currentModeId: mode }, configOptions: config(model, effort, mode), _meta: { antigravity: { tier: { name: "Google AI Pro" } } } });
        break;
      case "session/list":
        ok({ sessions: [] });
        break;
      case "session/set_config_option":
        if (m.params.configId === "model") model = m.params.value;
        if (m.params.configId === "thought_level") effort = m.params.value;
        ok({ configOptions: config(model, effort, mode) });
        break;
      case "session/set_mode":
        mode = m.params.modeId;
        update(m.params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: mode });
        ok({});
        // As the real one can: a settings snapshot after the change, carrying the mode from before it.
        update(m.params.sessionId, { sessionUpdate: "config_option_update", configOptions: config(model, effort, "default") });
        break;
      case "session/prompt":
        void prompt(m.id, m.params);
        break;
      case "session/cancel":
        cancel?.();
        break;
      default:
        ok({});
    }
  }
}
