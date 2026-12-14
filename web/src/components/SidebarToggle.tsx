// Put away the desktop sidebar, and bring it back from the page's title row. On a phone the same
// place has the button that opens the drawer (the shell's own top bar is hidden, app.css).

import { Icon } from "@astryxdesign/core/Icon";
import { useAppShellMobile } from "@astryxdesign/core/AppShell";
import { Bars3Icon, ChevronDoubleLeftIcon, ChevronDoubleRightIcon } from "@heroicons/react/24/outline";
import { setSidebarHidden, useStore } from "../store";
import { waitingOn } from "../sessionList";

export function HideSidebarButton() {
  return (
    <button type="button" className="t-side-toggle t-side-hide" aria-label="Hide sidebar" title="Hide sidebar" onClick={() => setSidebarHidden(true)}>
      <Icon icon={ChevronDoubleLeftIcon} size="sm" />
    </button>
  );
}

/** At the start of a page's title row: while the sidebar is hidden (desktop), or always on a phone (the drawer). */
export function ShowSidebarButton() {
  const hidden = useStore((s) => s.sidebarHidden);
  const mobile = useAppShellMobile();
  // A dot on the phone's menu button: something on another session needs you.
  const needs = useStore((s) => Object.keys(s.summaries).some((id) => waitingOn(s.summaries, id).length > 0));
  if (mobile.isMobile)
    return (
      <button type="button" className="t-side-toggle t-side-menu" aria-label="Open navigation" title="Sessions" onClick={() => useStore.setState({ sidebarOpen: true })}>
        <Icon icon={Bars3Icon} size="sm" />
        {needs && <span className="t-menu-dot" aria-hidden="true" />}
      </button>
    );
  if (!hidden) return null;
  return (
    <button type="button" className="t-side-toggle t-side-show" aria-label="Show sidebar" title="Show sidebar" onClick={() => setSidebarHidden(false)}>
      <Icon icon={ChevronDoubleRightIcon} size="sm" />
    </button>
  );
}
