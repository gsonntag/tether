// A folder's project shells (SPEC §8), for the side panel's tabs: in a session (SessionView) and in a
// new session's draft (DraftSession), where shells can be opened before the first message. Shells
// belong to the folder on the runner, not to a session, so the draft's are the session's once it starts.

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { CommandLineIcon, PlusIcon } from "@heroicons/react/24/outline";
import type { ShellInfo } from "../../../shared/protocol";
import { rpc } from "../connection";
import { SHELL_TAB, shellOpened } from "../terminal";
import type { PanelTabItem } from "./PanelStrip";
import type { PanelState } from "./TerminalPanel";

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
  const [list, setList] = useState<{ for: string; shells: ShellInfo[] }>();
  const [error, setError] = useState<string>();
  const key = `${runnerId}\u0000${projectPath ?? ""}`;
  const shells = list?.for === key ? list.shells : [];
  const loaded = list?.for === key;
  const tabNow = useRef(panel?.tab);
  tabNow.current = panel?.tab;

  useEffect(() => {
    if (!enabled || !projectPath) return;
    let gone = false;
    const load = () =>
      rpc(runnerId, "listShells", { projectPath }).then(
        (r) => !gone && setList({ for: key, shells: r.shells }),
        // "Shell" waits on this: say why it can't open one.
        (e) => !gone && tabNow.current === SHELL_TAB && setError((e as Error).message),
      );
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [key, enabled]);

  /** A shell to the front of the panel. */
  const toShell = (id: string) => {
    beforeOpen?.();
    setError(undefined);
    setPanel({ tab: id });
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
    void rpc(runnerId, "newShell", { projectPath }).then(
      (sh) => {
        setList((l) => ({ for: key, shells: [...(l?.for === key ? l.shells : []).filter((x) => x.id !== sh.id), sh] }));
        if (auto) setPanel((p) => shellOpened(p, sh.id, true));
        else toShell(sh.id);
      },
      (e) => setError((e as Error).message),
    );
  };
  /** A shell is gone (×, or `exit` in it). Another comes to the front; the last one closes the panel. */
  const shellGone = (id: string) => {
    setList((l) => {
      const rest = (l?.for === key ? l.shells : []).filter((x) => x.id !== id);
      setPanel((p) => (!p || p.tab !== id ? p : rest[0] ? { ...p, tab: rest[0].id } : null));
      return { for: key, shells: rest };
    });
  };
  const closeShell = (id: string) => {
    setError(undefined);
    void rpc(runnerId, "closeShell", { shellId: id }).then(
      () => shellGone(id),
      (e) => setError((e as Error).message),
    );
  };

  /** The strip's shell tabs: one per shell (×), or "Shell" when there's none yet, then + New shell. */
  const tabs: PanelTabItem[] = !projectPath
    ? []
    : [
        ...(shells.length
          ? shells.map(
              (sh): PanelTabItem => ({
                key: sh.id,
                label: `Shell ${sh.n}`,
                selected: !!panel && !panel.hidden && panel.tab === sh.id,
                onPick: () => toShell(sh.id),
                title: sh.command,
                className: "t-term-tab",
                extra: sh.command && !/^(ba|z|fi|da|k)?sh$/.test(sh.command) ? <span className="t-term-cmd">{sh.command}</span> : undefined,
                onClose: () => closeShell(sh.id),
                closeLabel: `Close shell ${sh.n}`,
              }),
            )
          : [{ key: "shell", label: "Shell", icon: CommandLineIcon, selected: !!panel && panel.tab === SHELL_TAB, onPick: openShell, className: "t-term-tab" }]),
        { key: "new", label: "New shell", icon: PlusIcon, iconOnly: true, action: true, pinned: true, selected: false, onPick: () => newShell(), title: "New shell in this folder", className: "t-term-new" },
      ];

  return { shells, loaded, error, openShell, newShell, shellGone, tabs };
}
