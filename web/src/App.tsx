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
import { NewSessionDialog } from "./components/NewSessionDialog";
import { SessionView } from "./components/SessionView";
import { ShortLink } from "./components/ShortLink";
import { PageFrame } from "./components/PageFrame";
import { Sidebar } from "./components/Sidebar";
import { useRoute } from "./route";
import { isSettingsPage } from "./settings";
import { useStore } from "./store";
import { textingDown } from "./runners";

export function App() {
  const link = useStore((s) => s.link);
  const everOpen = useStore((s) => s.everOpen);
  const auth = useStore((s) => s.auth);
  const stale = useStore((s) => s.stale);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const texting = useStore((s) => textingDown(s.runners));
  const route = useRoute();

  const banner =
    auth !== "ok" ? undefined : stale ? (
      <Banner status="info" container="section" collapsible={false} title="Tether was updated." endContent={<Button label="Reload" size="sm" onClick={() => location.reload()} />} />
    ) : link !== "open" && everOpen ? (
      <Banner status="error" container="section" collapsible={false} title={navigator.onLine ? "Reconnecting…" : "Offline · reconnecting…"} />
    ) : texting ? (
      <Banner status="warning" container="section" collapsible={false} title={texting} />
    ) : undefined;

  return (
    <AppShell
      variant="section"
      banner={banner}
      sideNav={<Sidebar />}
      mobileNav={{ isOpen: sidebarOpen, onOpenChange: (open) => useStore.setState({ sidebarOpen: open }), hasToggle: false, content: <MobileNav side="start" width={300} label="Sessions"><Sidebar drawer /></MobileNav> }}
    >
      {auth !== "ok" ? (
        <Blocked auth={auth} />
      ) : isSettingsPage(route.page) ? (
        <Settings key={route.page === "credentials" ? route.runnerId : undefined} page={route.page} loginTarget={route.page === "credentials" ? route : undefined} />
      ) : route.page === "link" ? (
        <ShortLink key={route.code} code={route.code} />
      ) : route.page === "session" ? (
        <SessionView key={`${route.runnerId}\u0000${route.sessionId}`} runnerId={route.runnerId} sessionId={route.sessionId} />
      ) : (
        <Home />
      )}
      <NewSessionDialog />
      <ArchiveWorktreeDialog />
    </AppShell>
  );
}

export function Blocked({ auth }: { auth: "signedOut" | "notOwner" }) {
  return (
    <PageFrame>
    <EmptyState
      icon={<Icon icon={LockClosedIcon} size="lg" />}
      title={auth === "signedOut" ? "Sign in to use Tether" : "This Tether belongs to someone else"}
      description={auth === "signedOut" ? "Your Foliation session has ended. Reload to sign in again." : "Only the app's owners can use it, because it runs commands on their machines."}
      actions={auth === "signedOut" ? <Button label="Reload" variant="primary" onClick={() => location.reload()} /> : undefined}
    />
    </PageFrame>
  );
}
