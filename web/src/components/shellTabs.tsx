// The side panel's shell tabs (SPEC §8), and in the Mac app this Mac's shells beside an SSH host's
// (SPEC §3a): a session on a host's runner can open a shell on the Local runner too, in the Mac's home
// folder, so a command can run on either computer. useShells holds the lists; this decides the tabs.

import { CommandLineIcon, ComputerDesktopIcon, PlusIcon, ServerIcon } from "@heroicons/react/24/outline";
import type { ShellInfo } from "../../../shared/protocol";
import { LOCAL_RUNNER_ID } from "../localMode";
import type { KnownRunner } from "../runners";
import { SHELL_TAB } from "../terminal";
import type { PanelTabItem } from "./PanelStrip";
import type { PanelState } from "./TerminalPanel";

/** A tab of one of this Mac's shells is `local:<its id>`: ids are each runner's own, so the host's and the Mac's could meet. */
export const LOCAL_TAB = "local:";
export const localTab = (id: string) => LOCAL_TAB + id;

/** Where this Mac's shells open beside a host's: the Local runner, in its home folder. */
export interface LocalPlace {
  runnerId: string;
  /** what its tabs say: the Local runner's name ("Local") */
  name: string;
  /** the Mac's home folder */
  home: string;
}

/** This Mac's shells, for the panel (TerminalPanel attaches them through the Local runner). */
export interface LocalShells extends LocalPlace {
  shells: ShellInfo[];
  /** a shell there ended (`exit` in it) */
  shellGone: (id: string) => void;
}

/**
 * Where this Mac's shells can open beside the session's runner's: only in the Mac app (local mode), only
 * on an SSH host's runner (a session on the Local runner has its shells already), and only once the
 * Local runner has said where its home is. Being offline doesn't hide them: its shells stay through a
 * blip, and a new one says why it can't open.
 */
export function localShellsHere(local: boolean, runnerId: string, localRunner: Pick<KnownRunner, "name" | "userHome"> | undefined): LocalPlace | undefined {
  if (!local || runnerId === LOCAL_RUNNER_ID || !localRunner?.userHome) return undefined;
  return { runnerId: LOCAL_RUNNER_ID, name: localRunner.name?.trim() || "Local", home: localRunner.userHome };
}

/** The shell a tab shows and the runner it attaches through (a tab of this Mac's: the Local runner). */
export function panelShell(tab: string, runnerId: string, shells: ShellInfo[], local: Pick<LocalShells, "runnerId" | "name" | "shells"> | undefined): { shell?: ShellInfo; runnerId: string; title: string; local: boolean } {
  if (tab.startsWith(LOCAL_TAB)) {
    const shell = local?.shells.find((s) => s.id === tab.slice(LOCAL_TAB.length));
    const name = local?.name ?? "Local";
    return { shell, runnerId: local?.runnerId ?? LOCAL_RUNNER_ID, title: shell ? `${name} · Shell ${shell.n}` : `${name} · Shell`, local: true };
  }
  const shell = shells.find((s) => s.id === tab);
  return { shell, runnerId, title: shell ? `Shell ${shell.n}` : "Shell", local: false };
}

/** The panel once a shell (its tab `gone`) has gone: `next` comes to the front; with none left it closes. */
export function afterShellGone<T extends { tab: string }>(panel: T | null, gone: string, next: string | undefined): T | null {
  if (!panel || panel.tab !== gone) return panel;
  return next ? { ...panel, tab: next } : null;
}

/** What comes forward when a shell goes: the host's first, else this Mac's first. */
export function nextShellTab(hostLeft: ShellInfo[], localLeft: ShellInfo[]): string | undefined {
  return hostLeft[0]?.id ?? (localLeft[0] ? localTab(localLeft[0].id) : undefined);
}

const plainShell = (command?: string) => !command || /^(ba|z|fi|da|k)?sh$/.test(command);

export type ShellWhere = "host" | "local";

/**
 * The strip's shell tabs: the folder's shells (×), or "Shell" when there's none yet, then this Mac's
 * (in the Mac app, on a host), then +: New shell, or with this Mac's too a menu of the two computers.
 */
export function shellTabs({
  panel,
  shells,
  local,
  hostName,
  pick,
  openShell,
  newShell,
  closeShell,
}: {
  panel: PanelState | null;
  shells: ShellInfo[];
  /** this Mac's shells, offered beside the host's */
  local?: { name: string; shells: ShellInfo[] };
  /** the session's runner's name, for the + menu */
  hostName: string;
  /** a tab to the front (a host shell's id, or localTab(id)) */
  pick: (tab: string) => void;
  openShell: () => void;
  newShell: (where: ShellWhere) => void;
  closeShell: (where: ShellWhere, id: string) => void;
}): PanelTabItem[] {
  const front = (tab: string) => !!panel && !panel.hidden && panel.tab === tab;
  const shellTab = (sh: ShellInfo, where: ShellWhere): PanelTabItem => {
    const mac = where === "local" && !!local;
    const tab = mac ? localTab(sh.id) : sh.id;
    const label = mac ? `${local.name} · Shell ${sh.n}` : `Shell ${sh.n}`;
    return {
      key: tab,
      label,
      ...(mac ? { icon: ComputerDesktopIcon } : {}),
      selected: front(tab),
      onPick: () => pick(tab),
      // Where it runs: a host's in the folder it opened in, this Mac's in its home folder.
      title: `${mac ? `On this computer (${local.name}), in ${sh.projectPath}` : `In ${sh.projectPath}`}${sh.command ? `: ${sh.command}` : ""}`,
      className: mac ? "t-term-tab t-term-local" : "t-term-tab",
      extra: plainShell(sh.command) ? undefined : <span className="t-term-cmd">{sh.command}</span>,
      onClose: () => closeShell(where, sh.id),
      closeLabel: mac ? `Close ${local.name} shell ${sh.n}` : `Close shell ${sh.n}`,
    };
  };
  const localOnes = local?.shells ?? [];
  const add: PanelTabItem = {
    key: "new",
    label: "New shell",
    icon: PlusIcon,
    iconOnly: true,
    action: true,
    pinned: true,
    selected: false,
    onPick: () => newShell("host"),
    title: local ? `New shell on ${hostName} or on ${local.name}` : "New shell in this folder",
    className: "t-term-new",
    ...(local
      ? {
          menu: [
            { key: "host", label: `New shell on ${hostName}`, icon: ServerIcon, onPick: () => newShell("host") },
            { key: "local", label: `New shell on ${local.name}`, icon: ComputerDesktopIcon, onPick: () => newShell("local") },
          ],
        }
      : {}),
  };
  // "Shell" stands for the host's first shell while there's none: with only this Mac's, just while ❯_ waits for one.
  const placeholder = !shells.length && (!localOnes.length || panel?.tab === SHELL_TAB);
  return [
    ...shells.map((sh) => shellTab(sh, "host")),
    ...(placeholder ? [{ key: "shell", label: "Shell", icon: CommandLineIcon, selected: !!panel && panel.tab === SHELL_TAB, onPick: openShell, className: "t-term-tab" } satisfies PanelTabItem] : []),
    ...localOnes.map((sh) => shellTab(sh, "local")),
    add,
  ];
}
