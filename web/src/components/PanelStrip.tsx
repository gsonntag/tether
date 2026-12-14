// The side panel's tab strip (Railyard's): Terminal, Changes and Files beside the chat, one at a
// time, then the open tab's own actions and Close. SessionView decides which tabs a session has and
// what a pick does; the terminal panel and the Changes pane each draw the strip at their top.

import { Icon } from "@astryxdesign/core/Icon";
import { CommandLineIcon, DocumentTextIcon, FolderIcon, XMarkIcon } from "@heroicons/react/24/outline";

export type SideTab = "terminal" | "changes" | "files";

const LABELS: Record<SideTab, string> = { terminal: "Terminal", changes: "Changes", files: "Files" };
const ICONS: Record<SideTab, typeof CommandLineIcon> = { terminal: CommandLineIcon, changes: DocumentTextIcon, files: FolderIcon };

export interface PanelTabs {
  /** the tabs this session has, in order */
  tabs: SideTab[];
  onPick: (tab: SideTab) => void;
}

export function PanelStrip({ tabs, active, actions, onClose, closeLabel, closeTip = "Close" }: { tabs?: PanelTabs; active: SideTab; actions?: React.ReactNode; onClose: () => void; closeLabel: string; closeTip?: string }) {
  const list = tabs?.tabs.length ? tabs.tabs : [active];
  return (
    <div className="t-panel-strip">
      <div className="t-panel-tabs" role="tablist" aria-label="Side panel">
        {list.map((t) => (
          <button key={t} type="button" role="tab" id={`t-panel-tab-${t}`} aria-label={LABELS[t]} title={LABELS[t]} aria-selected={t === active} className="t-panel-tab" onClick={() => t !== active && tabs?.onPick(t)}>
            <Icon icon={ICONS[t]} size="sm" />
            <span>{LABELS[t]}</span>
          </button>
        ))}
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
