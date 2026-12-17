// Starting a session (SPEC §4): a draft (#/new/<runner>, DraftSession.tsx) that looks like an empty
// session, where the agent, source, model and mode are picked before the first message; that
// message creates the session and goes to it. What a new session starts on, which runner and folder
// a New session button opens, and what is remembered between them (kept per device) are here.

import type { Attachment } from "../../shared/attachments";
import type { BillingSource } from "../../shared/credentials";
import { effortLabel, findModel, modelLabel, prettyModel } from "../../shared/labels";
import { resolveSourceModel } from "../../shared/credentials";
import { CLAUDE_UNSET, HARNESS_LABELS, type HarnessId, type ModelList, type ProjectInfo } from "../../shared/transcript";
import type { Route } from "./route";

export const HARNESS_KEY = "tether.newSessionHarness";
export const MODE_KEY = "tether.newSessionMode";
export const MODEL_KEY = "tether.newSessionModel";
export const EFFORT_KEY = "tether.newSessionEffort";
export const RUNNER_KEY = "tether.newSessionRunner";
export const FOLDERS_KEY = "tether.newSessionFolders";

/** No folder: the runner's home folder, as newSession takes it (the runner resolves "~"). */
export const NO_FOLDER = "~";
/** Whether a folder is No folder: "~", or the runner's home folder by its path (RunnerInfo.userHome). */
export const isNoFolder = (path: string | undefined, userHome?: string) => {
  const p = path?.trim().replace(/(.)\/+$/, "$1");
  return p === NO_FOLDER || (!!userHome && p === userHome.replace(/(.)\/+$/, "$1"));
};

/** Claude Code first: the order the Agent menu offers them in. */
/** A path under the runner's home folder as ~/…, to read at a glance; others as they are. */
export function tildePath(path: string, userHome?: string): string {
  const home = userHome?.replace(/\/+$/, "");
  if (!home) return path;
  if (path === home) return "~";
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

export const HARNESS_ORDER: HarnessId[] = ["claude", "codex", "antigravity", "opencode"];

/** Claude Code's modes, for a runner too old to list them. */
export const FALLBACK_MODES: { id: string; label: string; description?: string }[] = [
  { id: "default", label: "Ask first" },
  { id: "acceptEdits", label: "Accept edits" },
  { id: "plan", label: "Plan" },
  { id: "bypassPermissions", label: "Bypass permissions" },
];

export type Store = Pick<Storage, "getItem" | "setItem">;
const local = (): Store | undefined => {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
};
const read = (key: string, store = local()) => {
  try {
    return store?.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
};
const write = (key: string, value: string, store = local()) => {
  try {
    store?.setItem(key, value);
  } catch {}
};
const perHarness = (key: string, h: HarnessId) => (h === "claude" ? key : `${key}.${h}`);

/** The harnesses a runner can start sessions on, Claude Code first; none reported (an older runner): Claude Code. */
export function startableHarnesses(runner?: { harnesses?: { id: string }[] }): HarnessId[] {
  const offered = new Set((runner?.harnesses ?? []).map((h) => h.id));
  const list = HARNESS_ORDER.filter((h) => offered.has(h));
  return list.length ? list : ["claude"];
}

/** The agent picked last (when this runner has it), else the runner's first. */
export function pickHarness(offered: HarnessId[], picked = read(HARNESS_KEY) as HarnessId | undefined): HarnessId {
  return picked && offered.includes(picked) ? picked : offered[0]!;
}

/** What a harness starts on unless changed: the mode, model and effort it started on last here. */
export function remembered(h: HarnessId, store = local()): { mode: string; model: string; effort?: string } {
  return {
    mode: read(perHarness(MODE_KEY, h), store) ?? (h === "codex" ? "untrusted" : "default"),
    model: read(perHarness(MODEL_KEY, h), store) ?? "default",
    effort: read(perHarness(EFFORT_KEY, h), store),
  };
}

/** A session started: its runner, folder and settings are what the next one starts with. */
export function rememberStart(s: { runnerId: string; folder: string; harness: HarnessId; mode: string; model?: string; effort?: string }, store = local()) {
  write(RUNNER_KEY, s.runnerId, store);
  write(FOLDERS_KEY, JSON.stringify({ ...lastFolders(store), [s.runnerId]: s.folder }), store);
  write(HARNESS_KEY, s.harness, store);
  write(perHarness(MODE_KEY, s.harness), s.mode, store);
  write(perHarness(MODEL_KEY, s.harness), s.model ?? "default", store);
  if (s.effort) write(perHarness(EFFORT_KEY, s.harness), s.effort, store);
}

/** Picked in a running session's Model, Effort or Mode chip: that agent's next new session starts on it too. */
export function rememberSetting(h: HarnessId, s: { mode?: string; model?: string; effort?: string }, store = local()) {
  if (s.mode) write(perHarness(MODE_KEY, h), s.mode, store);
  if (s.model) write(perHarness(MODEL_KEY, h), s.model, store);
  if (s.effort) write(perHarness(EFFORT_KEY, h), s.effort, store);
}

function lastFolders(store = local()): Record<string, string> {
  try {
    const v = JSON.parse(read(FOLDERS_KEY, store) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

export interface DraftWorld {
  runners: { id: string; online?: boolean; userHome?: string }[];
  projects: Record<string, ProjectInfo[] | undefined>;
  /** a session's folder (its main checkout's, for a worktree), when this page knows the session */
  sessionFolder?: (runnerId: string, sessionId: string) => string | undefined;
  store?: Store;
}

/** A runner's folder for a new session: the one used last there (No folder too), else its most recent project, else No folder. */
export function runnerFolder(runnerId: string, w: DraftWorld): string {
  const home = w.runners.find((r) => r.id === runnerId)?.userHome;
  const last = lastFolders(w.store)[runnerId];
  if (last) return isNoFolder(last, home) ? NO_FOLDER : last;
  const newest = [...(w.projects[runnerId] ?? [])].filter((p) => !isNoFolder(p.path, home)).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  return newest?.path ?? NO_FOLDER;
}

/**
 * Whether runnerFolder's answer for a runner is its last word: a folder was used last there, or its
 * projects have come in. Before that its No folder only stands in (one of them may become the folder).
 */
export function runnerFolderKnown(runnerId: string, w: Pick<DraftWorld, "projects" | "store">): boolean {
  return lastFolders(w.store)[runnerId] !== undefined || w.projects[runnerId] !== undefined;
}

/**
 * Where New session (the sidebar, ⌘N, a host page) opens a draft: the runner and folder of what's
 * on screen (a session, or a draft), else the runner used last and its folder, else the first online
 * runner and its most recent project (or No folder). Nothing when no runner is online.
 */
export function draftTarget(route: Route, w: DraftWorld): { runnerId: string; path: string } | undefined {
  const online = w.runners.filter((r) => r.online);
  const up = (id: string) => online.some((r) => r.id === id);
  if (route.page === "new" && up(route.runnerId)) return { runnerId: route.runnerId, path: route.path ?? runnerFolder(route.runnerId, w) };
  if (route.page === "session" && up(route.runnerId)) {
    const path = w.sessionFolder?.(route.runnerId, route.sessionId);
    if (path) return { runnerId: route.runnerId, path: isNoFolder(path, w.runners.find((r) => r.id === route.runnerId)?.userHome) ? NO_FOLDER : path };
  }
  const last = read(RUNNER_KEY, w.store);
  const runnerId = last && up(last) ? last : online[0]?.id;
  return runnerId ? { runnerId, path: runnerFolder(runnerId, w) } : undefined;
}

/** What the draft starts: everything picked before the first message. */
export interface StartChoice {
  runnerId: string;
  harness: HarnessId;
  projectPath: string;
  /** omitted: the harness's default */
  model?: string;
  effort?: string;
  permissionMode: string;
  source?: BillingSource;
  /** the folder doesn't exist and the owner said to make it */
  createFolder?: boolean;
  /** in a new worktree of the folder's repo (SPEC §4) on this branch; `expectSetup`: the setup shown */
  worktree?: { branch: string; expectSetup?: string };
  /** in the harness's own TUI (SPEC §8) */
  terminal?: boolean;
}

/** A file attached in the draft: it uploads once the session exists. */
export interface Staged {
  upload: (runnerId: string, sessionId: string) => Promise<Attachment>;
}

export interface StartDeps {
  create: (runnerId: string, op: "newSession" | "newWorktreeSession", args: Record<string, unknown>) => Promise<{ sessionId: string }>;
  /** the normal send (store.ts sendPending): shown at once in the new session, Retry there on a failure */
  send: (runnerId: string, sessionId: string, text: string, attachments: Attachment[]) => void;
  /** to the session, in the draft's place in the history */
  open: (runnerId: string, sessionId: string, how: { terminal: boolean }) => void;
  /** text that couldn't go with its files: back in the new session's box, and why in its chat */
  keep: (runnerId: string, sessionId: string, text: string, why: string) => void;
  remember: (c: StartChoice) => void;
}

/**
 * Creates the session, then sends `text` (with `staged` files, uploaded first) by the normal send,
 * and goes to it. A failure to create throws, and nothing has changed: the draft keeps the text and
 * the choices. Once created it never throws: a send that fails shows in the session.
 */
export async function startSession(deps: StartDeps, c: StartChoice, text: string, staged: Staged[] = []): Promise<string> {
  const common = {
    harness: c.harness,
    projectPath: c.projectPath,
    ...(c.model && c.model !== "default" ? { model: c.model } : {}),
    ...(c.effort ? { effort: c.effort } : {}),
    permissionMode: c.permissionMode,
    ...(c.source ? { source: c.source } : {}),
    ...(c.terminal ? { terminal: true } : {}),
  };
  const { sessionId } = c.worktree
    ? await deps.create(c.runnerId, "newWorktreeSession", { ...common, branch: c.worktree.branch, ...(c.worktree.expectSetup !== undefined ? { expectSetup: c.worktree.expectSetup } : {}) })
    : await deps.create(c.runnerId, "newSession", { ...common, ...(c.createFolder ? { createFolder: true } : {}) });
  deps.remember(c);
  let attachments: Attachment[] = [];
  let failed: string | undefined;
  try {
    attachments = await Promise.all(staged.map((s) => s.upload(c.runnerId, sessionId)));
  } catch (e) {
    failed = `The files didn't upload: ${(e as Error).message}. Your message is back in the box.`;
  }
  // In the terminal the TUI drives: the text waits in the box (where Enter queues it for Back to Tether).
  if (failed || c.terminal) {
    if (text || failed) deps.keep(c.runnerId, sessionId, text, failed ?? "");
  } else if (text || attachments.length) deps.send(c.runnerId, sessionId, text, attachments);
  deps.open(c.runnerId, sessionId, { terminal: !!c.terminal });
  return sessionId;
}

/** The Agent chip's choices: the runner's harnesses (Claude Code first). */
export const agentChoices = (runner?: { harnesses?: { id: string }[] }) => startableHarnesses(runner).map((h) => ({ id: h, label: HARNESS_LABELS[h] }));


/** A harness's picks in this draft (unset: what it started on last, newSession.ts remembered). */
export interface Picks {
  mode: string;
  model: string;
  effort?: string;
  /** a model typed by hand ("Other model or deployment…"): sent though the list doesn't have it */
  custom?: boolean;
}


/** What the draft starts on now, from the harness's lists and the picks (as the dialog did before it). */
export function draftSettings(harness: HarnessId, models: ModelList | undefined, cur: Picks, deployments?: { name: string; model?: string }[], source?: BillingSource) {
  const modes = models?.permissionModes.length ? models.permissionModes : harness === "claude" ? FALLBACK_MODES : [];
  // A mode another harness (or an older list) had: this one's first instead.
  const mode = modes.some((m) => m.id === cur.mode) ? cur.mode : (modes[0]?.id ?? cur.mode);
  const modelOk = !models || models.models.some((m) => m.id === cur.model) || !!cur.custom;
  // Claude with nothing picked: what the runner starts it on, by that name.
  const listed = models?.models.length ? models.models : harness === "claude" ? [{ id: CLAUDE_UNSET.model, label: prettyModel(CLAUDE_UNSET.model) }] : [{ id: "default", label: "Default" }];
  const unpicked = harness === "claude" ? (findModel(listed, CLAUDE_UNSET.model)?.id ?? CLAUDE_UNSET.model) : "default";
  // Azure and Bedrock: the source's own models (deployments).
  const deployment = deployments && ((source === "bedrock" ? resolveSourceModel(deployments, cur.model) : deployments.find((d) => d.name === cur.model)?.name) ?? deployments[0]?.name);
  const modelValue = deployments ? deployment : modelOk && cur.model !== "default" ? cur.model : unpicked;
  const model = deployments ? deployment : modelOk && cur.model !== "default" ? cur.model : undefined;
  const modelChoices = deployments ? deployments.map((d) => ({ id: d.name, label: d.model && d.model !== d.name ? `${d.name} · ${d.model}` : d.name })) : listed.map((m) => ({ id: m.id, label: m.id === "default" ? modelLabel("default", models?.models) : m.label, description: "description" in m ? (m.description as string | undefined) : undefined }));
  const modelText = (modelValue && modelChoices.find((m) => m.id === modelValue)?.label) ?? (modelValue ? modelLabel(modelValue, models?.models) : "Default");
  const current = deployments ? undefined : findModel(models?.models ?? [], modelValue ?? "");
  const efforts = deployments ? [] : current?.efforts ? (models?.efforts ?? []).filter((e) => current.efforts!.includes(e.id)) : (models?.efforts ?? []);
  const effort = cur.effort && efforts.some((e) => e.id === cur.effort) ? cur.effort : undefined;
  const effortText = effort ? effortLabel(effort) : harness === "claude" && efforts.some((e) => e.id === CLAUDE_UNSET.effort) ? effortLabel(CLAUDE_UNSET.effort) : "Default";
  return { modes, mode, model, modelValue, modelText, modelChoices, deployments, efforts, effort, effortText };
}

