// The side panel's tab strip (Railyard's): a tab per terminal (each project shell, and the agent's
// own terminal UI), + for a new shell, then Diff. One is in front at a time; then the open tab's own
// actions and Close. SessionView decides which tabs a session has and what a pick does; the terminal
// panel and the Diff pane each draw the strip at their top.

import type { ReactNode } from "react";
import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { Icon } from "@astryxdesign/core/Icon";
import { CommandLineIcon, XMarkIcon } from "@heroicons/react/24/outline";

export type SideTab = "terminal" | "changes" | "files";

export interface PanelTabItem {
  key: string;
  label: string;
  icon?: typeof CommandLineIcon;
  selected: boolean;
  onPick: () => void;
  /** the tab's element id (a tabpanel's aria-labelledby) */
  id?: string;
  title?: string;
  /** more class names (the e2e scripts find terminals by .t-term-tab, the agent's by .t-term-agent) */
  className?: string;
  /** after the label: a shell's command, the agent's state */
  extra?: ReactNode;
  /** a × on the tab */
  onClose?: () => void;
  closeLabel?: string;
  /** only its icon (named for screen readers) */
  iconOnly?: boolean;
  /** an action (+ New shell), not a tab: a plain button */
  action?: boolean;
  /** stays in view after the tabs that scroll (+ New shell, Diff) */
  pinned?: boolean;
  /** an action with choices (+ on an SSH host in the Mac app: a shell there or on this Mac): it opens a menu of these */
  menu?: { key: string; label: string; icon?: typeof CommandLineIcon; onPick: () => void }[];
}

export interface PanelTabs {
  items: PanelTabItem[];
}

export function PanelStrip({ tabs, actions, onClose, closeLabel, closeTip = "Close" }: { tabs?: PanelTabs; actions?: ReactNode; onClose: () => void; closeLabel: string; closeTip?: string }) {
  return (
    <div className="t-panel-strip">
      <div className="t-panel-tabs" role="tablist" aria-label="Side panel">
        <div className="t-panel-tabs-scroll" role="presentation">{tabs?.items.filter((t) => !t.pinned).map(render)}</div>
        {tabs?.items.filter((t) => t.pinned).map(render)}
      </div>
      <div className="t-panel-actions">
        {actions}
        <button type="button" className="t-panel-icon" aria-label={closeLabel} title={closeTip} onClick={onClose}>
          <Icon icon={XMarkIcon} size="sm" />
        </button>
      </div>
    </div>
  );
}

function render(t: PanelTabItem) {
          const body = (
            <>
              {t.icon && <Icon icon={t.icon} size="sm" />}
              {!t.iconOnly && <span className="t-panel-tab-label">{t.label}</span>}
              {t.extra}
            </>
          );
          const cls = `t-panel-tab${t.className ? ` ${t.className}` : ""}`;
          if (t.action && t.menu)
            return (
              <DropdownMenu
                key={t.key}
                alignment="end"
                renderTrigger={(p) => (
                  <button type="button" className={cls} aria-label={t.label} title={t.title ?? t.label} {...p}>
                    {body}
                  </button>
                )}
              >
                {t.menu.map((m) => (
                  <DropdownMenuItem key={m.key} label={m.label} icon={m.icon} onClick={m.onPick} />
                ))}
              </DropdownMenu>
            );
          if (t.action)
            return (
              <button key={t.key} type="button" className={cls} aria-label={t.label} title={t.title ?? t.label} onClick={t.onPick}>
                {body}
              </button>
            );
          const tab = (
            <button
              key={t.key}
              type="button"
              role="tab"
              id={t.id}
              // Named for screen readers even where only the icon shows (a phone).
              aria-label={t.label}
              title={t.title}
              aria-selected={t.selected}
              className={cls}
              onClick={() => !t.selected && t.onPick()}
            >
              {body}
            </button>
          );
          if (!t.onClose) return tab;
          return (
            <span key={t.key} className={`t-panel-tab-wrap${t.selected ? " on" : ""}`}>
              {tab}
              <button type="button" className="t-panel-tab-x t-term-x" aria-label={t.closeLabel ?? `Close ${t.label}`} title={t.closeLabel ?? "Close"} onClick={t.onClose}>
                <XMarkIcon aria-hidden />
              </button>
            </span>
          );
}
