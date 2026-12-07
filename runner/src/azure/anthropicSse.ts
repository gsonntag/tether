export interface AnthropicUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
}

export interface TranslationOptions {
  /** Return false to reject the upstream model, or throw to abort translation. */
  onModel?: (model: string) => boolean | void;
}

/**
 * The signature Tether gives the provider's own reasoning (DeepSeek's or Kimi's `reasoning_content`)
 * shown as a thinking block. It isn't Anthropic's: it marks a block the gateway may hand back to the
 * provider (Chat Completions wants it on an assistant turn that called tools), and no other.
 */
export const TETHER_REASONING_SIGNATURE = "tether-azure-reasoning-v1";

export type StopReason = "end_turn" | "tool_use" | "max_tokens";
type Block = { type: "text" | "thinking" } | { type: "tool_use"; id: string; name: string };

export function tokenUsage(input = 0, output = 0, cached = 0): AnthropicUsage {
  return { input_tokens: Math.max(0, input - cached), output_tokens: output, cache_read_input_tokens: cached };
}

export function anthropicMessage(id: string, model: string, content: object[], stop_reason: StopReason | null, usage: AnthropicUsage) {
  return { id, model, type: "message", role: "assistant", content, stop_reason, stop_sequence: null, usage };
}

export function toolInput(args: string | undefined): object {
  try {
    const input = JSON.parse(args ?? "{}");
    if (input && typeof input === "object" && !Array.isArray(input)) return input;
  } catch {}
  return {};
}

export const anthropicSse = (type: string, fields: object = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;

export abstract class AnthropicStream<Usage> {
  usage?: Usage;
  model?: string;
  private decoder = new TextDecoder();
  private pending = "";
  private data: string[] = [];
  private frames: string[] = [];
  private blocks = new Map<string, { index: number; type: Block["type"] }>();
  private nextIndex = 0;
  private started = false;
  protected ended = false;
  protected hasTool = false;

  constructor(private options: TranslationOptions = {}) {}

  push(chunk: Uint8Array | string): string[] {
    if (!this.ended) this.read(typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true }));
    return this.drain();
  }

  finish(): string[] {
    if (!this.ended) {
      this.read(this.decoder.decode(), true);
      if (!this.ended) this.eof();
    }
    return this.drain();
  }

  protected abstract event(value: any): void;
  protected eof(): void { this.fail("Azure stream ended before completion."); }
  protected done(): void { this.eof(); }

  private read(chunk: string, final = false): void {
    this.pending += chunk;
    let offset = 0;
    while (!this.ended) {
      const end = this.pending.slice(offset).search(/[\r\n]/);
      if (end < 0) break;
      const index = offset + end;
      const cr = this.pending[index] === "\r";
      if (cr && index + 1 === this.pending.length && !final) break;
      this.line(this.pending.slice(offset, index));
      offset = index + (cr && this.pending[index + 1] === "\n" ? 2 : 1);
    }
    this.pending = this.pending.slice(offset);
    if (final && !this.ended) {
      if (this.pending) this.line(this.pending);
      this.dispatch();
    }
  }

  private line(line: string): void {
    if (!line) this.dispatch();
    else if (line === "data" || line.startsWith("data:")) this.data.push(line.slice(5).replace(/^ /, ""));
  }

  private dispatch(): void {
    if (!this.data.length || this.ended) return;
    const data = this.data.join("\n");
    this.data = [];
    if (data === "[DONE]") return this.done();
    let value: any;
    try { value = JSON.parse(data); } catch {
      return this.fail("Azure returned invalid streaming data.");
    }
    if (value && typeof value === "object") this.event(value);
  }

  private drain(): string[] {
    const frames = this.frames;
    this.frames = [];
    return frames;
  }

  protected start(id: string, model?: string, usage = tokenUsage()): boolean {
    if (model && model !== this.model) {
      if (this.options.onModel?.(model) === false) {
        this.fail("Azure returned a disallowed model.");
        return false;
      }
      this.model = model;
    }
    if (!this.model) return false;
    if (!this.started) {
      this.started = true;
      this.frames.push(anthropicSse("message_start", { message: anthropicMessage(id, this.model, [], null, usage) }));
    }
    return true;
  }

  protected block(key: string, block: Block): void {
    if (!this.started || this.ended || this.blocks.has(key)) return;
    const index = this.nextIndex++;
    this.blocks.set(key, { index, type: block.type });
    if (block.type === "tool_use") this.hasTool = true;
    const content_block = block.type === "tool_use" ? { ...block, input: {} } : { type: block.type, [block.type]: "" };
    this.frames.push(anthropicSse("content_block_start", { index, content_block }));
  }

  protected delta(key: string, value?: string): void {
    const block = this.blocks.get(key);
    if (!block || !value) return;
    const delta = block.type === "tool_use" ? { type: "input_json_delta", partial_json: value } :
      { type: `${block.type}_delta`, [block.type]: value };
    this.frames.push(anthropicSse("content_block_delta", { index: block.index, delta }));
  }

  protected close(key: string): void {
    const block = this.blocks.get(key);
    if (!block) return;
    this.blocks.delete(key);
    if (block.type === "thinking") this.frames.push(anthropicSse("content_block_delta", { index: block.index, delta: { type: "signature_delta", signature: TETHER_REASONING_SIGNATURE } }));
    this.frames.push(anthropicSse("content_block_stop", { index: block.index }));
  }

  protected complete(stop_reason: StopReason, usage: AnthropicUsage): void {
    if (!this.started) return this.fail("Azure did not identify the response model.");
    for (const key of this.blocks.keys()) this.close(key);
    this.frames.push(anthropicSse("message_delta", { delta: { stop_reason, stop_sequence: null }, usage }));
    this.frames.push(anthropicSse("message_stop"));
    this.ended = true;
  }

  protected fail(message = "Azure returned a streaming error."): void {
    this.frames.push(anthropicSse("error", { error: { type: "api_error", message } }));
    this.ended = true;
  }
}
