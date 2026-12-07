// The block's last layer: what Azure says answered. A deployment named for one model can run
// another, so every gateway reads the model its answer names before passing any of it on, and,
// while the block is on, passes nothing it can't tie to a model that isn't Anthropic's.
import { azureBlockReason } from "../../../shared/azurePolicy";

/** What's refused when an answer doesn't say (or garbles) which model answered. */
export const AZURE_MODEL_UNKNOWN = "Blocked: Azure didn't say which model answered";

/**
 * The model a Responses event, a Chat Completions chunk or a whole JSON answer names: a string, or
 * `null` when a model field is there but isn't one (malformed), or undefined when there's none.
 */
export function answerModel(json: any): string | null | undefined {
  const holders = [json?.response, json, json?.message];
  for (const holder of holders) {
    if (!holder || typeof holder !== "object" || !("model" in holder)) continue;
    if (typeof holder.model === "string" && holder.model.trim()) return holder.model;
    // Azure's Chat streams open with `"model": ""`, empty choices and its prompt filter results, and
    // its asynchronous filter sends `"model": ""` records mid-stream with only filter results in
    // their choices: no model, not a malformed one, and nothing of the answer. Anything carrying
    // content with an empty model is malformed.
    if (holder.model === "" && contentFree(json)) return undefined;
    return null;
  }
  return undefined;
}

/** A delta with nothing of the answer in it (an empty one, or only the role). */
const emptyDelta = (d: any) => !d || typeof d !== "object" || Object.entries(d).every(([k, v]) => k === "role" || v === null || v === "" || (Array.isArray(v) && !v.length));

/** A Chat Completions record with no answer in it: no usage, and choices with empty deltas (filter results, a finish reason). */
export function contentFree(json: any): boolean {
  if (json?.delta !== undefined || json?.output !== undefined || json?.usage || json?.message !== undefined) return false;
  const choices = Array.isArray(json?.choices) ? json.choices : [];
  return choices.every((c: any) => c && typeof c === "object" && emptyDelta(c.delta) && c.message === undefined && c.text === undefined);
}

/** Why an answer naming this model is refused while the block is on, if it is: Anthropic's, or no model at all. */
export const answerBlocked = (model: string | null | undefined) => typeof model === "string" ? azureBlockReason({ responseModel: model }) : AZURE_MODEL_UNKNOWN;

const HOLD_MAX = 4 * 1024 * 1024;

/**
 * An SSE answer, passed on record by record, only once a record has named a model that isn't
 * Anthropic's: until then whole records are held. Every record is read: one naming an Anthropic
 * model, or a model field that isn't a model, ends the stream there with `refusal(reason)`'s bytes,
 * and nothing after it reaches the harness. A stream that never names a model (by its end, or within
 * 4 MiB) is refused whole. Incomplete records are never passed on until they're whole.
 */
export function anthropicGuardStream(refusal: (reason: string) => Uint8Array, onBlock: (reason: string) => void = () => {}): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  let held = "";
  let verified = false;
  let done = false;
  const refuse = (controller: TransformStreamDefaultController<Uint8Array>, reason: string) => {
    done = true; held = ""; pending = "";
    onBlock(reason);
    controller.enqueue(refusal(reason));
    controller.terminate();
  };
  /** The reason to refuse at this record, if any. */
  const check = (record: string): string | undefined => {
    const data = record.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") return undefined;
    let json: any;
    try { json = JSON.parse(data); } catch { return undefined; }
    const model = answerModel(json);
    if (model === undefined) return undefined;
    const reason = answerBlocked(model);
    if (!reason) verified = true;
    return reason;
  };
  const records = (controller: TransformStreamDefaultController<Uint8Array>, final: boolean) => {
    for (;;) {
      const match = /\r?\n\r?\n/.exec(pending);
      if (!match) break;
      const record = pending.slice(0, match.index + match[0].length);
      pending = pending.slice(match.index + match[0].length);
      const reason = check(record);
      if (reason) return refuse(controller, reason);
      held += record;
      if (verified) { controller.enqueue(encoder.encode(held)); held = ""; }
    }
    if (final && pending) {
      const reason = check(pending);
      if (reason) return refuse(controller, reason);
      held += pending; pending = "";
      if (verified) { controller.enqueue(encoder.encode(held)); held = ""; }
    }
    // Once verified, a big record (an image, encrypted reasoning) just waits until it's whole.
    if (!verified && (final ? held.length > 0 : held.length + pending.length > HOLD_MAX)) return refuse(controller, AZURE_MODEL_UNKNOWN);
  };
  return new TransformStream({
    transform(chunk, controller) {
      if (done) return;
      pending += decoder.decode(chunk, { stream: true });
      records(controller, false);
    },
    flush(controller) {
      if (done) return;
      pending += decoder.decode();
      records(controller, true);
    },
  });
}
