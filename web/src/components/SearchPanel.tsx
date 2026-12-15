// Transcript search (⌘⇧F, or Enter in the sidebar's search): a panel on the right that searches what
// was said in every session on the online runners (searchTranscripts), with a few snippets each. It
// stays open while results are opened, so several can be looked at without searching again; on a
// phone, where it covers the page, opening one closes it (reopened, it has the same words).

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "@astryxdesign/core/Icon";
import { MagnifyingGlassIcon, XMarkIcon } from "@heroicons/react/24/outline";
import type { TranscriptHit } from "../../../shared/protocol";
import type { HarnessId } from "../../../shared/transcript";
import { rpc } from "../connection";
import { openSession, useRoute } from "../route";
import { folderName } from "../sessionList";
import { useStore } from "../store";
import { HarnessGlyph, shortAgo } from "./SessionRow";
import { useNow } from "./useNow";

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** The words of the last search closed, so reopening the panel has them. */
let lastQuery = "";

/** Opens the panel (on `query`, else what it had), or focuses its box when it's open. */
export function openSearch(query?: string) {
  const had = useStore.getState().search;
  useStore.setState({ search: { query: query ?? had?.query ?? lastQuery } });
  setTimeout(() => document.querySelector<HTMLInputElement>(".t-search-panel-input")?.focus(), 0);
}
export function closeSearch() {
  lastQuery = useStore.getState().search?.query ?? lastQuery;
  useStore.setState({ search: undefined });
}

/** Whether the panel covers the page (a phone: app.css's rule for .t-search-panel). */
const covers = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse), (max-width: 767px)").matches;

/** ⌘⇧F (Ctrl+Shift+F) anywhere opens it; Esc in it closes it. */
export function useSearchShortcut() {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "f" || !e.shiftKey || e.altKey || !(isMac ? e.metaKey : e.ctrlKey)) return;
      e.preventDefault();
      openSearch();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);
}

type Hit = TranscriptHit & { runnerId: string };

export function SearchPanel() {
  const search = useStore((s) => s.search);
  const runners = useStore((s) => s.runners);
  const linkOpen = useStore((s) => s.link === "open");
  const online = useMemo(() => runners.filter((r) => r.online), [runners]);
  const onlineKey = online.map((r) => r.id).join(",");
  const route = useRoute();
  const now = useNow();
  const q = search?.query.trim() ?? "";
  const [result, setResult] = useState<{ for: string; hits: Hit[]; partial: boolean; failed: string[] }>();
  const box = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!search || !linkOpen || q.length < 2) return;
    let gone = false;
    const key = `${onlineKey}\u0000${q}`;
    const t = setTimeout(async () => {
      const lists = await Promise.all(
        online.map((r) =>
          rpc(r.id, "searchTranscripts", { query: q })
            .then((x) => ({ hits: x.hits.map((h) => ({ ...h, runnerId: r.id })), partial: !!x.partial, failed: undefined }))
            .catch(() => ({ hits: [] as Hit[], partial: false, failed: r.name || r.id })),
        ),
      );
      if (gone) return;
      setResult({
        for: key,
        hits: lists.flatMap((l) => l.hits).sort((a, b) => b.updatedAt - a.updatedAt),
        partial: lists.some((l) => l.partial),
        failed: lists.flatMap((l) => (l.failed ? [l.failed] : [])),
      });
    }, 300);
    return () => {
      gone = true;
      clearTimeout(t);
    };
  }, [!!search, q, onlineKey, linkOpen]);

  if (!search) return null;
  const current = result?.for === `${onlineKey}\u0000${q}` ? result : undefined;
  const many = online.length > 1;
  const runnerName = (id: string) => runners.find((r) => r.id === id)?.name || id;
  const open = (h: Hit) => {
    openSession(h.runnerId, h.sessionId);
    if (covers()) closeSearch();
  };

  return (
    <aside className="t-search-panel" aria-label="Search transcripts">
      <div className="t-search-panel-head">
        <span className="t-search-box">
          <Icon icon={MagnifyingGlassIcon} size="sm" />
          <input
            ref={box}
            className="t-search t-search-panel-input"
            type="text"
            placeholder="Search what was said"
            aria-label="Search what was said"
            autoFocus
            value={search.query}
            onChange={(e) => useStore.setState({ search: { query: e.target.value } })}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                closeSearch();
              }
            }}
          />
        </span>
        <button type="button" className="t-side-icon" aria-label="Close search" title="Close (Esc)" onClick={closeSearch}>
          <Icon icon={XMarkIcon} size="sm" />
        </button>
      </div>
      <div className="t-search-panel-body">
        {q.length < 2 ? (
          <div className="t-search-panel-note">Type at least two characters. Searches the messages of every session{many ? " on every runner" : ""}, archived ones too.</div>
        ) : !current ? (
          <div className="t-search-panel-note">Searching…</div>
        ) : (
          <>
            {current.hits.length === 0 && <div className="t-search-panel-note">Nothing matches.</div>}
            {current.hits.map((h) => {
              const here = route.page === "session" && route.runnerId === h.runnerId && route.sessionId === h.sessionId;
              return (
                <button type="button" key={`${h.runnerId}:${h.sessionId}`} className={`t-search-hit${here ? " on" : ""}`} onClick={() => open(h)}>
                  <span className="t-search-hit-head">
                    <HarnessGlyph harness={h.harness as HarnessId} />
                    <span className="t-search-hit-title"><Marked text={h.title || "Untitled"} q={q} /></span>
                    {h.count > 1 && <span className="t-search-hit-count">{h.count >= 99 ? "99+" : h.count}</span>}
                  </span>
                  <span className="t-search-hit-meta">
                    {folderName(h.projectPath)}
                    {many ? ` · ${runnerName(h.runnerId)}` : ""} · {shortAgo(h.updatedAt, now)}
                    {h.archived ? " · archived" : ""}
                  </span>
                  {h.snippets.map((s, i) => (
                    <span key={i} className="t-search-snippet">
                      <span className="t-search-role">{s.role === "user" ? "You" : "Agent"}</span>
                      <Marked text={s.text} q={q} />
                    </span>
                  ))}
                </button>
              );
            })}
            {current.partial && <div className="t-search-panel-note">Stopped after a few seconds: older sessions weren't searched. Try more specific words.</div>}
            {current.failed.length > 0 && <div className="t-search-panel-note">Couldn't search {current.failed.join(", ")} (an older runner, or it didn't answer).</div>}
          </>
        )}
      </div>
    </aside>
  );
}

/** `text` with each match of `q` marked. */
function Marked({ text, q }: { text: string; q: string }) {
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const out: ReactNode[] = [];
  let at = 0;
  for (let i = lower.indexOf(needle); i >= 0 && needle; i = lower.indexOf(needle, i + needle.length)) {
    if (i > at) out.push(text.slice(at, i));
    out.push(<mark key={i}>{text.slice(i, i + needle.length)}</mark>);
    at = i + needle.length;
  }
  out.push(text.slice(at));
  return <>{out}</>;
}
