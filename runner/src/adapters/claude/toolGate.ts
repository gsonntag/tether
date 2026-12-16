// Claude Code's in-process tool hooks as Tether's tool gates (core/toolGates.ts, SPEC §10
// Checkpoints): PreToolUse waits for the gate before the tool runs (the CLI sends a hook_callback
// and waits for the answer), PostToolUse / PostToolUseFailure say it ended. `tool_use_id` is the
// transcript's tool part id; `agent_id` names the subagent a call is from (its own sink). The hook
// never changes or denies a call: it answers `{}`, always.

import type { HookCallback, HookCallbackMatcher } from "@anthropic-ai/claude-agent-sdk";
import type { Sink } from "../../core/adapter";
import type { ToolGate } from "../../core/toolGates";
import { classifyTool } from "../toolKind";

/** The hook, given the sink of a call's agent (the main session's when `agentId` is absent or unknown). */
export function toolGateHook(sinkOf: (agentId: string | undefined) => Sink): HookCallback {
  return async (input) => {
    const event = input.hook_event_name;
    if (event !== "PreToolUse" && event !== "PostToolUse" && event !== "PostToolUseFailure") return {};
    const i = input as { tool_name?: unknown; tool_input?: unknown; tool_use_id?: unknown; agent_id?: string };
    if (typeof i.tool_name !== "string") return {};
    const gate: ToolGate = { ...(typeof i.tool_use_id === "string" && i.tool_use_id ? { toolId: i.tool_use_id } : {}), name: i.tool_name, kind: classifyTool(i.tool_name, i.tool_input).kind, input: i.tool_input };
    const sink = sinkOf(i.agent_id);
    try {
      if (event === "PreToolUse") await sink.beforeTool?.(gate);
      else sink.afterTool?.({ ...gate, ok: event === "PostToolUse" });
    } catch {}
    return {};
  };
}

/** What a start adds to Claude Code's hooks for the gates: every tool, before and after (none for a read-only side chat). */
export function toolGateHooks(sinkOf: (agentId: string | undefined) => Sink, readOnly?: boolean): { PreToolUse: HookCallbackMatcher[]; PostToolUse: HookCallbackMatcher[]; PostToolUseFailure: HookCallbackMatcher[] } {
  if (readOnly) return { PreToolUse: [], PostToolUse: [], PostToolUseFailure: [] };
  const hook = toolGateHook(sinkOf);
  // Seconds; the gate itself gives up waiting after STEP_WAIT_MS.
  const m = { hooks: [hook], timeout: 30 };
  return { PreToolUse: [m], PostToolUse: [m], PostToolUseFailure: [m] };
}
