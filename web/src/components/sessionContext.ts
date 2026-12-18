import { createContext, useContext, useState } from "react";
import { fetchFullPart } from "../../../shared/limits";
import type { Msg, Part } from "../../../shared/transcript";
import { rpc } from "../connection";
import { partRev, RowStore } from "../rowStore";

/** Fork from here (SPEC §16): whether a turn runs (its replies aren't fork points yet), and the call. */
export interface SessionFork {
  running: boolean;
  from(messageId: string): void;
}

/** A tool card's ⋯ (SPEC §10 Checkpoints): its step's diff in Diff → Turn, and word that a card restored files. */
export interface SessionSteps {
  show(checkpointId: string, step: string): void;
  /** files were restored (a card's, or Diff's): the newest restore's mark */
  restored(): number;
  /** bumped by each restore and each turn that starts: a card's Undo is offered while it's its own restore's */
  epoch: number;
}

/**
 * Which session the transcript below belongs to (for fullPart and links to subagents). `fork`: its
 * replies that end a turn offer Fork from here.
 */
export const SessionCtx = createContext<{
  runnerId: string;
  sessionId: string;
  projectPath?: string;
  fork?: SessionFork;
  streamingAnimation?: boolean;
  /** a turn runs: the last turn's head says what it does */
  running?: boolean;
  /** a model id as the harness's list names it ("claude-haiku-5-5" -> "Haiku 5.5") */
  modelName?: (id: string) => string;
  /** the model and effort a message sent now runs with ("Haiku 5.5 · High"), for your newest message */
  settings?: string;
  /** the runner has checkpoint steps and this is a main session you can change: tool cards get a ⋯ */
  steps?: SessionSteps;
  /** a notice's action (a command's answer, SPEC §9 Commands): its button does it */
  act?: (msg: Msg) => void;
  /** shared with you to view only (shared/access.ts): no Run or Cancel on a question */
  viewOnly?: boolean;
}>({ runnerId: "", sessionId: "" });
export const useSessionCtx = () => useContext(SessionCtx);

const rows = new RowStore();
const rowScope = (runnerId: string, sessionId: string) => `${runnerId}\u0000${sessionId}`;
/** The session's view closed: what its rows kept goes with it. */
export const dropRows = (runnerId: string, sessionId: string) => rows.drop(rowScope(runnerId, sessionId));

/**
 * useState for a row, under `key` (unique within the session), kept per session outside the row:
 * the transcript unmounts rows far from the viewport and mounts them again, and a card opened, a
 * part fetched whole or an image allowed must come back as the reader left it.
 */
export function useRowState<T>(key: string, initial: T): [T, (next: T | ((prev: T) => T)) => void] {
  const { runnerId, sessionId } = useSessionCtx();
  const scope = rowScope(runnerId, sessionId);
  const [v, setV] = useState<T>(() => rows.get(scope, key, initial));
  const set = (next: T | ((prev: T) => T)) => {
    // from the stored value, not this render's: an async load may finish after an unmount
    const val = typeof next === "function" ? (next as (prev: T) => T)(rows.get(scope, key, initial)) : next;
    rows.set(scope, key, val);
    setV(val);
  };
  return [v, set];
}

/**
 * Parts of one message fetched whole (`fullPart`), by index in the whole message: a part cut short,
 * or one the message left out (`partAt` undefined). `load(i)` fetches one; loading and error say how
 * it went. A copy of a part whose content has changed since (it was still growing) is dropped: Show
 * all fetches it again.
 */
export function useFullParts(msgId: string, partAt: (i: number) => Part | undefined) {
  const { runnerId, sessionId } = useSessionCtx();
  const [stored, setStored] = useRowState<Record<number, { rev: string; part: Part }>>(`full:${msgId}`, {});
  const [loading, setLoading] = useRowState<number[]>(`loading:${msgId}`, []);
  const [error, setError] = useRowState<string | undefined>(`error:${msgId}`, undefined);
  const full: Record<number, Part> = {};
  for (const [i, e] of Object.entries(stored)) if (e.rev === partRev(partAt(Number(i)))) full[Number(i)] = e.part;
  const load = async (indexes: number[]) => {
    setError(undefined);
    setLoading((l) => [...l, ...indexes]);
    try {
      for (const part of indexes) {
        const rev = partRev(partAt(part));
        const got = await fetchFullPart((offset) => rpc(runnerId, "fullPart", { sessionId, msgId, part, offset }));
        setStored((f) => ({ ...f, [part]: { rev, part: got } }));
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading((l) => l.filter((x) => !indexes.includes(x)));
    }
  };
  return { full, loading, error, load };
}
