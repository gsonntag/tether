// The menu over the message box (SPEC §9 Commands): a session's commands and skills, as "/" and the
// name so far filter them, in sections (Tether's own, the harness's, skills, custom commands) under
// small headers. The harness's terminal-only commands are greyed: "opens the terminal" (picked, it
// opens there; "typed for you to run" where Tether types it into the box, never pressing Enter) or
// "needs the terminal" (only said). The keys stay in the box (Composer); a mouse
// press doesn't take focus.

import { Fragment, useEffect, useRef } from "react";
import { groupLabel, type CommandGroup, type HarnessCommand } from "../../../shared/commands";

/** What a terminal-only entry says: `canOpen` false (no terminal here) makes every one "needs". */
export const terminalNote = (c: HarnessCommand, canOpen: boolean) => (c.terminal === "opens" && canOpen ? (c.typed ? "opens the terminal, typed for you to run" : "opens the terminal") : c.terminal ? "needs the terminal" : undefined);

export function CommandMenu({ items, starts = [], active, onPick, harness, canOpen = true }: { items: HarnessCommand[]; starts?: { group: CommandGroup; at: number }[]; active: number; onPick: (c: HarnessCommand) => void; harness?: string; canOpen?: boolean }) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);
  // Headers only when there's more than one section.
  const heads = starts.length > 1 ? new Map(starts.map((s) => [s.at, s.group])) : new Map<number, CommandGroup>();
  return (
    <div ref={list} id="t-command-menu" className="t-command-menu" role="listbox" aria-label="Commands">
      {items.map((c, i) => {
        const head = heads.get(i);
        const note = terminalNote(c, canOpen);
        return (
          <Fragment key={c.name}>
            {head && (
              <div className="t-command-head" role="presentation">
                {groupLabel(head, harness)}
              </div>
            )}
            <button
              id={`t-command-${c.name}`}
              data-i={i}
              type="button"
              role="option"
              aria-selected={i === active}
              // Only said, never done here (class D, or no terminal): dimmed for assistive tech too.
              aria-disabled={note === "needs the terminal" ? true : undefined}
              className={`t-command${i === active ? " active" : ""}${note ? " t-command-term" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onPick(c)}
            >
              <span className="t-command-name">
                /{c.name}
                {c.args && <span className="t-command-args"> {c.args}</span>}
              </span>
              {c.skill && !heads.size && <span className="t-command-kind">Skill</span>}
              {note && <span className="t-command-kind t-command-note">{note}</span>}
              <span className="t-command-desc">{c.description}</span>
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}
