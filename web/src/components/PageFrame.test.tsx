(globalThis as any).location ??= { protocol: "http:", host: "localhost", hash: "", search: "" };
(globalThis as any).document ??= { addEventListener() {}, removeEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {}, removeEventListener() {} };
(globalThis as any).requestAnimationFrame ??= () => 0;
(globalThis as any).matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
(globalThis as any).localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };

import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AppShellMobileContext } from "@astryxdesign/core/AppShell";

const { ShortLink } = await import("./ShortLink");
const { SessionView } = await import("./SessionView");
const { Blocked } = await import("../App");

const phone = { isMobile: true, isMobileNavOpen: false, toggleMobileNav() {}, openMobileNav() {}, closeMobileNav() {}, isMobileNavEnabled: true, hasAutoToggle: false };
const onPhone = (el: React.ReactNode) => renderToStaticMarkup(<AppShellMobileContext value={phone}>{el}</AppShellMobileContext>);

// The shell's own top bar is off on phones (App.tsx): every page has to bring the drawer's button.
test("pages without a header of their own still have the menu button on a phone", () => {
  expect(onPhone(<SessionView runnerId="r" sessionId="claude:s" />)).toContain('aria-label="Open navigation"');
  expect(onPhone(<ShortLink code="abc" />)).toContain('aria-label="Open navigation"');
  expect(onPhone(<Blocked auth="signedOut" />)).toContain('aria-label="Open navigation"');
});
