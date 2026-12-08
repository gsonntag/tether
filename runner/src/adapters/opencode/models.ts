// What OpenCode offers (probed on 1.19.6): `GET /config/providers` lists the providers its config
// and auth make available, each model with its name, limits and `variants` (reasoning efforts);
// `GET /config` has the configured default (`model`, "<provider>/<model>"). A Tether model id is
// "<provider>/<model>"; "default" leaves the choice to OpenCode's config.

import type { Choice, ModelList, ModelOption } from "../../../../shared/transcript";
import type { OcClient } from "./client";
import { knownWindows } from "./db";
import { MODE_CHOICES } from "./modes";

export interface OcProvider {
  id: string;
  name?: string;
  models?: Record<string, { id?: string; name?: string; limit?: { context?: number }; variants?: Record<string, unknown>; status?: string }>;
}

const MODELS_MS = 5 * 60_000;
/** By folder: a project's own config can add providers and models, and pick its default. */
const cached = new Map<string, { at: number; list: ModelList; defaultModel?: string }>();

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const byEffort = (a: string, b: string) => (EFFORT_ORDER.indexOf(a) + 1 || 99) - (EFFORT_ORDER.indexOf(b) + 1 || 99) || a.localeCompare(b);
const label = (e: string) => ({ none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" })[e] ?? e.charAt(0).toUpperCase() + e.slice(1);

/** The model list from what the server reports. */
/** `bare`: a private host's provider, whose models Tether names without it (a deployment's name). */
export function modelList(providers: OcProvider[], defaultModel?: string, bare?: string): ModelList {
  const models: ModelOption[] = [];
  const efforts = new Set<string>();
  for (const p of providers) {
    for (const [key, m] of Object.entries(p.models ?? {})) {
      if (m?.status === "deprecated") continue;
      const id = p.id === bare ? key : `${p.id}/${key}`;
      const variants = Object.keys(m?.variants ?? {}).sort(byEffort);
      variants.forEach((v) => efforts.add(v));
      const context = Number(m?.limit?.context);
      if (context > 0) knownWindows.set(`${p.id}/${key}`, context);
      models.push({ id, label: m?.name ? `${m.name}` : key, description: p.name ?? p.id, ...(variants.length ? { efforts: variants } : {}) });
    }
  }
  const def = defaultModel && models.find((m) => m.id === defaultModel);
  const head: ModelOption = { id: "default", label: "Default", description: "OpenCode's configured model", ...(defaultModel ? { resolved: defaultModel } : {}), ...(def && def.efforts ? { efforts: def.efforts } : {}) };
  const effortChoices: Choice[] = [...efforts].sort(byEffort).map((e) => ({ id: e, label: label(e) }));
  return { models: [head, ...models], efforts: effortChoices, permissionModes: MODE_CHOICES };
}

/** The server's model list (cached a few minutes). */
export async function fetchModels(c: OcClient, directory?: string, fresh = false, bare?: string): Promise<{ list: ModelList; defaultModel?: string }> {
  const key = directory ?? "";
  const had = cached.get(key);
  if (!bare && !fresh && had && Date.now() - had.at < MODELS_MS) return had;
  const [r, config] = await Promise.all([
    c.req<{ providers?: OcProvider[]; default?: Record<string, string> }>("GET", "/config/providers", { ...(directory ? { directory } : {}) }),
    c.req<{ model?: string }>("GET", "/config", { ...(directory ? { directory } : {}) }).catch(() => undefined),
  ]);
  const providers = r?.providers ?? [];
  // The configured model, else OpenCode's pick for the first provider it lists.
  const firstDefault = providers.map((p) => (r?.default?.[p.id] ? `${p.id}/${r.default[p.id]}` : undefined)).find(Boolean);
  let defaultModel = typeof config?.model === "string" ? config.model : firstDefault;
  if (bare && defaultModel?.startsWith(`${bare}/`)) defaultModel = defaultModel.slice(bare.length + 1);
  const out = { at: Date.now(), list: modelList(providers, defaultModel, bare), ...(defaultModel ? { defaultModel } : {}) };
  // A private host's list is its own: never the main server's cache.
  if (!bare) cached.set(key, out);
  return out;
}

/** The model a session's "default" runs now in that folder, when known. */
export const defaultModel = (directory?: string) => cached.get(directory ?? "")?.defaultModel;

export function forgetModels() {
  cached.clear();
}
