// An assisted fix's terminal on the host page (desktop/electron/fix-terminal.cjs): the exact
// command runs in a PTY in the app; the person types what it asks (a password, a passphrase) here.
// The app never reads what goes through. When the command ends, the app checks the host again.

import { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { bridgeError, hostsBridge } from "../desktop";

const fromBase64 = (d: string) => Uint8Array.from(atob(d), (c) => c.charCodeAt(0));

export function FixTerminal({ hostId, fix, onClose }: { hostId: string; fix: string; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [command, setCommand] = useState<string>();
  const [ended, setEnded] = useState<{ code: number | null }>();
  const [error, setError] = useState<string>();
  const termId = useRef<string | undefined>(undefined);

  useEffect(() => {
    const bridge = hostsBridge();
    if (!bridge || !box.current) return;
    const term = new Terminal({ fontSize: 12, rows: 12, cursorBlink: true, convertEol: false, theme: { background: "#151619" } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(box.current);
    try {
      fit.fit();
    } catch {}
    const early: Uint8Array[] = [];
    const offData = bridge.onFixData((m) => {
      if (m.terminalId === termId.current) term.write(fromBase64(m.data));
      else if (!termId.current) early.push(fromBase64(m.data));
    });
    const offExit = bridge.onFixExit((m) => {
      if (m.terminalId === termId.current) setEnded({ code: m.code });
    });
    const typed = term.onData((d) => termId.current && void bridge.fixInput(termId.current, d).catch(() => {}));
    let gone = false;
    bridge.openFix(hostId, fix, term.cols, term.rows).then(
      (r) => {
        if (gone) return void bridge.fixClose(r.terminalId).catch(() => {});
        termId.current = r.terminalId;
        setCommand(r.command);
        for (const b of early) term.write(b);
        term.focus();
      },
      (e) => setError(bridgeError(e)),
    );
    const resize = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {}
      if (termId.current) void bridge.fixResize(termId.current, term.cols, term.rows).catch(() => {});
    });
    resize.observe(box.current);
    return () => {
      gone = true;
      resize.disconnect();
      offData();
      offExit();
      typed.dispose();
      if (termId.current) void bridge.fixClose(termId.current).catch(() => {});
      term.dispose();
    };
  }, [hostId, fix]);

  return (
    <div className="t-fix-terminal" data-fix={fix}>
      <div className="t-fix-terminal-head">
        <code>{command ?? "Starting…"}</code>
        <Button label={ended ? "Close" : "Stop"} size="sm" variant="ghost" onClick={onClose} />
      </div>
      <div className="t-fix-terminal-box" ref={box} />
      {ended && (
        <div className="t-host-quiet">
          {/* A step of the guided move to one runner: the page says what's next (the host is checked again only after the steps that start tether-runner). */}
          {fix.startsWith("move_")
            ? ended.code === 0
              ? "Done."
              : `It ended${ended.code === null ? " before it ran (or was stopped)" : ` (exit ${ended.code})`}.`
            : ended.code === 0
              ? "Done. Tether is checking the host again."
              : `It ended${ended.code === null ? "" : ` (exit ${ended.code})`}. Tether is checking the host again.`}
        </div>
      )}
      {error && <div className="t-inline-status error">{error}</div>}
    </div>
  );
}
