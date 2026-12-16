// A terminal's own command picked from the "/" menu (SPEC §9 Commands): what happens, and what the
// box says after. Pure, so it's tested without a browser (Composer.tsx does the rest: the box empties).

import { needsTerminalHint, opensTerminalHint, type HarnessCommand } from "../../shared/commands";

/**
 * `how`: menuPick's "terminal" (class C, it opens there) or "needs" (class D, only said). `open`:
 * the page's way to open the harness's terminal (and have Tether type it, `typed`); none, no
 * terminal here, so every one only needs it. A string from `open`: said instead of the usual.
 */
export function terminalPick(c: HarnessCommand, how: "terminal" | "needs", harness: string, open?: (c: HarnessCommand) => string | void): string {
  if (how === "terminal" && open) return open(c) || opensTerminalHint(c, harness);
  return needsTerminalHint(c.name, harness);
}
