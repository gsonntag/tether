// Local mode: the desktop app's own server (server/src/local.ts), with no Foliation in front. The
// page learns it from /api/me's `local`; in it, what only the cloud has is hidden: Foliation's sign
// out and account switch, runner sharing, Web Push on this device, and the multi-tenant wording.

/** /api/me's `local` flag: true or false, or undefined when /api/me didn't answer with JSON. */
export async function fetchLocal(fetchImpl: typeof fetch = fetch): Promise<boolean | undefined> {
  try {
    const res = await fetchImpl("/api/me", { credentials: "same-origin" });
    if (!res.ok || !res.headers.get("content-type")?.includes("json")) return undefined;
    return localFrom(await res.json());
  } catch {
    return undefined;
  }
}

export const localFrom = (body: unknown): boolean => !!body && typeof body === "object" && (body as { local?: unknown }).local === true;

/** The local owner's name as the footer shows it: their account name on this computer, else "You". */
export function localOwnerName(name: string | undefined): string {
  const n = (name ?? "").trim();
  return !n || n === "unknown" || n === "local:owner" ? "You" : n;
}

/** What a 401 means, in the desktop app or on the web. */
export function signedOutCopy(local: boolean): { title: string; description: string } {
  return local
    ? { title: "This window isn't signed in to Tether", description: "Tether's local server didn't recognise this window's key (it changes every time Tether opens). Reload; if that doesn't help, quit Tether and open it again." }
    : { title: "Sign in to use Tether", description: "Your Foliation session has ended. Reload to sign in again." };
}

/** The desktop app's own runner on this computer (desktop/electron/paths.cjs RUNNER_ID). */
export const LOCAL_RUNNER_ID = "runner-local";
