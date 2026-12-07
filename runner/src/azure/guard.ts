// The block's last layer: what Azure says answered. A deployment named for one model can run
// another, so every gateway reads the model its answer names before passing any of it on.
import { azureBlockReason } from "../../../shared/azurePolicy";

/** The model a Responses event, a Chat Completions chunk or a whole JSON answer names. */
export function answerModel(json: any): string | undefined {
  const model = json?.response?.model ?? json?.model ?? json?.message?.model;
  return typeof model === "string" ? model : undefined;
}

/** Why an answer naming this model is refused, if it is. */
export const answerBlocked = (model?: string) => azureBlockReason({ responseModel: model });

const HOLD_MAX = 4 * 1024 * 1024;

/**
 * Holds an SSE answer until one of its records names the model, then passes it on, and keeps
 * reading every record: one naming an Anthropic model ends the stream there with `refusal(reason)`'s
 * bytes, and nothing after it reaches the harness. A stream naming no model passes unchanged.
 */
export function anthropicGuardStream(refusal: (reason: string) => Uint8Array, onBlock: (reason: string) => void = () => {}): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  let pending = "";
  let held: Uint8Array[] = [];
  let heldBytes = 0;
  let verified = false;
  let blocked = false;
  const scan = (): string | undefined => {
    pending = pending.replace(/\r\n/g, "\n");
    let boundary: number;
    while ((boundary = pending.indexOf("\n\n")) >= 0) {
      const record = pending.slice(0, boundary); pending = pending.slice(boundary + 2);
      const data = record.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
      if (!data || data === "[DONE]") continue;
      let json: any;
      try { json = JSON.parse(data); } catch { continue; }
      const model = answerModel(json);
      if (model === undefined) continue;
      const reason = answerBlocked(model);
      if (reason) return reason;
      verified = true;
    }
    if (pending.length > HOLD_MAX) pending = pending.slice(-64 * 1024);
    return undefined;
  };
  const refuse = (controller: TransformStreamDefaultController<Uint8Array>, reason: string) => {
    blocked = true; held = [];
    onBlock(reason);
    controller.enqueue(refusal(reason));
    controller.terminate();
  };
  return new TransformStream({
    transform(chunk, controller) {
      if (blocked) return;
      pending += decoder.decode(chunk, { stream: true });
      const reason = scan();
      if (reason) return refuse(controller, reason);
      if (verified || heldBytes + chunk.length > HOLD_MAX) {
        for (const part of held) controller.enqueue(part);
        held = []; heldBytes = 0; verified = true;
        controller.enqueue(chunk);
      } else { held.push(chunk); heldBytes += chunk.length; }
    },
    flush(controller) {
      if (blocked) return;
      pending += decoder.decode() + "\n\n";
      const reason = scan();
      if (reason) return refuse(controller, reason);
      for (const part of held) controller.enqueue(part);
    },
  });
}
