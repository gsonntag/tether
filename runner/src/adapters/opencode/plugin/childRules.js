// A subagent's permission rules under a Tether mode, shared by Tether's plugin (tetherModes.js) and
// the driver (modes.ts): its parent's mode rules, then what OpenCode itself denies a `task` child
// (its own todo list, nested subagents). Plain JavaScript with no imports, for the plugin.

/** The rule that names the mode a session is in (modes.ts). */
export const MARK = "tether-mode";

/** What OpenCode denies a subagent on its own (it adds these when it makes a child itself). */
export const CHILD_DENIES = [
  { permission: "todowrite", pattern: "*", action: "deny" },
  { permission: "task", pattern: "*", action: "deny" },
];

/** The rules from the last mode mark on (the mode in force), or all of them when there's none. */
export function lastMode(rules) {
  const list = Array.isArray(rules) ? rules : [];
  let i = list.length - 1;
  while (i >= 0 && list[i]?.permission !== MARK) i--;
  return i >= 0 ? list.slice(i) : list;
}

/** A child's rules for a parent's (or a mode's) rules: the mode in force, then the child denies. */
export function childRules(rules) {
  return [...lastMode(rules), ...CHILD_DENIES];
}
