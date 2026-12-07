import { blocks, functionChoice, functionTools, imageUrl, systemText, type DeploymentOptions } from "./anthropicRequest";
import { anthropicMessage, AnthropicStream, TETHER_REASONING_SIGNATURE, tokenUsage, toolInput, type StopReason } from "./anthropicSse";

function inputPart(block: any) {
  if (block.type === "text") return { type: "input_text", text: block.text };
  const image_url = imageUrl(block);
  if (image_url) return { type: "input_image", image_url, detail: "auto" };
}

function reasoningEffort(body: any) {
  const effort = body.output_config?.effort ?? body.effort;
  switch (effort) {
    case "low": case "medium": case "high": return effort;
    case "max": case "xhigh": return "xhigh";
  }
  if (body.thinking?.type === "adaptive") return "medium";
  if (body.thinking?.type === "enabled") {
    const budget = body.thinking.budget_tokens;
    return budget >= 16000 ? "high" : budget >= 4000 ? "medium" : "low";
  }
}

export function toResponsesRequest(body: any, { deployment }: DeploymentOptions) {
  const input: object[] = [];
  for (const message of body.messages ?? []) {
    const { role } = message;
    let content: object[] = [];
    const flush = () => {
      if (content.length) input.push({ role, content });
      content = [];
    };
    for (const block of blocks(message.content)) {
      if (block.type === "tool_use") {
        flush();
        input.push({ type: "function_call", call_id: block.id, name: block.name, arguments: JSON.stringify(block.input ?? {}) });
      } else if (block.type === "tool_result") {
        flush();
        const parts = blocks(block.content).map(inputPart).filter(Boolean);
        const output = parts.some(part => part?.type === "input_image") ? parts : parts.map(part => part?.text).join("\n");
        input.push({ type: "function_call_output", call_id: block.tool_use_id, output });
      } else if (role === "assistant") {
        // The Responses API takes only output text in an assistant message; an image there can't go.
        if (block.type === "text" && block.text) content.push({ type: "output_text", text: block.text });
      } else {
        const part = inputPart(block);
        if (part) content.push(part);
      }
    }
    flush();
  }
  const tools = functionTools(body.tools).map(tool => ({ type: "function", ...tool }));
  const tool_choice = functionChoice(body.tool_choice, tools.map(tool => tool.name), name => ({ type: "function", name }));
  const effort = reasoningEffort(body);
  const instructions = systemText(body.system);
  return {
    model: deployment, input, store: false, max_output_tokens: body.max_tokens, stream: body.stream,
    ...(instructions ? { instructions } : {}),
    ...(tools.length ? { tools, ...(body.tool_choice?.disable_parallel_tool_use ? { parallel_tool_calls: false } : {}) } : {}),
    ...(tool_choice ? { tool_choice } : {}),
    ...(effort ? { reasoning: { effort, summary: "auto" } } : {}),
  };
}

export interface ResponsesUsage {
  input_tokens: number;
  output_tokens: number;
  input_tokens_details?: { cached_tokens?: number };
}

const usageOf = (usage?: ResponsesUsage) =>
  tokenUsage(usage?.input_tokens, usage?.output_tokens, usage?.input_tokens_details?.cached_tokens);

function stopReason(response: any, hasTool: boolean): StopReason {
  if (response?.incomplete_details?.reason === "max_output_tokens") return "max_tokens";
  return hasTool ? "tool_use" : "end_turn";
}

export function toResponsesMessage(response: any) {
  if (response.error || response.status === "failed") throw new Error("Azure returned a response error.");
  const content: object[] = [];
  let hasTool = false;
  for (const item of response.output ?? []) {
    if (item.type === "function_call") {
      hasTool = true;
      content.push({ type: "tool_use", id: item.call_id, name: item.name, input: toolInput(item.arguments) });
    } else if (item.type === "reasoning") {
      for (const part of item.summary ?? []) if (part.type === "summary_text") content.push({ type: "thinking", thinking: part.text, signature: TETHER_REASONING_SIGNATURE });
    } else if (item.type === "message") {
      for (const part of item.content ?? []) {
        if (part.type === "output_text") content.push({ type: "text", text: part.text });
        if (part.type === "refusal") content.push({ type: "text", text: part.refusal });
      }
    }
  }
  return anthropicMessage(response.id, response.model, content, stopReason(response, hasTool), usageOf(response.usage));
}

export class ResponsesStream extends AnthropicStream<ResponsesUsage> {
  private id = "";

  protected event(event: any): void {
    const response = event.response;
    if (response?.id) this.id = response.id;
    if (event.type === "error" || event.type === "response.failed" || response?.error) {
      this.usage = response?.usage ?? undefined;
      return this.fail();
    }
    if (!this.start(this.id, response?.model, usageOf(response?.usage))) {
      if (!this.ended) this.fail("Azure did not identify the response model.");
      return;
    }
    const item = event.output_index ?? event.item_id;
    const tool = `tool:${item}`;
    const text = `text:${item}:${event.content_index ?? 0}`;
    const thinking = `thinking:${item}:${event.summary_index ?? 0}`;
    switch (event.type) {
      case "response.output_item.added":
        if (event.item?.type === "function_call") {
          this.block(tool, { type: "tool_use", id: event.item.call_id, name: event.item.name });
          this.delta(tool, event.item.arguments);
        }
        break;
      case "response.function_call_arguments.delta": this.delta(tool, event.delta); break;
      case "response.output_item.done":
        if (event.item?.type === "function_call") this.close(tool);
        break;
      case "response.output_text.delta":
      case "response.refusal.delta":
        this.block(text, { type: "text" });
        this.delta(text, event.delta);
        break;
      case "response.output_text.done":
      case "response.refusal.done": this.close(text); break;
      case "response.reasoning_summary_text.delta":
        this.block(thinking, { type: "thinking" });
        this.delta(thinking, event.delta);
        break;
      case "response.reasoning_summary_text.done": this.close(thinking); break;
      case "response.completed":
      case "response.incomplete":
        this.usage = response?.usage ?? undefined;
        this.complete(stopReason(response, this.hasTool), usageOf(this.usage));
        break;
    }
  }
}
