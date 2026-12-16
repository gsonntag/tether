// Tether's own commands typed in a draft (SPEC §9 Commands): /model, /effort, /mode (and each
// harness's names for them) and /plan set the draft's chips instead of starting a session. Anything
// else goes with the first message as typed. Pure, so it is tested without a page.

import { findMode, parseCommand, TETHER_NAMES, tetherRoute, type HarnessCommand } from "../../shared/commands";
import type { HarnessId } from "../../shared/transcript";
import type { Picks } from "./newSession";

type Choice = { id: string; label: string };

/** The draft's chips as draftSettings has them: the choices and what's picked. */
export interface DraftChips {
  modelChoices: Choice[];
  efforts: Choice[];
  modes: Choice[];
  /** shown now */
  modelText: string;
  effortText: string;
  mode: string;
  effort?: string;
}

/**
 * What a typed command does to a draft. `pick`: the chips to set; `say`: a line under the box
 * (`warn`: nothing was set); `then`: a message to start the session with (`/plan <text>`, in Plan
 * mode). Undefined: not the draft's, it goes as typed.
 */
export function draftCommand(harness: HarnessId, text: string, chips: DraftChips): { pick?: Partial<Picks>; say: string; warn?: boolean; then?: string } | undefined {
  const c = parseCommand(text);
  if (!c) return undefined;
  const r = tetherRoute(c.name, c.args, TETHER_NAMES[harness]);
  if (!r) return undefined;
  const same = (x: string, v: string) => x.toLowerCase() === v.toLowerCase();
  const label = (list: Choice[], id: string) => list.find((m) => m.id === id)?.label ?? id;
  if ("plan" in r) {
    const plan = chips.modes.find((m) => m.id === "plan");
    if (!plan) return { say: "There's no Plan mode here.", warn: true };
    if (r.then) return { pick: { mode: plan.id }, say: `Mode: ${plan.label}`, then: r.then };
    return chips.mode === plan.id ? { say: `Already in ${plan.label} mode.` } : { pick: { mode: plan.id }, say: `Mode: ${plan.label}` };
  }
  if (!("setting" in r)) return undefined;
  const v = r.value;
  if (r.setting === "model") {
    if (!v) return { say: `Model: ${chips.modelText}` };
    const hit = chips.modelChoices.find((m) => same(m.id, v) || same(m.label, v));
    return hit ? { pick: { model: hit.id, custom: false }, say: `Model: ${hit.label}` } : { say: `No model ${v}.`, warn: true };
  }
  if (r.setting === "effort") {
    if (!v) return { say: `Effort: ${chips.effortText}` };
    if (!chips.efforts.length) return { say: "There are no effort levels to pick from here.", warn: true };
    const hit = chips.efforts.find((e) => same(e.id, v) || same(e.label, v));
    return hit ? { pick: { effort: hit.id }, say: `Effort: ${hit.label}` } : { say: `No effort ${v}.`, warn: true };
  }
  if (r.setting === "mode") {
    if (!v) return { say: `Mode: ${label(chips.modes, chips.mode)}` };
    const hit = findMode(chips.modes, v);
    if (!hit) return { say: chips.modes.length ? `No mode ${v}. The modes: ${chips.modes.map((m) => m.label).join(", ")}.` : "There are no modes to pick from here.", warn: true };
    return { pick: { mode: hit.id }, say: `Mode: ${hit.label}` };
  }
  // /rename and the rest: the session's, once there is one.
  return undefined;
}

/**
 * What a draft's Send starts the session with: the text as typed, or `/plan <text>`'s text in Plan
 * mode (`over`: the chips it sets, which start() uses at once, before a render has them).
 */
export function draftSend(harness: HarnessId, text: string, chips: DraftChips): { text: string; over?: Partial<Picks> } {
  const r = draftCommand(harness, text, chips);
  return r?.then ? { text: r.then, ...(r.pick ? { over: r.pick } : {}) } : { text };
}

/**
 * Whether a draft has a "/" menu: its runner is up and takes listFolderCommands (an older runner
 * doesn't say folderCommands: no menu, and a typed command goes with the first message as before),
 * and the folder is there (No folder: the home folder).
 */
export const draftHasMenu = (o: { up: boolean; folderCommands?: boolean; noFolder: boolean; folderState?: string }) => o.up && !!o.folderCommands && (o.noFolder || o.folderState === "exists");

/** Tether's own commands a draft offers: those it answers itself (the chips), and /rename, which names the session it makes. */
const DRAFT_TETHER = new Set(["model", "effort", "mode", "plan", "rename"]);

/**
 * A draft's menu from the folder's list: Tether's commands that act on a session that isn't there
 * yet (/fork, /status, /diff, /clear, …) are left out; the harness's, skills and custom ones stay.
 */
export const draftMenu = (list: HarnessCommand[]) => list.filter((c) => !c.tether || DRAFT_TETHER.has(c.name));
