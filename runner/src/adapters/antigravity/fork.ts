// Forking an Antigravity session (SPEC §16): ACP's `session/fork` (agy 1.5.23 and later). It takes the
// whole conversation: Antigravity has no way to say where to stop (capabilities.forkAt "end").
// The fork is read back before it's handed over: its replay must match, else it's deleted.

import type { AdapterFork, ForkRequest } from "../../core/adapter";
import { discardStore, reader } from "./store";

export const agyFork: AdapterFork = {
  async fork(r: ForkRequest) {
    if (r.upTo) throw new Error("Antigravity can only fork a whole conversation, once its turn has finished.");
    const want = (await reader.replay(r.nativeId, r.projectPath)).msgs;
    const id = await reader.fork(r.nativeId, r.projectPath);
    try {
      const got = (await reader.replay(id, r.projectPath)).msgs;
      const same = got.length === want.length && got.every((m, i) => m.id === want[i]!.id && m.role === want[i]!.role);
      if (!same) throw new Error(`Antigravity read the fork back with ${got.length} messages, not ${want.length}.`);
    } catch (e) {
      await discardStore(id);
      throw e;
    }
    reader.forget();
    return id;
  },
  async discard(nativeId) {
    await discardStore(nativeId);
    reader.forget();
  },
};
