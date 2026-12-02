// Put away the desktop sidebar, and bring it back from the page's title row (phones keep the drawer).

import { Icon } from "@astryxdesign/core/Icon";
import { ChevronDoubleLeftIcon, ChevronDoubleRightIcon } from "@heroicons/react/24/outline";
import { setSidebarHidden, useStore } from "../store";

export function HideSidebarButton() {
  return (
    <button type="button" className="t-side-toggle t-side-hide" aria-label="Hide sidebar" title="Hide sidebar" onClick={() => setSidebarHidden(true)}>
      <Icon icon={ChevronDoubleLeftIcon} size="sm" />
    </button>
  );
}

/** Only while the sidebar is hidden, at the start of a page's title row. */
export function ShowSidebarButton() {
  const hidden = useStore((s) => s.sidebarHidden);
  if (!hidden) return null;
  return (
    <button type="button" className="t-side-toggle t-side-show" aria-label="Show sidebar" title="Show sidebar" onClick={() => setSidebarHidden(false)}>
      <Icon icon={ChevronDoubleRightIcon} size="sm" />
    </button>
  );
}
