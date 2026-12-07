// Where OpenCode keeps things (probed on 1.19.6, `opencode debug paths` / `opencode db path`): its
// SQLite store under $XDG_DATA_HOME/opencode (default ~/.local/share/opencode), and the models.dev
// catalog it caches under $XDG_CACHE_HOME/opencode. Read each time, so tests can point them elsewhere.

import { homedir } from "node:os";
import { join } from "node:path";

const xdg = (name: string, fallback: string) => process.env[name] || join(homedir(), fallback);

/** OpenCode's data folder: its database, logs and snapshots. */
export const ocDataDir = () => join(xdg("XDG_DATA_HOME", ".local/share"), "opencode");

/** OpenCode's database: `OPENCODE_DB` when set (OpenCode reads it too), else opencode.db in its data folder. */
export const ocDbPath = () => process.env.OPENCODE_DB || join(ocDataDir(), "opencode.db");

/** Tether's plugin, in every OpenCode server Tether starts (plugin/tether.js). */
export const PLUGIN = join(import.meta.dir, "plugin", "tether.js");

/** The models.dev catalog OpenCode caches (provider → models → limits), for context windows. */
export const ocModelsCache = () => join(xdg("XDG_CACHE_HOME", ".cache"), "opencode", "models.json");
