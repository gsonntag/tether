import { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import type { ActiveClone, CloneStatus, FolderList } from "../../../shared/protocol";
import { defaultClonePath, parseRepo } from "../../../shared/repo";
import { rpc } from "../connection";
import { Icon } from "@astryxdesign/core/Icon";
import { ArrowUpIcon, FolderIcon } from "@heroicons/react/24/outline";

/**
 * A new session's Add project (the draft's folder menu, DraftSession.tsx): choose a folder on the
 * runner, or clone a GitHub repo into a new one. Either way the chosen folder becomes the draft's.
 */
export function FolderBrowser({ runnerId, onPick, onCancel }: { runnerId: string; onPick: (path: string) => void; onCancel: () => void }) {
  const [list, setList] = useState<FolderList>();
  const [error, setError] = useState<string>();
  const asked = useRef(0);
  const go = (path: string) => {
    const id = ++asked.current;
    setError(undefined);
    rpc(runnerId, "listFolders", { path })
      .then((l) => id === asked.current && setList(l))
      .catch((e) => id === asked.current && setError((e as Error).message));
  };
  useEffect(() => go("~"), [runnerId]);
  const into = (name: string) => list && go(list.path === "/" ? `/${name}` : `${list.path}/${name}`);
  return (
    <>
      <div className="t-where-browse">
        <button type="button" className="t-where-icon" aria-label="Up a folder" title="Up a folder" disabled={!list?.parent} onClick={() => list?.parent && go(list.parent)}>
          <Icon icon={ArrowUpIcon} size="sm" />
        </button>
        <span className="t-where-path" title={list?.path}>
          {list?.path ?? "…"}
        </span>
      </div>
      {error && <div className="t-where-note error">{error}</div>}
      <div className="t-where-list" role="list" aria-label="Folders">
        {list?.folders.map((name) => (
          <button type="button" role="listitem" key={name} className="t-where-item" onClick={() => into(name)}>
            <Icon icon={FolderIcon} size="sm" />
            <span className="t-where-name">{name}</span>
          </button>
        ))}
        {list && !list.folders.length && <div className="t-where-empty">No folders here</div>}
        {list?.more && <div className="t-where-empty">Only the first {list.folders.length} are listed</div>}
      </div>
      <div className="t-where-actions">
        <Button label="Back" variant="ghost" size="sm" onClick={onCancel} />
        <Button label="Use this folder" variant="primary" size="sm" isDisabled={!list} onClick={() => list && onPick(list.path)} />
      </div>
    </>
  );
}

/** `resume`: a clone already running (started before the draft was left), followed from where it is. */
export function CloneForm({ runnerId, resume, onPick, onCancel }: { runnerId: string; resume?: ActiveClone; onPick: (path: string) => void; onCancel: () => void }) {
  const [repo, setRepo] = useState(resume?.repo ?? "");
  /** what the owner typed for the folder; until then it follows the repo's name */
  const [dest, setDest] = useState<string | undefined>(resume?.status.path);
  const [busy, setBusy] = useState(!!resume);
  const [error, setError] = useState<string>();
  /** the running clone and how it goes */
  const [progress, setProgress] = useState<CloneStatus | undefined>(resume?.status);
  const cloneId = useRef<string>(undefined);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    if (resume && cloneId.current !== resume.cloneId) void follow(resume.cloneId);
    return () => void (live.current = false);
  }, []);
  let parsed: ReturnType<typeof parseRepo> | undefined;
  try {
    parsed = repo.trim() ? parseRepo(repo) : undefined;
  } catch {}
  const path = dest ?? (parsed ? defaultClonePath(parsed.name) : "");
  const clone = async () => {
    if (!parsed || !path.trim() || busy) return;
    setBusy(true);
    setError(undefined);
    setProgress(undefined);
    try {
      const { cloneId: id } = await rpc(runnerId, "cloneRepo", { repo, path: path.trim() });
      await follow(id);
    } catch (e) {
      if (live.current) setError((e as Error).message);
      if (live.current) setBusy(false);
    }
  };
  /** The clone runs on the runner; its progress is asked for until it ends. */
  const follow = async (id: string) => {
    cloneId.current = id;
    try {
      for (;;) {
        const st = await rpc(runnerId, "cloneStatus", { cloneId: id });
        if (!live.current || cloneId.current !== id) return;
        if (st.state === "done") return onPick(st.path);
        if (st.state === "failed") {
          if (st.error !== "Canceled.") setError(st.error);
          return;
        }
        setProgress(st);
        await new Promise((r) => setTimeout(r, 500));
      }
    } catch (e) {
      if (live.current) setError((e as Error).message);
    } finally {
      if (cloneId.current === id || cloneId.current === undefined) {
        cloneId.current = undefined;
        if (live.current) {
          setBusy(false);
          setProgress(undefined);
        }
      }
    }
  };
  const cancel = () => {
    const id = cloneId.current;
    if (!id) return onCancel();
    cloneId.current = undefined;
    void rpc(runnerId, "cancelClone", { cloneId: id }).catch(() => {});
  };
  const enter = (e: React.KeyboardEvent) => e.key === "Enter" && void clone();
  return (
    <>
      <div className="t-where-fields">
        <label className="t-where-field">
          <span className="t-where-label">Repository</span>
          <input className="t-search" disabled={busy} placeholder="org/repo" value={repo} autoComplete="off" autoFocus onChange={(e) => setRepo(e.target.value)} onKeyDown={enter} />
        </label>
        {parsed && <span className="t-where-note mono">{parsed.url}</span>}
        {repo.trim() && !parsed && <span className="t-where-note error">Use org/repo or a github.com URL.</span>}
        <label className="t-where-field">
          <span className="t-where-label">Clone to</span>
          <input className="t-search" disabled={busy} placeholder="~/projects/repo" value={path} autoComplete="off" onChange={(e) => setDest(e.target.value)} onKeyDown={enter} />
        </label>
        {busy && (
          <ProgressBar
            label={[progress?.phase ?? "Starting", progress?.detail].filter(Boolean).join(" · ")}
            value={progress?.percent ?? 0}
            isIndeterminate={progress?.percent === undefined}
            hasValueLabel={progress?.percent !== undefined}
          />
        )}
        {error && <div className="t-where-note error">{error}</div>}
      </div>
      <div className="t-where-actions">
        <Button label={busy ? "Stop" : "Back"} variant="ghost" size="sm" onClick={cancel} />
        <Button label={busy ? "Cloning…" : "Clone"} variant="primary" size="sm" isDisabled={!parsed || !path.trim() || busy} onClick={() => void clone()} />
      </div>
    </>
  );
}
