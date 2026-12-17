// Settings → Foliation, "Your computers" (desktop app only), and the checklist after signing in
// (docs/notes/foliation-signin.md §5, §9): which of this Mac's hosts are reached through the web app.
// A guest host's runner is the web app's already, so moving it changes nothing on the host
// (hosts.cjs setVia checks the web app lists it). Own-mode hosts need changes on the host: listed,
// unticked, "coming next". The web app's other runners show by themselves and can be hidden here.
// Unpicked hosts stay on SSH; each can be moved later from its page.

import { useMemo, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Spinner } from "@astryxdesign/core/Spinner";
import { bridgeError, foliationBridge, hostPathLabel, midSentence, hostsBridge, useHosts, VIA_LABEL, viaOf, type FoliationStatus, type HostView } from "../desktop";
import { navigate } from "../route";
import { useStore } from "../store";

/** What a host's row says, and whether the checklist may tick it. */
export function computerRow(h: HostView, link: FoliationStatus["link"]): { movable: boolean; ticked: boolean; note: string } {
  const via = viaOf(h);
  if (via !== "ssh") return { movable: false, ticked: true, note: `${VIA_LABEL[via]}${hostPathLabel(h) ? ` · now ${midSentence(hostPathLabel(h)!)}` : ""}` };
  if (!h.setupDone) return { movable: false, ticked: false, note: "Not set up yet: it stays on SSH." };
  if (h.use !== "guest") return { movable: false, ticked: false, note: `Needs changes on ${h.alias} — coming next. It stays on SSH.` };
  if (h.onWebApp && h.webAppChecked) return { movable: true, ticked: true, note: `Its runner is on the web app already: nothing changes on ${h.alias}.` };
  if (h.onWebApp && h.path !== "ssh") return { movable: false, ticked: false, note: `Connect it over SSH first: Tether asks its runner there whether it's the one on the web app.` };
  if (h.onWebApp) return { movable: false, ticked: false, note: `Its runner doesn't say it's connected to this web app, so the one there may be another runner. It stays on SSH.` };
  if (link === "connected") return { movable: false, ticked: false, note: `The web app doesn't list ${h.runnerId} now, so it stays on SSH. Move it later from its page.` };
  return { movable: false, ticked: false, note: "Waiting for the web app…" };
}

/** The web app's runners that aren't hosts here (shown in the sidebar by themselves), and the hidden ones. */
function useWebAppRunners(hosts: HostView[]) {
  const runners = useStore((s) => s.runners);
  const hidden = useStore((s) => s.hiddenCloud);
  const hostIds = new Set(hosts.map((h) => h.runnerId).filter(Boolean));
  const shown = runners.filter((r) => r.via === "cloud" && !hostIds.has(r.id));
  return { shown, hidden };
}

/** "Your computers": each host's path with Move to Foliation (or why not), and the web app's other runners. */
export function YourComputers({ status, onReview }: { status: FoliationStatus; onReview?: () => void }) {
  const hosts = useHosts((s) => s.hosts);
  const bridge = hostsBridge();
  const { shown, hidden } = useWebAppRunners(hosts);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<{ id: string; text: string }>();
  if (!bridge?.setVia) return <div className="t-credential-hint">Your computers: this version of the app can't move hosts to Foliation.</div>;
  const run = async (id: string, f: () => Promise<unknown>) => {
    setBusy(id);
    setError(undefined);
    try {
      await f();
    } catch (e) {
      setError({ id, text: bridgeError(e) });
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <section className="t-credential-slot t-foliation-computers" aria-label="Your computers">
      <div className="t-credential-title">Your computers</div>
      <div className="t-credential-hint">Hosts through Foliation use it and fall back to SSH when it is down. The rest stay on SSH.</div>
      {hosts.length === 0 && <div className="t-credential-hint">No SSH hosts on this Mac.</div>}
      {hosts.map((h) => {
        const row = computerRow(h, status.link);
        return (
          <div key={h.id} className="t-share-row t-computer-row">
            <span className="t-share-email">
              <button type="button" className="t-link" onClick={() => navigate({ page: "host", hostId: h.id })}>
                {h.name}
              </button>
              <span className="t-credential-hint t-computer-note">{row.note}</span>
              {error?.id === h.id && <span className="t-inline-status error">{error.text}</span>}
            </span>
            {row.movable && <Button label={busy === h.id ? "Moving…" : "Move to Foliation"} variant="secondary" size="sm" isDisabled={!!busy} onClick={() => void run(h.id, () => bridge.setVia!(h.id, "foliation"))} />}
            {viaOf(h) !== "ssh" && <Button label="Change…" variant="ghost" size="sm" onClick={() => navigate({ page: "host", hostId: h.id })} />}
          </div>
        );
      })}
      {(shown.length > 0 || hidden.length > 0) && <div className="t-credential-hint">On the web app, not set up from this Mac (they show in the sidebar by themselves):</div>}
      {shown.map((r) => (
        <div key={r.id} className="t-share-row t-computer-row">
          <span className="t-share-email">
            {r.name || r.id}
            <span className="t-host-quiet"> {r.online ? "online" : "offline"}</span>
          </span>
          {bridge.setCloudHidden && <Button label="Hide" variant="ghost" size="sm" isDisabled={!!busy} onClick={() => void run(r.id, () => bridge.setCloudHidden!(r.id, true))} />}
        </div>
      ))}
      {hidden.map((id) => (
        <div key={id} className="t-share-row t-computer-row t-computer-hidden">
          <span className="t-share-email">
            {id}
            <span className="t-host-quiet"> hidden on this Mac</span>
          </span>
          {bridge.setCloudHidden && <Button label="Show" variant="ghost" size="sm" isDisabled={!!busy} onClick={() => void run(id, () => bridge.setCloudHidden!(id, false))} />}
        </div>
      ))}
      {onReview && hosts.length > 0 && (
        <div className="t-credential-entry">
          <Button label="Pick computers for Foliation…" variant="secondary" size="sm" onClick={onReview} />
        </div>
      )}
    </section>
  );
}

/**
 * The checklist after signing in: This Mac (once the app has it), each host with what moving it means
 * (ticked: the hosts this Mac joined, which need nothing on the host; unticked, with why: the rest),
 * and the web app's other runners. Nothing changes before "Use Foliation for the ticked".
 */
export function ComputersSheet({ status, onClose }: { status: FoliationStatus; onClose: () => void }) {
  const hosts = useHosts((s) => s.hosts);
  const bridge = hostsBridge();
  const fol = foliationBridge();
  const { shown } = useWebAppRunners(hosts);
  /** what the person ticked or unticked; the rest follow what's possible now */
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [mac, setMac] = useState(true);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const app = status.app ? `${status.app.org}/${status.app.slug}` : "the web app";
  const rows = useMemo(() => hosts.map((h) => ({ h, ...computerRow(h, status.link) })), [hosts, status.link]);
  const ticked = (r: (typeof rows)[number]) => (r.movable ? (picked[r.h.id] ?? r.ticked) : r.ticked);
  const connecting = status.link !== "connected";
  const apply = async () => {
    setBusy(true);
    const failed: Record<string, string> = {};
    if (fol?.setMacOnWeb) {
      try {
        await fol.setMacOnWeb(mac);
      } catch (e) {
        failed.mac = bridgeError(e);
      }
    }
    for (const r of rows) {
      if (!r.movable || !ticked(r)) continue;
      try {
        await bridge!.setVia!(r.h.id, "foliation");
      } catch (e) {
        failed[r.h.id] = bridgeError(e);
      }
    }
    setBusy(false);
    setErrors(failed);
    if (!Object.keys(failed).length) onClose();
  };
  return (
    <Dialog isOpen onOpenChange={(o) => !o && !busy && onClose()} width={520} purpose="form">
      <DialogHeader title="Your computers on Foliation" onOpenChange={(o) => !o && !busy && onClose()} />
      <div className="t-form t-computers-sheet">
        <p className="t-dialog-text">
          Pick what this Mac reaches through {app}. Those use Foliation and fall back to SSH when it is down; the others stay on SSH. You can move each host later from its page.
        </p>
        {connecting && (
          <div className="t-credential-hint">
            <Spinner size="sm" /> Connecting to {app}…
          </div>
        )}
        <div className="t-computer-list" role="group" aria-label="Computers">
          <label className={`t-check-row t-computer-pick${fol?.setMacOnWeb ? "" : " t-computer-off"}`}>
            <input type="checkbox" checked={fol?.setMacOnWeb ? mac : false} disabled={!fol?.setMacOnWeb || busy} onChange={(e) => setMac(e.currentTarget.checked)} />
            This Mac
            <span className="t-host-quiet">{fol?.setMacOnWeb ? `Use it from ${app} and your phone.` : "Using it from the web app and your phone — coming next."}</span>
            {errors.mac && <span className="t-inline-status error">{errors.mac}</span>}
          </label>
          {rows.map((r) => (
            <label key={r.h.id} className={`t-check-row t-computer-pick${r.movable ? "" : " t-computer-off"}`}>
              <input type="checkbox" checked={ticked(r)} disabled={!r.movable || busy} onChange={(e) => setPicked({ ...picked, [r.h.id]: e.currentTarget.checked })} />
              {r.h.name}
              <span className="t-host-quiet">{r.note}</span>
              {errors[r.h.id] && <span className="t-inline-status error">{errors[r.h.id]}</span>}
            </label>
          ))}
        </div>
        {shown.length > 0 && (
          <p className="t-dialog-text t-quiet-text">
            Also on {app}: {shown.map((r) => r.name || r.id).join(", ")}. They show in the sidebar by themselves; hide any in Settings → Foliation.
          </p>
        )}
        <div className="t-dialog-actions">
          <Button label="Not now" variant="secondary" isDisabled={busy} onClick={onClose} />
          <Button label={busy ? "Moving…" : "Use Foliation for the ticked"} variant="primary" isDisabled={busy || connecting} onClick={() => void apply()} />
        </div>
      </div>
    </Dialog>
  );
}
