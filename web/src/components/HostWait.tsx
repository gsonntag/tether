// An SSH host whose runner isn't here yet (desktop app, desktop.ts hostWait): it's connecting, it
// couldn't be reached (why, and Retry), it needs attention, or it isn't connected. Its sessions read
// as on their way instead of gone. A line in the sidebar's host group and on Home; a page for one of
// its sessions opened meanwhile. Nothing outside the desktop app (there are no hosts there).

import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { Spinner } from "@astryxdesign/core/Spinner";
import { ExclamationTriangleIcon, SignalSlashIcon } from "@heroicons/react/24/outline";
import { hostsBridge, type HostView, type HostWait } from "../desktop";
import { navigate } from "../route";

/** The one thing to do about it, if any: Retry, Open (the host's page), or Connect. */
function waitAction(host: HostView, wait: HostWait): { label: string; run: () => void; opens?: boolean } | undefined {
  const connect = () => void hostsBridge()?.connect(host.id).catch(() => {});
  if (wait.kind === "failed" && !wait.trying) return { label: "Retry", run: connect };
  if (wait.kind === "attention") return { label: `Open ${host.name}`, run: () => navigate({ page: "host", hostId: host.id }), opens: true };
  if (wait.kind === "off") return { label: "Connect", run: connect };
  return undefined;
}

/**
 * A quiet line: a spinner (or a mark), what's happening, why, and its one action. `stale`: the
 * sessions listed under it are the ones this window had from before (grayed). `onOpen`: after it
 * opens the host's page (the phone's drawer closes).
 */
export function HostWaitLine({ host, wait, stale, onOpen }: { host: HostView; wait: HostWait; stale?: boolean; onOpen?: () => void }) {
  const act = waitAction(host, wait);
  const sessions = wait.kind === "connecting" ? (stale ? "Its sessions below are from before; they update once it's connected." : "Its sessions show up once it's connected.") : "";
  const detail = [wait.detail, sessions].filter(Boolean).join(" ");
  const status = wait.kind === "failed" && wait.trying ? "Trying again…" : undefined;
  return (
    <div className={`t-host-wait ${wait.kind}`} role="status" aria-live="polite">
      <span className="t-host-wait-mark" aria-hidden="true">
        {wait.trying && wait.kind === "connecting" ? <Spinner size="sm" shade="subtle" /> : wait.kind === "off" ? <span className="t-host-dot off" /> : <Icon icon={ExclamationTriangleIcon} size="sm" />}
      </span>
      <span className="t-host-wait-text">
        <span className="t-host-wait-title">{wait.title}</span>
        {detail && (
          <span className="t-host-wait-detail" title={detail}>
            {detail}
          </span>
        )}
        {(status || act) && (
          <span className="t-host-wait-actions">
            {status && (
              <span className="t-host-wait-trying">
                <Spinner size="sm" shade="subtle" /> {status}
              </span>
            )}
            {act && (
              <button type="button" className="t-link" onClick={() => (act.run(), act.opens && onOpen?.())}>
                {act.label}
              </button>
            )}
          </span>
        )}
      </span>
    </div>
  );
}

/** One of the host's sessions, opened while the host isn't here: what it's waiting for, not "can't open". */
export function HostWaitPage({ host, wait }: { host: HostView; wait: HostWait }) {
  if (wait.kind === "connecting")
    return (
      <div className="t-host-wait-page" role="status" aria-live="polite">
        <Spinner size="lg" label={wait.title.startsWith("Setting up") ? wait.title : `Waiting for ${host.name} to connect…`} />
        <p className="t-host-wait-page-detail">This session opens as soon as it's connected.</p>
      </div>
    );
  const act = waitAction(host, wait);
  return (
    <EmptyState
      icon={<Icon icon={wait.kind === "off" ? SignalSlashIcon : ExclamationTriangleIcon} size="lg" />}
      title={wait.title}
      description={[wait.detail, wait.kind === "failed" ? (wait.trying ? "Trying again…" : "Tether keeps trying; this session opens once it's connected.") : "This session opens once it's connected."].filter(Boolean).join(" ")}
      actions={act ? <Button label={act.label} size="sm" variant={wait.kind === "attention" ? "secondary" : "primary"} onClick={act.run} /> : undefined}
    />
  );
}
