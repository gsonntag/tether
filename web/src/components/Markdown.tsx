// Astryx's Markdown with Tether's defaults: remote images never load by themselves (they show as
// "Load image … from <host>", RemoteImage). Every markdown in the app goes through this, so no
// caller can forget. With `local` (an agent's reply), an image or a link to one named by a path on
// the session's runner (an absolute path, file://, ~/, or relative to the session's folder) is read
// from the runner and shown (LocalImage, SPEC §10 "Images on the runner"); a link to one opens it.
// When streaming animation is disabled (streamingAnimation === false), text renders with
// speed="instant" to bypass main-thread tick loops and fade animations on huge sessions.

import { useCallback, useState, type ComponentProps } from "react";
import { Markdown as AstryxMarkdown } from "@astryxdesign/core/Markdown";
import { isImageName, localTarget } from "../../../shared/localImages";
import { ImageViewer, LocalImage } from "./LocalImage";
import { RemoteImage } from "./RemoteImage";
import { useSessionCtx } from "./sessionContext";

type Props = ComponentProps<typeof AstryxMarkdown> & {
  /** an agent's reply: images (and links to images) at paths on the session's runner show; "later": it's still being written, they show once it's done */
  local?: boolean | "later";
};

/** An image source that's a path on the runner (LocalImage), not a URL (RemoteImage). */
export const isLocalImage = (src: string) => !!localTarget(src);
/** A link that opens an image on the runner: a path to a file named like an image. */
export const isLocalImageLink = (href: string) => {
  const t = localTarget(href);
  return !!t && isImageName(t.path);
};

function LocalOrRemote({ src, alt }: { src: string; alt: string }) {
  return isLocalImage(src) ? <LocalImage src={src} alt={alt} /> : <RemoteImage src={src} alt={alt} />;
}

/** While the reply is written: its runner's images wait (the runner may not have the text yet). */
function LocalLater({ src, alt }: { src: string; alt: string }) {
  return isLocalImage(src) ? <span className="t-img-loading">Image{alt ? ` “${alt}”` : ""}…</span> : <RemoteImage src={src} alt={alt} />;
}

export function Markdown({ components, speed, isStreaming, local, onLinkClick, ...props }: Props) {
  const { streamingAnimation, runnerId, sessionId } = useSessionCtx();
  const effectiveSpeed = speed ?? (streamingAnimation === false && isStreaming ? "instant" : undefined);
  const here = local === true && !!runnerId && !!sessionId;
  const later = local === "later" && !!runnerId && !!sessionId;
  const [viewing, setViewing] = useState<{ src: string; alt: string }>();
  const onLink = useCallback<NonNullable<Props["onLinkClick"]>>(
    (href, e) => {
      // Still being written: a press does nothing yet, rather than leave the app for a path.
      if (later && isLocalImageLink(href)) return false;
      if (here && isLocalImageLink(href)) {
        setViewing({ src: href, alt: e.currentTarget?.textContent ?? "" });
        return false;
      }
      return onLinkClick?.(href, e);
    },
    [here, later, onLinkClick],
  );
  return (
    <>
      <AstryxMarkdown
        {...props}
        isStreaming={isStreaming}
        speed={effectiveSpeed}
        {...(here || later || onLinkClick ? { onLinkClick: onLink } : {})}
        components={{ image: here ? LocalOrRemote : later ? LocalLater : RemoteImage, ...components } as Props["components"]}
      />
      {viewing && <ImageViewer src={viewing.src} alt={viewing.alt} onClose={() => setViewing(undefined)} />}
    </>
  );
}
