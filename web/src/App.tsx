import { useMemo, useState } from "react";
import { AppShell } from "@astryxdesign/core/AppShell";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { LockClosedIcon } from "@heroicons/react/24/outline";
import { MobileNav } from "@astryxdesign/core/MobileNav";
import { Settings } from "./components/Credentials";
import { Home } from "./components/Home";
import { ArchiveWorktreeDialog } from "./components/ArchiveWorktreeDialog";
import { DraftSession } from "./components/DraftSession";
import { SessionView } from "./components/SessionView";
import { ShortLink } from "./components/ShortLink";
import { PageFrame } from "./components/PageFrame";
import { Sidebar } from "./components/Sidebar";
import { useRoute } from "./route";
import { isSettingsPage } from "./settings";
import { useStore } from "./store";
import { pausedRunners } from "./runners";
import { rpc } from "./connection";
import { AddHostDialog } from "./components/AddHostDialog";
import { HostPage } from "./components/HostPage";
import { hostsBridge } from "./desktop";
import { signedOutCopy } from "./localMode";
import { PeerStartBanner, PeerStartDialog, usePeerStartBannerDue } from "./components/PeerStartDialog";
import { SearchPanel, useSearchShortcut } from "./components/SearchPanel";

export function App() {
  const link = useStore((s) => s.link);
  const everOpen = useStore((s) => s.everOpen);
  const auth = useStore((s) => s.auth);
  const stale = useStore((s) => s.stale);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const runners = useStore((s) => s.runners);
  const cloudNotice = useStore((s) => s.cloudNotice);
  const paused = useMemo(() => pausedRunners(runners), [runners]);
  const peerStartsLater = usePeerStartBannerDue();
  const route = useRoute();
  useSearchShortcut();

  const banner =
    auth !== "ok" ? undefined : stale ? (
      <Banner status="info" container="section" collapsible={false} title="Tether was updated." endContent={<Button label="Reload" size="sm" onClick={() => location.reload()} />} />
    ) : link !== "open" && everOpen ? (
      <Banner status="error" container="section" collapsible={false} title={navigator.onLine ? "Reconnecting…" : "Offline · reconnecting…"} />
    ) : cloudNotice ? (
      // The Mac app's link to the web app (a version mismatch, a revoked sign-in): its computers are hidden, and it says why.
      <Banner status="warning" container="section" collapsible={false} title={cloudNotice} />
    ) : paused.length ? (
      <PausedBanner runners={paused} />
    ) : peerStartsLater ? (
      <PeerStartBanner />
    ) : undefined;

  return (
    <AppShell
      variant="section"
      banner={banner}
      sideNav={<Sidebar />}
      mobileNav={{ isOpen: sidebarOpen, onOpenChange: (open) => useStore.setState({ sidebarOpen: open }), hasToggle: false, content: <MobileNav side="start" width={300} label="Sessions"><Sidebar drawer /></MobileNav> }}
    >
      {/* The page, and the transcript search beside it when it's open (SearchPanel.tsx). */}
      <div className="t-with-search">
      <div className="t-with-search-page">
      {auth !== "ok" ? (
        <Blocked auth={auth} />
      ) : isSettingsPage(route.page) ? (
        <Settings key={route.page === "credentials" ? route.runnerId : undefined} page={route.page} loginTarget={route.page === "credentials" ? route : undefined} />
      ) : route.page === "link" ? (
        <ShortLink key={route.code} code={route.code} />
      ) : route.page === "host" && hostsBridge() ? (
        // SSH hosts are the desktop app's only: on the web a host's link shows Home (below).
        <HostPage key={route.hostId} hostId={route.hostId} />
      ) : route.page === "new" ? (
        // No key: the agent and settings picked stay while the runner or folder changes.
        <DraftSession runnerId={route.runnerId} path={route.path} />
      ) : route.page === "session" ? (
        <SessionView key={`${route.runnerId}\u0000${route.sessionId}`} runnerId={route.runnerId} sessionId={route.sessionId} />
      ) : (
        <Home />
      )}
      </div>
      {auth === "ok" && <SearchPanel />}
      </div>
      <ArchiveWorktreeDialog />
      <AddHostDialog />
      {/* The Mac app: a start an agent on another computer asked for, waiting for the person. */}
      {auth === "ok" && <PeerStartDialog />}
    </AppShell>
  );
}

/**
 * A runner paused by the desktop app's "Stop sessions and quit" (RunnerInfo.paused): nothing is sent
 * there until Resume (the app resumes it when it opens; this is for when that didn't happen).
 */
function PausedBanner({ runners }: { runners: { id: string; name: string }[] }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const names = runners.map((r) => r.name || r.id).join(", ");
  return (
    <Banner
      status="warning"
      container="section"
      collapsible={false}
      title={`${names}: paused after "Stop sessions and quit". Nothing is sent there until you resume.${error ? ` ${error}` : ""}`}
      endContent={
        <Button
          label={busy ? "Resuming…" : "Resume"}
          size="sm"
          isDisabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(undefined);
            try {
              await Promise.all(runners.map((r) => rpc(r.id, "resumeAll", {})));
            } catch (e) {
              setError(`Couldn't resume: ${(e as Error).message}`);
            } finally {
              setBusy(false);
            }
          }}
        />
      }
    />
  );
}

export function Blocked({ auth, local: propLocal }: { auth: "signedOut" | "notOwner"; local?: boolean }) {
  const storeLocal = useStore((s) => s.local);
  const local = propLocal ?? storeLocal;
  const signedOut = signedOutCopy(local);
  return (
    <PageFrame>
    <EmptyState
      icon={<Icon icon={LockClosedIcon} size="lg" />}
      title={auth === "signedOut" ? signedOut.title : "This Tether belongs to someone else"}
      description={auth === "signedOut" ? signedOut.description : "Only the app's owners can use it, because it runs commands on their machines."}
      actions={auth === "signedOut" ? <Button label="Reload" variant="primary" onClick={() => location.reload()} /> : undefined}
    />
    </PageFrame>
  );
}
