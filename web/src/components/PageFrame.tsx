// A page with no header of its own (a session still opening, a short link, the sign-in note): the
// page head anyway, so a phone always has the button that opens the drawer (App.tsx turns the
// shell's own top bar off), and the content centred under it.

import { ShowSidebarButton } from "./SidebarToggle";

export function PageFrame({ title, children }: { title?: string; children: React.ReactNode }) {
  return (
    <div className="t-page t-page-frame">
      <div className="t-page-head">
        <ShowSidebarButton />
        {title && <h1>{title}</h1>}
      </div>
      <div className="t-page-body t-page-center">{children}</div>
    </div>
  );
}
