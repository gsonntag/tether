// What a private OpenCode host is made of, shared by the host process (privateHost.ts) and the
// runner's side of it (sources.ts): its folders, its provider, its environment.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../../credentials";
import type { Billing } from "../../../../shared/transcript";
import { BEDROCK_LABEL } from "../../../../shared/credentials";
import { childEnv } from "../../childEnv";
import type { OcSource } from "./gateway";

let keysOverride: string | undefined;
/** Tests: hosts somewhere of their own. */
export const setKeysDirForTests = (dir: string | undefined) => void (keysOverride = dir);
export const keysDir = () => keysOverride ?? join(DATA_DIR, "opencode-keys");
export const hostHome = (id: string) => join(keysDir(), id);
export const HOST_ID = /^[a-f0-9]{32}$/;

/** Every host's database, for discovery and usage (read-only). */
export function hostDbs(): string[] {
  try {
    return readdirSync(keysDir())
      .filter((d) => HOST_ID.test(d))
      .map((d) => hostDb(hostHome(d)))
      .filter((f) => existsSync(f));
  } catch {
    return [];
  }
}

/** Each host's database with the source it's on (its server record), for Settings → Usage. */
export function hostStores(): { db: string; source: string }[] {
  return hostDbs().flatMap((db) => {
    const home = db.slice(0, db.indexOf("/xdg/"));
    try {
      const source = JSON.parse(readFileSync(join(home, "server.json"), "utf8"))?.source;
      return typeof source === "string" ? [{ db, source }] : [];
    } catch {
      return [];
    }
  });
}

/** The host's own XDG folders: OpenCode's config, data (its database), state and cache live there. */
export const xdgOf = (home: string) => ({ config: join(home, "xdg", "config"), data: join(home, "xdg", "data"), state: join(home, "xdg", "state"), cache: join(home, "xdg", "cache") });

/** The host's database (OpenCode's own, in its data folder). */
export const hostDb = (home: string) => join(xdgOf(home).data, "opencode", "opencode.db");
export const hostConfigDir = (home: string) => join(xdgOf(home).config, "opencode");
/** Bump when a running private server needs to pick up new launch settings. */
export const HOST_CONFIG_VERSION = 1;

/**
 * The one provider a host's OpenCode knows. OpenAI and Anthropic keep OpenCode's own ids, so its
 * catalog of their models (limits, variants) applies; Azure and Bedrock are Tether's own, listing
 * the configured deployments and models.
 */
export function hostProvider(source: OcSource): { id: string; name: string } {
  switch (source) {
    case "openai":
      return { id: "openai", name: "OpenAI API key" };
    case "anthropic":
      return { id: "anthropic", name: "Anthropic API key" };
    case "azure":
      return { id: "tether-azure", name: "Azure" };
    case "bedrock":
      return { id: "tether-bedrock", name: BEDROCK_LABEL };
  }
}

export const sourceBilling = (source: OcSource): Billing =>
  source === "bedrock" ? { source, kind: "provider", label: BEDROCK_LABEL } : source === "azure" ? { source, kind: "provider", label: "Azure" } : { source, kind: "apiKey", label: source === "openai" ? "OpenAI API key" : "Anthropic API key" };

/** Variables a host's OpenCode (and the shells its agent runs) never gets: other providers' keys, Tether's, cloud credentials, OpenCode's own config. */
const STRIPPED = /^(OPENAI_|AZURE_|ANTHROPIC_|AWS_|TETHER_|OPENCODE_|CLAUDE_|CODEX_|GOOGLE_|GEMINI_|VERTEX|OPENROUTER_|GROQ_|MISTRAL_|XAI_|DEEPSEEK_|TOGETHER_|FIREWORKS_|CEREBRAS_|HF_|HUGGINGFACE|COPILOT_|GITHUB_COPILOT)|_API_KEY$/;

/** The person's own values of what a host overrides, for the agent's shells. */
export function shellRestore(from: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) out[k] = from[k] ?? "";
  // npm's own defaults when the person set none.
  out.npm_config_cache = from.npm_config_cache ?? (from.HOME ? join(from.HOME, ".npm") : "");
  out.npm_config_prefer_offline = from.npm_config_prefer_offline ?? "false";
  return out;
}

/** The environment a host's `opencode serve` runs with. */
/** The HOME a host's OpenCode runs with: OpenCode reads `~/.opencode` (providers, plugins, its own installs) there. */
export const hostHomeDir = (home: string) => join(home, "home");

/**
 * The environment a host's `opencode serve` (and `opencode import`) runs with. Its HOME is the
 * host's own (`<host>/home`): OpenCode reads providers and plugins from `~/.opencode` and installs
 * into it, so the person's would otherwise reach a key's session. Tether's plugin gives the shells
 * the agent runs their real HOME back (TETHER_OC_HOME).
 */
export function hostEnv(home: string, password: string, from: Record<string, string | undefined> = process.env): Record<string, string> {
  const env = childEnv({}, from);
  for (const k of Object.keys(env)) if (STRIPPED.test(k)) delete env[k];
  const x = xdgOf(home);
  const realHome = from.HOME;
  return {
    ...env,
    HOME: hostHomeDir(home),
    ...(realHome ? { TETHER_OC_HOME: realHome } : {}),
    // What the agent's shells get back (plugin/tether.js): the person's own XDG folders and npm
    // settings, as the runner had them (an empty XDG folder means its default, as one unset does).
    TETHER_OC_RESTORE: JSON.stringify(shellRestore(from)),
    // OpenCode installs its own packages (its plugin API) into a new config folder with npm, and the
    // first session waits for it: npm's package cache stays the person's (a cache, not config), else
    // every new host downloads it again (about 120 MB, two minutes; measured on 1.19.6).
    ...(!from.npm_config_cache && realHome ? { npm_config_cache: join(realHome, ".npm") } : {}),
    npm_config_prefer_offline: "true",
    XDG_CONFIG_HOME: x.config,
    XDG_DATA_HOME: x.data,
    XDG_STATE_HOME: x.state,
    XDG_CACHE_HOME: x.cache,
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    // The release ships a catalog; a private server doesn't need to refresh it into every XDG cache.
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    // A project's own opencode.json could add providers or point this one elsewhere.
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_CLIENT: "tether",
  };
}
