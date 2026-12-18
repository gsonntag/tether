// A folder's project shells (SPEC §8), for the side panel's tabs: in a session (SessionView) and in a
// new session's draft (DraftSession), where shells can be opened before the first message. Shells
// belong to the folder on the runner, not to a session, so the draft's are the session's once it starts.
// In the Mac app, on an SSH host's runner, this Mac's shells come too (SPEC §3a; shellTabs.tsx).

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ShellInfo } from "../../../shared/protocol";
import { rpc } from "../connection";
import { LOCAL_RUNNER_ID } from "../localMode";
import { useStore } from "../store";
import { SHELL_TAB, shellOpened } from "../terminal";
import type { PanelTabItem } from "./PanelStrip";
import { afterShellGone, localShellsHere, localTab, nextShellTab, shellTabs, type LocalShells, type ShellWhere } from "./shellTabs";
import type { PanelState } from "./TerminalPanel";

/** One runner's shells in one folder: listed while `enabled` (every few seconds: they come and go on other devices too). */
function useRunnerShells(runnerId: string, projectPath: string | undefined, enabled: boolean, onListError: (m: string) => void) {
  const [list, setList] = useState<{ for: string; shells: ShellInfo[] }>();
  const key = `${runnerId}\u0000${projectPath ?? ""}`;
  const shells = list?.for === key ? list.shells : [];
  const loaded = list?.for === key;
  const onErr = useRef(onListError);
  onErr.current = onListError;

  useEffect(() => {
    if (!enabled || !projectPath) return;
    let gone = false;
    const load = () =>
      rpc(runnerId, "listShells", { projectPath }).then(
        (r) => !gone && setList({ for: key, shells: r.shells }),
        (e) => !gone && onErr.current((e as Error).message),
      );
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [key, enabled]);

  const create = async () => {
    if (!projectPath) throw new Error("There's no folder for a shell here.");
    const sh = await rpc(runnerId, "newShell", { projectPath });
    // Another folder's list by now (the draft's folder changed meanwhile): that one stays as it is.
    setList((l) => (l && l.for !== key ? l : { for: key, shells: [...(l?.shells ?? []).filter((x) => x.id !== sh.id), sh] }));
    return sh;
  };
  const drop = (id: string) => setList((l) => (l && l.for !== key ? l : { for: key, shells: (l?.shells ?? []).filter((x) => x.id !== id) }));
  return { shells, loaded, create, drop };
}

export function useShells({
  runnerId,
  projectPath,
  enabled,
  panel,
  setPanel,
  beforeOpen,
}: {
  runnerId: string;
  /** the folder; none: no shells (a side chat, a subagent, a folder that doesn't exist yet) */
  projectPath: string | undefined;
  /** looked at (every few seconds: they come and go on other devices too) while this holds */
  enabled: boolean;
  panel: PanelState | null;
  setPanel: Dispatch<SetStateAction<PanelState | null>>;
  /** before a shell comes to the front: whatever shares the panel's place steps aside */
  beforeOpen?: () => void;
}) {
  const [error, setError] = useState<string>();
  const tabNow = useRef(panel?.tab);
  tabNow.current = panel?.tab;
  const placeNow = useRef("");
  placeNow.current = `${runnerId}\u0000${projectPath ?? ""}`;
  const hostName = useStore((s) => {
    const r = s.runners.find((x) => x.id === runnerId);
    return r?.name || r?.hostname || runnerId;
  });
  // In the Mac app, on an SSH host's runner: this Mac's shells too, in its home folder.
  const localMode = useStore((s) => s.local);
  const localRunner = useStore((s) => s.runners.find((r) => r.id === LOCAL_RUNNER_ID));
  const here = projectPath ? localShellsHere(localMode, runnerId, localRunner) : undefined;

  // "Shell" waits on this: say why it can't open one.
  const host = useRunnerShells(runnerId, projectPath, enabled, (m) => tabNow.current === SHELL_TAB && setError(m));
  // A failed listing of this Mac's just leaves the last one.
  const mac = useRunnerShells(here?.runnerId ?? LOCAL_RUNNER_ID, here?.home, enabled && !!here, () => {});
  const macShells = here ? mac.shells : [];
  const latest = useRef({ host: host.shells, local: macShells });
  latest.current = { host: host.shells, local: macShells };

  /** A tab to the front of the panel. */
  const toTab = (tab: string) => {
    beforeOpen?.();
    setError(undefined);
    setPanel({ tab });
  };
  /** ❯_: the folder's first shell, or a new one (TerminalPanel makes it). */
  const openShell = () => {
    beforeOpen?.();
    setError(undefined);
    setPanel({ tab: SHELL_TAB });
  };
  /** + New shell (`auto`: the one ❯_ waits for, which only comes forward if you're still waiting for it). */
  const newShell = (auto = false) => {
    if (!projectPath) return;
    setError(undefined);
    const asked = `${runnerId}\u0000${projectPath}`;
    host.create().then(
      (sh) => {
        // Made for a folder this panel has since left (a draft's folder changed): it stays there, out of the way.
        if (placeNow.current !== asked) return;
        if (auto) setPanel((p) => shellOpened(p, sh.id, true));
        else toTab(sh.id);
      },
      (e) => placeNow.current === asked && setError((e as Error).message),
    );
  };
  /** + New shell on this Mac: in its home folder, through the Local runner. */
  const newLocalShell = () => {
    if (!here) return;
    setError(undefined);
    mac.create().then(
      (sh) => toTab(localTab(sh.id)),
      (e) => setError((e as Error).message),
    );
  };
  /** A shell is gone (×, or `exit` in it). Another comes to the front, the host's first; the last one closes the panel. */
  const gone = (where: ShellWhere, id: string) => {
    (where === "local" ? mac : host).drop(id);
    const { host: h, local: l } = latest.current;
    const next = nextShellTab(
      where === "host" ? h.filter((x) => x.id !== id) : h,
      where === "local" ? l.filter((x) => x.id !== id) : l,
    );
    setPanel((p) => afterShellGone(p, where === "local" ? localTab(id) : id, next));
  };
  const shellGone = (id: string) => gone("host", id);
  const closeShell = (where: ShellWhere, id: string) => {
    setError(undefined);
    void rpc(where === "local" ? (here?.runnerId ?? LOCAL_RUNNER_ID) : runnerId, "closeShell", { shellId: id }).then(
      () => gone(where, id),
      (e) => setError((e as Error).message),
    );
  };

  /** The strip's shell tabs: one per shell (×), or "Shell" when there's none yet, then + New shell. */
  const tabs: PanelTabItem[] = !projectPath
    ? []
    : shellTabs({
        panel,
        shells: host.shells,
        local: here && { name: here.name, shells: macShells },
        hostName,
        pick: toTab,
        openShell,
        newShell: (where) => (where === "local" ? newLocalShell() : newShell()),
        closeShell,
      });

  /** this Mac's shells, for TerminalPanel */
  const local: LocalShells | undefined = here && { ...here, shells: macShells, shellGone: (id) => gone("local", id) };
  return { shells: host.shells, loaded: host.loaded, error, openShell, newShell, shellGone, tabs, local };
}
