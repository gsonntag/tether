// An image a reply names by a path on its runner (SPEC §10 "Images on the runner"): read from the
// runner (localImages.ts), shown in the reply, and full size over the app when pressed. A link to
// such an image opens it the same way. Only inside a session (its runner and its transcript: the
// runner reads only what the session's replies name).

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { XMarkIcon } from "@heroicons/react/24/outline";
import { rpc } from "../connection";
import { formatSize } from "../../../shared/attachments";
import { loadLocalImage, type LocalImage } from "../localImages";
import { useStore } from "../store";
import { useSessionCtx } from "./sessionContext";

type State = { t: "old"; runner: string } | { t: "loading" } | { t: "done"; r: LocalImage };

const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1) || p;

/** The image at `src` as this session's runner has it, and a way to read it again. */
function useLocalImage(src: string): [State, () => void] {
  const { runnerId, sessionId } = useSessionCtx();
  const runner = useStore((s) => s.runners.find((r) => r.id === runnerId));
  const old = !!runner && !runner.localImages;
  const [state, setState] = useState<State>({ t: "loading" });
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (old || !runnerId || !sessionId) return;
    let live = true;
    setState({ t: "loading" });
    void loadLocalImage((a) => rpc(runnerId, "localImage", a), runnerId, sessionId, src, tries > 0).then((r) => live && setState({ t: "done", r }));
    return () => void (live = false);
  }, [runnerId, sessionId, src, tries, old]);
  if (old) return [{ t: "old", runner: runner.name || "its computer" }, () => {}];
  return [state, () => setTries((n) => n + 1)];
}

/** What's shown when the image can't be, with the runner's name. */
function Problem({ state, alt, retry }: { state: Exclude<State, { t: "loading" }>; alt: string; retry: () => void }) {
  const { runnerId } = useSessionCtx();
  const name = useStore((s) => s.runners.find((r) => r.id === runnerId)?.name) || "its computer";
  const what = alt ? ` “${alt}”` : "";
  if (state.t === "old") return <span className="t-img-problem">An image{what} on {state.runner}: update its runner to show it here.</span>;
  const r = state.r;
  if (r.ok) return null;
  if (r.why === "missing")
    return (
      <span className="t-img-problem" title={r.path}>
        Image{what} not found on {name}.
      </span>
    );
  if (r.why === "tooBig")
    return (
      <span className="t-img-problem" title={r.path}>
        Image{what} too large to show: {formatSize(r.size)} (the limit is {formatSize(r.max)}).
      </span>
    );
  if (r.why === "notImage")
    return (
      <span className="t-img-problem" title={r.path}>
        {baseName(r.path)} on {name} isn't an image this shows (PNG, JPEG, GIF or WebP).
      </span>
    );
  return (
    <span className="t-img-problem">
      Couldn't show the image{what}: {r.error}{" "}
      <button type="button" className="t-link" onClick={retry}>
        Retry
      </button>
    </span>
  );
}

/** The image in a reply: pressed, it opens full size. */
export function LocalImage({ src, alt }: { src: string; alt: string }) {
  const [state, retry] = useLocalImage(src);
  const [open, setOpen] = useState(false);
  if (state.t === "loading") return <span className="t-img-loading">Loading image{alt ? ` “${alt}”` : ""}…</span>;
  if (state.t === "done" && state.r.ok) {
    const r = state.r;
    return (
      <>
        <button type="button" className="t-img-open" onClick={() => setOpen(true)} title={`${r.path} (${formatSize(r.size)})`} aria-label={`Open ${alt || baseName(r.path)} full size`}>
          <img className="t-img" src={r.url} alt={alt} />
        </button>
        {open && <ImageViewer src={src} alt={alt} onClose={() => setOpen(false)} />}
      </>
    );
  }
  return <Problem state={state} alt={alt} retry={retry} />;
}

/** The image full size over the app; Escape, the close button or a press outside it closes it. */
export function ImageViewer({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const [state, retry] = useLocalImage(src);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    box.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      before?.focus?.();
    };
  }, [onClose]);
  const ok = state.t === "done" && state.r.ok ? state.r : undefined;
  return createPortal(
    <div className="t-lightbox" role="dialog" aria-modal="true" aria-label={alt || "Image"} tabIndex={-1} ref={box} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <button type="button" className="t-lightbox-close" onClick={onClose} aria-label="Close">
        <XMarkIcon aria-hidden />
      </button>
      {ok ? (
        <figure className="t-lightbox-figure">
          <img src={ok.url} alt={alt} />
          <figcaption title={ok.path}>
            {alt && alt !== baseName(ok.path) ? `${alt} · ` : ""}
            {baseName(ok.path)} · {formatSize(ok.size)}
          </figcaption>
        </figure>
      ) : state.t === "loading" ? (
        <div className="t-lightbox-note">Loading image…</div>
      ) : (
        <div className="t-lightbox-note">
          <Problem state={state} alt={alt} retry={retry} />
        </div>
      )}
    </div>,
    document.body,
  );
}
