// Antigravity's subagents (SPEC §6a). `invoke_subagent` makes a conversation of its own, never listed.
// Antigravity's hook says which call started which (hooks.ts); the subagent's turns are replayed
// from its own conversation like any other. Started where Tether's hook wasn't (agy in your own
// terminal, or before Tether had it), a subagent isn't shown.

import { hookedChildren, type ChildInfo } from "./hooks";

export type { ChildInfo };

/** Whether a conversation is a subagent, and whose. */
export const childInfo = (nativeId: string): ChildInfo | undefined => hookedChildren().get(nativeId);

/** A parent's subagents, oldest first. */
export const childrenOf = (parent: string): ChildInfo[] => [...hookedChildren().values()].filter((c) => c.parent === parent).sort((a, b) => a.at - b.at);

/** Which call started each subagent. */
export function matchCalls<C extends { toolId: string }>(children: ChildInfo[], calls: C[]): Map<string, C> {
  const byId = new Map(calls.map((c) => [c.toolId, c]));
  return new Map(children.flatMap((c) => (byId.has(c.toolId) ? [[c.nativeId, byId.get(c.toolId)!] as const] : [])));
}
