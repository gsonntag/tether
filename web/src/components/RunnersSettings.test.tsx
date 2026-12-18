import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { KnownRunner } from "../runners";

(globalThis as any).location ??= { protocol: "http:", host: "localhost" };
(globalThis as any).document ??= { addEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {} };
(globalThis as any).requestAnimationFrame ??= () => 0;

const { RunnerCard } = await import("./RunnersSettings");

const runner = (extra: Partial<KnownRunner> = {}): KnownRunner => ({
  id: "r1",
  name: "Box One",
  hostname: "box1.local",
  version: "0.2.0",
  protocol: 1,
  harnesses: [],
  online: true,
  lastSeen: 1,
  ...extra,
});

test("shows short commit hash + date, and 'local changes' if dirty", () => {
  const rClean = runner({ build: { commit: "a1b2c3d", date: "2026-11-21", branch: "main", dirty: false } });
  const htmlClean = renderToStaticMarkup(<RunnerCard runner={rClean} />);
  expect(htmlClean).toContain("a1b2c3d · 2026-11-21");
  expect(htmlClean).not.toContain("local changes");

  const rDirty = runner({ build: { commit: "f9e8d7c", date: "2026-11-20", branch: "dev", dirty: true } });
  const htmlDirty = renderToStaticMarkup(<RunnerCard runner={rDirty} />);
  expect(htmlDirty).toContain("f9e8d7c · 2026-11-20 · local changes");
});

test("shows behind warning when build.behind > 0", () => {
  // on main:
  const rMain = runner({ build: { commit: "a1b2c3d", date: "2026-11-21", branch: "main", dirty: false, behind: 3 } });
  const htmlMain = renderToStaticMarkup(<RunnerCard runner={rMain} />);
  expect(htmlMain).toContain("Behind main by 3 commits: pull and restart the runner to update");

  // singular commit on a feature branch:
  const rBranch = runner({ build: { commit: "a1b2c3d", date: "2026-11-21", branch: "feat/perf", dirty: false, behind: 1 } });
  const htmlBranch = renderToStaticMarkup(<RunnerCard runner={rBranch} />);
  expect(htmlBranch).toContain("Behind feat/perf by 1 commit: pull and restart the runner to update");

  // detached HEAD falls back to main label:
  const rDetached = runner({ build: { commit: "a1b2c3d", date: "2026-11-21", branch: "detached", dirty: false, behind: 2 } });
  const htmlDetached = renderToStaticMarkup(<RunnerCard runner={rDetached} />);
  expect(htmlDetached).toContain("Behind main by 2 commits: pull and restart the runner to update");
});

test("does not show update note when build.behind === 0 even if server commit differs", () => {
  const r = runner({ build: { commit: "f9e8d7c", date: "2026-11-20", branch: "main", dirty: false, behind: 0 } });
  const serverBuild = { commit: "a1b2c3d", date: "2026-11-21", dirty: false };
  const html = renderToStaticMarkup(<RunnerCard runner={r} serverBuild={serverBuild} />);
  expect(html).not.toContain("Behind");
  expect(html).not.toContain("Different from the app");
});

test("falls back to server-build comparison only when behind is undefined", () => {
  const rDiff = runner({ build: { commit: "f9e8d7c", date: "2026-11-20", branch: "dev", dirty: false } });
  const serverBuild = { commit: "a1b2c3d", date: "2026-11-21", dirty: false };
  const htmlDiff = renderToStaticMarkup(<RunnerCard runner={rDiff} serverBuild={serverBuild} />);
  expect(htmlDiff).toContain("Different from the app&#x27;s build (a1b2c3d): restart the runner to update");

  // Same commit shows no warning
  const htmlSame = renderToStaticMarkup(<RunnerCard runner={runner({ build: { commit: "a1b2c3d", date: "2026-11-21", dirty: false } })} serverBuild={serverBuild} />);
  expect(htmlSame).not.toContain("Different from the app");
});

test("falls back to runner.version when build stamp is absent", () => {
  const legacy = runner({ version: "0.2.0", build: undefined });
  const html = renderToStaticMarkup(<RunnerCard runner={legacy} />);
  expect(html).toContain("0.2.0");
  expect(html).not.toContain("Behind");
  expect(html).not.toContain("Different from the app");
});

test("local mode (the desktop app): no sharing; the cloud's card keeps it", () => {
  const cloud = renderToStaticMarkup(<RunnerCard runner={runner()} />);
  expect(cloud).toContain("Email to share with");
  expect(cloud).toContain("Not shared with anyone.");
  const local = renderToStaticMarkup(<RunnerCard runner={runner()} sharing={false} />);
  expect(local).not.toContain("Email to share with");
  expect(local).not.toContain("Shared with");
  expect(local).toContain("Rename");
});

test("the Mac app's card says what agents on other computers can do there; the web's card doesn't", async () => {
  const { PeerAccessField, peerAccessNote } = await import("./RunnersSettings");
  const web = renderToStaticMarkup(<RunnerCard runner={runner()} />);
  expect(web).not.toContain("Agents on other computers");
  const local = renderToStaticMarkup(<RunnerCard runner={runner()} sharing={false} peerAccess />);
  expect(local).toContain("Agents on other computers can:");
  expect(local).not.toContain("Email to share with");
  const mac = renderToStaticMarkup(<PeerAccessField runner={runner({ id: "runner-local", name: "Local" })} disabled={false} initial="start" />);
  for (const label of ["Nothing", "Message existing sessions", "Start sessions here, ask me first"]) expect(mac).toContain(`>${label}</option>`);
  expect(mac).toMatch(/<option value="start" selected="">/);
  expect(mac).toContain("Tether asks you first, every time.");
  const host = renderToStaticMarkup(<PeerAccessField runner={runner({ id: "runner-dev", name: "dev" })} disabled={false} initial="message" />);
  expect(host).toMatch(/<option value="message" selected="">/);
  expect(host).toContain("Sessions on the Mac can also start new ones here, without asking.");
  expect(peerAccessNote("none", false)).toContain("not even the Mac's");
  // Off by default, said on the card, with what each level allows (the one in force marked).
  const off = renderToStaticMarkup(<PeerAccessField runner={runner({ id: "runner-dev", name: "dev" })} disabled={false} initial="none" />);
  expect(off).toMatch(/<option value="none" selected="">/);
  expect(off).toContain("Off by default");
  expect(off).toMatch(/<li class="on" aria-current="true"><b>Nothing<\/b>: Agents on your other computers can&#x27;t see or reach sessions here/);
  expect(off).toContain("<b>Message existing sessions</b>: Agents on your other computers can list and message sessions here.");
  expect(off).toContain("<b>Start sessions here, ask me first</b>: Agents on your other computers can also ask to start a new session here");
  expect(peerAccessNote("none", true)).toContain("can't see or reach sessions here");
  // A runner from before opt-in, on at its old default: the card warns; a new one at that level doesn't.
  expect(renderToStaticMarkup(<PeerAccessField runner={runner({ id: "runner-dev", name: "dev" })} disabled={false} initial="message" before />)).toContain("from before cross-computer access was off by default");
  expect(host).not.toContain("from before cross-computer access");
  expect(renderToStaticMarkup(<PeerAccessField runner={runner({ id: "runner-dev", name: "dev" })} disabled={false} initial="none" before />)).not.toContain("from before cross-computer access");
  // Not known yet (offline): nothing picked, nothing to change.
  const offline = renderToStaticMarkup(<PeerAccessField runner={runner({ online: false })} disabled />);
  expect(offline).toContain("Unknown while offline");
});
