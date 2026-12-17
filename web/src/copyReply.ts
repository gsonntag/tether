// Copy on the reply that ends a turn: shared with the runner's `/copy` (shared/copyReply.ts).
import { replyText, replyTextParts } from "../../shared/copyReply";
import type { Part } from "../../shared/transcript";
export { replyBack, replyText, replyTextParts, turnEnds } from "../../shared/copyReply";

/**
 * What Copy copies from a reply shown as `parts` (each at its index `at[k]` in the whole message):
 * its answer, parts cut short fetched whole (`get`, unless `full` has them). The answer is the text
 * after the last tool call or image; with none among these parts it may begin in the earlier ones
 * left out (Msg.partsBefore), fetched back to the last call. `later`: the parts an older runner left
 * out at the end (Msg.partsOmitted) not loaded yet, fetched first: the answer is among them.
 */
export async function copyReplyText(parts: Part[], at: number[], full: Record<number, Part>, isCut: (p: Part) => boolean, get: (i: number) => Promise<Part>, later: number[] = []): Promise<string> {
  let list = parts;
  let idx = at;
  if (later.length) {
    const tail = await Promise.all(later.map((i) => full[i] ?? get(i)));
    list = [...list, ...tail];
    idx = [...idx, ...later];
  }
  const stop = (p: Part) => p.type === "tool" || p.type === "image";
  if (!list.some(stop)) {
    const back: Part[] = [];
    const backAt: number[] = [];
    for (let i = (at[0] ?? 0) - 1; i >= 0; i--) {
      const p = full[i] ?? (await get(i));
      back.unshift(p);
      backAt.unshift(i);
      if (stop(p)) break;
    }
    list = [...back, ...list];
    idx = [...backAt, ...idx];
  }
  const indexes = replyTextParts(list);
  const whole = [...list];
  for (const k of indexes) if (!full[idx[k]!] && isCut(list[k]!)) whole[k] = await get(idx[k]!);
  return replyText(whole, indexes);
}
