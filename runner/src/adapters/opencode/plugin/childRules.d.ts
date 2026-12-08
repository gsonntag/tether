export type Rule = { permission: string; pattern: string; action: "allow" | "ask" | "deny" };
export const MARK: string;
export const CHILD_DENIES: Rule[];
export function lastMode<R extends { permission: string }>(rules: R[] | undefined): R[];
export function childRules<R extends { permission: string }>(rules: R[] | undefined): (R | Rule)[];
