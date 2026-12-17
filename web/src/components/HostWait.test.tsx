(globalThis as any).location ??= { protocol: "http:", host: "localhost", hash: "", search: "" };
(globalThis as any).document ??= { addEventListener() {}, removeEventListener() {}, visibilityState: "visible" };
(globalThis as any).window ??= { addEventListener() {}, removeEventListener() {} };
(globalThis as any).localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };

import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { hostWait, type HostView } from "../desktop";
import { HostWaitLine, HostWaitPage } from "./HostWait";

const host = (over: Partial<HostView>): HostView =>
  ({ id: "h_1", alias: "devbox", name: "devbox", runnerId: "runner-devbox", setupDone: true, state: "connecting", busy: null, tunnel: "connecting", detail: "", failure: null, steps: [], error: null, ...over }) as HostView;
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replaceAll("&#x27;", "'").replace(/\s+/g, " ").trim();

test("the sidebar's and Home's line: connecting with a spinner; a failure says why and offers Retry once it waits", () => {
  const connecting = host({});
  const line = renderToStaticMarkup(<HostWaitLine host={connecting} wait={hostWait(connecting, false)!} />);
  expect(text(line)).toContain("Connecting to devbox via SSH… Its sessions show up once it's connected.");
  expect(line).toContain('role="status"');
  expect(line).not.toContain(">Retry<");
  // The sessions this window had from before, listed grayed under it, and the runner on its way.
  const up = host({ tunnel: "up" });
  expect(text(renderToStaticMarkup(<HostWaitLine host={up} wait={hostWait(up, false)!} stale />))).toContain("Connecting to devbox via SSH… Waiting for its runner. Its sessions below are from before; they update once it's connected.");

  const down = host({ state: "reconnecting", tunnel: "down", failure: "The host could not be reached." });
  const failed = renderToStaticMarkup(<HostWaitLine host={down} wait={hostWait(down, false)!} />);
  expect(text(failed)).toContain("Couldn't reach devbox The host could not be reached. Retry");
  expect(failed).toContain("t-host-wait failed");

  // The next try is running: it still says why, and "Trying again…" instead of Retry.
  const again = host({ tunnel: "connecting", failure: "The host could not be reached." });
  const trying = text(renderToStaticMarkup(<HostWaitLine host={again} wait={hostWait(again, false)!} />));
  expect(trying).toContain("Couldn't reach devbox");
  expect(trying).toContain("Trying again…");
  expect(trying).not.toContain("Retry");

  const attention = host({ state: "attention", tunnel: "stopped", error: "Another computer set it up." });
  expect(text(renderToStaticMarkup(<HostWaitLine host={attention} wait={hostWait(attention, false)!} />))).toContain("devbox needs attention Another computer set it up. Open devbox");
});

test("a session opened while its host connects: it waits for the host, not 'Can't open this session'", () => {
  const connecting = host({});
  const page = text(renderToStaticMarkup(<HostWaitPage host={connecting} wait={hostWait(connecting, false)!} />));
  expect(page).toContain("Waiting for devbox to connect…");
  expect(page).toContain("This session opens as soon as it's connected.");
  expect(page).not.toContain("Can't open");

  const down = host({ state: "reconnecting", tunnel: "down", failure: "The host could not be reached." });
  const failed = text(renderToStaticMarkup(<HostWaitPage host={down} wait={hostWait(down, false)!} />));
  expect(failed).toContain("Couldn't reach devbox");
  expect(failed).toContain("The host could not be reached. Tether keeps trying; this session opens once it's connected.");
  expect(failed).toContain("Retry");

  const off = host({ state: "disconnected", tunnel: "stopped" });
  expect(text(renderToStaticMarkup(<HostWaitPage host={off} wait={hostWait(off, false)!} />))).toContain("devbox isn't connected This session opens once it's connected. Connect");
});
