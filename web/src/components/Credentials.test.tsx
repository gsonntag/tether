import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { KnownRunner } from "../runners";

(globalThis as any).location ??= { protocol: "http:", host: "localhost", hash: "#/settings/credentials", replace() {} };
(globalThis as any).document ??= { addEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {} };
(globalThis as any).requestAnimationFrame ??= () => 0;

const { Settings } = await import("./Credentials");

const runner = (id: string, extra: Partial<KnownRunner> = {}): KnownRunner => ({
  id,
  name: id,
  hostname: `${id}.local`,
  version: "0.2.0",
  protocol: 1,
  harnesses: [],
  online: true,
  lastSeen: 1,
  ...extra,
});

test("shared person with only drive or view runners sees only Notifications in menu", () => {
  const drivenRunner = runner("box-driven", { access: "drive" });
  const html = renderToStaticMarkup(
    <Settings page="credentials" runners={[drivenRunner]} role="editor" />,
  );

  // Nav menu must only contain Notifications, nothing else
  expect(html).toContain('href="#/settings/notifications"');
  expect(html).not.toContain('href="#/settings/credentials"');
  expect(html).not.toContain('href="#/settings/runners"');
  expect(html).not.toContain('href="#/settings/azure"');
  expect(html).not.toContain('href="#/settings/agents"');
  expect(html).not.toContain('href="#/settings/updates"');
  expect(html).not.toContain('href="#/settings/usage"');
  expect(html).not.toContain('href="#/settings/accounts"');
  expect(html).not.toContain('href="#/settings/bedrock"');
  // Display is about this device, like Notifications.
  expect(html).toContain('href="#/settings/display"');

  // Renders Notifications directly instead of "No runner connected" or "offline" error
  expect(html).toContain("Notifications");
  expect(html).not.toContain("No runner connected.");
  expect(html).not.toContain("Runner offline.");
});

test("owner with managed runner sees full settings menu", () => {
  const managedRunner = runner("main-dev");
  const html = renderToStaticMarkup(
    <Settings page="credentials" runners={[managedRunner]} role="owner" />,
  );

  expect(html).toContain('href="#/settings/runners"');
  expect(html).toContain('href="#/settings/credentials"');
  expect(html).toContain('href="#/settings/azure"');
  expect(html).toContain('href="#/settings/notifications"');
  expect(html).toContain('href="#/settings/agents"');
  expect(html).toContain('href="#/settings/updates"');
  expect(html).toContain('href="#/settings/usage"');
  expect(html).toContain('href="#/settings/accounts"');
  expect(html).toContain('href="#/settings/bedrock"');
  expect(html).toContain('href="#/settings/display"');
});

test("runner pickers list only runners that allow the page's ops", () => {
  const managedRunner1 = runner("r-manage1", { name: "Managed 1" });
  const managedRunner2 = runner("r-manage2", { name: "Managed 2" });
  const drivenRunner = runner("r-drive", { name: "Driven", access: "drive" });

  const html = renderToStaticMarkup(
    <Settings page="credentials" runners={[managedRunner1, managedRunner2, drivenRunner]} role="owner" />,
  );

  // Both managed runners appear in the picker
  expect(html).toContain("Managed 1");
  expect(html).toContain("Managed 2");
  // The driven runner must NOT appear in the Credentials runner picker
  expect(html).not.toContain("Driven");
});

test("a deep link survives the first render before hello and the runner list arrive", async () => {
  // First render: no user yet, no runners. Only Notifications is usable, and it is what shows.
  const before = renderToStaticMarkup(<Settings page="credentials" runners={[]} />);
  expect(before).toContain('href="#/settings/notifications" aria-current="page"');
  // An owner whose runners are not listed yet sees Runners.
  expect(renderToStaticMarkup(<Settings page="credentials" runners={[]} role="owner" />)).toContain('href="#/settings/runners" aria-current="page"');
  // Once hello and the runners frame are in, the same asked page shows Credentials.
  const after = renderToStaticMarkup(<Settings page="credentials" runners={[runner("main-dev")]} role="owner" />);
  expect(after).toContain('href="#/settings/credentials" aria-current="page"');
  // That only holds if the early fallback never rewrote the URL (the route is the hash). Static
  // rendering runs no effects, so check the source: Settings must not replace or assign the hash.
  const source = await Bun.file(new URL("./Credentials.tsx", import.meta.url)).text();
  expect(source).not.toMatch(/location\.(replace|assign)\(|location\.hash\s*=[^=]/);
});

test("Settings → Foliation: its route; never in the web app, even with a desktop bridge (settings.test.ts covers local mode)", async () => {
  const { parseRoute, formatRoute } = await import("../route");
  expect(parseRoute("#/settings/foliation")).toEqual({ page: "foliation" });
  expect(formatRoute({ page: "foliation" })).toBe("#/settings/foliation");
  const g = globalThis as { tetherDesktop?: unknown };
  try {
    g.tetherDesktop = { desktop: true, platform: "darwin", foliation: { status: () => new Promise(() => {}), onChanged: () => () => {} } };
    const html = renderToStaticMarkup(<Settings page="foliation" runners={[]} role="owner" />);
    expect(html).not.toContain('href="#/settings/foliation"');
    expect(html).not.toContain("Sign in with Foliation");
  } finally {
    delete g.tetherDesktop;
  }
});
