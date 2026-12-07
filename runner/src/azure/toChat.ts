import { blocks, functionChoice, functionTools, imageUrl, systemText, type DeploymentOptions } from "./anthropicRequest";
import { anthropicMessage, AnthropicStream, TETHER_REASONING_SIGNATURE, tokenUsage, toolInput, type StopReason } from "./anthropicSse";

function imagePart(url: string) {
  return { type: "image_url", image_url: { url } };
}

export function toChatRequest(body: any, { deployment }: DeploymentOptions) {
  const messages: object[] = [];
  const system = systemText(body.system);
  if (system) messages.push({ role: "system", content: system });
  for (const message of body.messages ?? []) {
    const content: object[] = [];
    const text: string[] = [];
    const tool_calls: object[] = [];
    const reasoning: string[] = [];
    for (const block of blocks(message.content)) {
      if (block.type === "thinking") {
        // Only reasoning this gateway produced goes back; Anthropic's own thinking stays out.
        if (block.signature === TETHER_REASONING_SIGNATURE && typeof block.thinking === "string") reasoning.push(block.thinking);
      } else if (block.type === "tool_use") {
        tool_calls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
      } else if (block.type === "tool_result") {
        const result: string[] = [];
        for (const part of blocks(block.content)) {
          if (part.type === "text") result.push(part.text);
          const url = imageUrl(part);
          if (url) {
            result.push(`[Image from tool result ${block.tool_use_id} follows]`);
            content.push(imagePart(url));
          }
        }
        messages.push({ role: "tool", tool_call_id: block.tool_use_id, content: result.join("\n") });
      } else if (block.type === "text") {
        text.push(block.text);
        content.push({ type: "text", text: block.text });
      } else {
        const url = imageUrl(block);
        if (url) content.push(imagePart(url));
      }
    }
    if (message.role === "assistant") {
      // DeepSeek's and Kimi's thinking modes want an assistant turn's reasoning back while it calls
      // tools (the tool loop); a plain answer's reasoning isn't sent again, as they ask.
      if (text.length || tool_calls.length) messages.push({
        role: "assistant", content: text.length ? text.join("\n") : null,
        ...(tool_calls.length ? { tool_calls, ...(reasoning.length ? { reasoning_content: reasoning.join("") } : {}) } : {}),
      });
    } else if (message.role === "system") {
      // Claude Code (2.1.332) sends some context as a system message mid-conversation: kept where it is.
      if (text.length) messages.push({ role: "system", content: text.join("\n") });
    } else if (content.length) {
      messages.push({ role: "user", content: content.some(part => "image_url" in part) ? content : text.join("\n") });
    }
  }
  const functions = functionTools(body.tools);
  const tool_choice = functionChoice(body.tool_choice, functions.map(tool => tool.name), name => ({ type: "function", function: { name } }));
  return {
    model: deployment, messages, max_tokens: body.max_tokens, stream: body.stream,
    ...(body.stream ? { stream_options: { include_usage: true } } : {}),
    ...(functions.length ? {
      tools: functions.map(fn => ({ type: "function", function: fn })),
      ...(body.tool_choice?.disable_parallel_tool_use ? { parallel_tool_calls: false } : {}),
    } : {}),
    ...(tool_choice ? { tool_choice } : {}),
  };
}

export interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

const usageOf = (usage?: ChatUsage) =>
  tokenUsage(usage?.prompt_tokens, usage?.completion_tokens, usage?.prompt_tokens_details?.cached_tokens);

function stopReason(reason: string | undefined, hasTool: boolean): StopReason {
  switch (reason) {
    case "length": return "max_tokens";
    case "tool_calls": return "tool_use";
    case "stop": case "content_filter": return "end_turn";
    default: return hasTool ? "tool_use" : "end_turn";
  }
}

export function toChatMessage(response: any) {
  if (response.error) throw new Error("Azure returned a chat completion error.");
  const choice = response.choices?.[0];
  const message = choice?.message;
  const thinking = message?.reasoning_content ?? message?.reasoning;
  const content: object[] = [];
  if (thinking) content.push({ type: "thinking", thinking, signature: TETHER_REASONING_SIGNATURE });
  if (message?.content) content.push({ type: "text", text: message.content });
  if (message?.refusal) content.push({ type: "text", text: message.refusal });
  const calls = message?.tool_calls ?? [];
  for (const call of calls) content.push({
    type: "tool_use", id: call.id, name: call.function?.name, input: toolInput(call.function?.arguments),
  });
  return anthropicMessage(response.id, response.model, content, stopReason(choice?.finish_reason, !!calls.length), usageOf(response.usage));
}

interface ToolDelta {
  id: string;
  name: string;
  arguments: string;
  started: boolean;
}

export class ChatStream extends AnthropicStream<ChatUsage> {
  private tools = new Map<number, ToolDelta>();
  private reason?: string;

  protected event(chunk: any): void {
    if (chunk.error || chunk.type === "error") return this.fail();
    const choice = chunk.choices?.find((entry: any) => (entry.index ?? 0) === 0);
    // Azure can send an initial prompt annotation with empty choices and model.
    if (!chunk.model && !this.model && !choice && !chunk.usage) return;
    if (!this.start(chunk.id, chunk.model)) {
      if (!this.ended) this.fail("Azure did not identify the response model.");
      return;
    }
    if (chunk.usage) this.usage = chunk.usage;
    const delta = choice?.delta;
    const thinking = delta?.reasoning_content ?? delta?.reasoning;
    if (thinking) {
      this.block("thinking", { type: "thinking" });
      this.delta("thinking", thinking);
    }
    if (delta?.content || delta?.refusal) {
      this.close("thinking");
      this.block("text", { type: "text" });
      this.delta("text", delta.content || delta.refusal);
    }
    if (delta?.tool_calls?.length) {
      this.close("thinking");
      this.close("text");
      for (const call of delta.tool_calls) this.tool(call);
    }
    if (choice?.finish_reason) this.reason = choice.finish_reason;
    if (this.reason && this.usage) this.done();
  }

  private tool(call: any): void {
    const index = call.index ?? 0;
    const key = `tool:${index}`;
    let tool = this.tools.get(index);
    if (!tool) {
      tool = { id: "", name: "", arguments: "", started: false };
      this.tools.set(index, tool);
    }
    const args = call.function?.arguments;
    if (tool.started) {
      this.delta(key, args);
      return;
    }
    if (call.id) tool.id = call.id;
    tool.name += call.function?.name ?? "";
    tool.arguments += args ?? "";
    if (tool.id && tool.name && args) this.startTool(index, tool);
  }

  private startTool(index: number, tool: ToolDelta): void {
    const key = `tool:${index}`;
    this.block(key, { type: "tool_use", id: tool.id, name: tool.name });
    this.delta(key, tool.arguments);
    tool.arguments = "";
    tool.started = true;
  }

  protected done(): void {
    if (!this.reason) return this.fail("Azure stream ended before completion.");
    for (const [index, tool] of this.tools) {
      if (!tool.id || !tool.name) return this.fail("Azure returned an incomplete tool call.");
      if (!tool.started) this.startTool(index, tool);
    }
    this.complete(stopReason(this.reason, this.hasTool), usageOf(this.usage));
  }

  protected eof(): void { this.done(); }
}
