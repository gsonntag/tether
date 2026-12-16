// Who is calling. On Foliation the edge signs every request with X-Foliation-User
// (docs/agents/migrate.md, "App login to Foliation sharing"); a runner arrives as a service token
// (docs/foliation-app-service-tokens.md: `svc: true`). Without FOLIATION_ISSUER we are in local
// dev: browsers are a fake owner and runners present TETHER_DEV_RUNNER_TOKEN.

import type { User } from "../../shared/protocol";
import { checkClaims, wellFormed } from "./claims";
import { createLocalJWKSet, createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";

export interface Viewer {
  id: string;
  email: string;
  name: string;
  role: string;
  service: boolean;
  /**
   * Their Foliation profile picture, "" for none: the token's `picture` claim, a public capability
   * URL `{issuer}/pictures/<key>` that browsers load directly (Foliation contracts/identity.md
   * "Profile pictures"). A new picture gets a new URL, so the next token carries the change.
   */
  picture: string;
  /**
   * Not a person with a share on the app: a public-link visitor (`pub`, even one who shared their
   * identity) or another app calling (`caller`). Such a visitor never uses a runner.
   */
  guest?: boolean;
  /**
   * An app user token (`tok`, contracts/app-user-tokens.md): the person's command-line tool acting
   * as them with their current role. Runner sharing applies to it exactly as to their browser.
   */
  token?: boolean;
  /**
   * Local mode (local.ts): which token from the token file this is, by name and a hash of the
   * token, so a socket opened with it is closed once the file no longer has that token.
   */
  tokenKey?: string;
  /**
   * Local mode (local.ts): a runner token from the token file. Its name is a runner id, which needn't
   * start with `runner-` (the app may adopt an existing runner's id), so isRunner can't go by name.
   */
  localRunner?: boolean;
}

const env = process.env;
export const DEV = !env.FOLIATION_ISSUER;
/**
 * Production must check the audience, or a token Foliation minted for another app would pass.
 * Foliation always injects FOLIATION_AUDIENCE (with FOLIATION_ISSUER), so its absence is a broken
 * deployment: the server refuses to start rather than run with the check off.
 */
export const PRODUCTION_CONFIG_ERROR = !DEV && !env.FOLIATION_AUDIENCE ? "FOLIATION_ISSUER is set but FOLIATION_AUDIENCE isn't: refusing to start without the audience check." : null;
const DEV_RUNNER_TOKEN = env.TETHER_DEV_RUNNER_TOKEN ?? "dev";

const local = createLocalJWKSet(JSON.parse(env.FOLIATION_JWKS ?? '{"keys":[]}'));
const remote = env.FOLIATION_BROKER_URL
  ? createRemoteJWKSet(new URL("/v1/jwks", env.FOLIATION_BROKER_URL), { cacheMaxAge: 5 * 60_000 })
  : null;
const keys: JWTVerifyGetKey = async (header, token) => {
  if (remote) {
    try {
      return await remote(header, token);
    } catch (e) {
      if (e instanceof errors.JWKSNoMatchingKey) throw e;
    }
  }
  return local(header, token);
};

export async function viewerFrom(req: Request): Promise<Viewer | null> {
  if (DEV) {
    const auth = req.headers.get("authorization");
    if (auth) return auth === `Bearer ${DEV_RUNNER_TOKEN}` ? { id: "svc:dev", email: "", name: "runner", role: "editor", service: true, picture: "" } : null;
    return { id: "dev", email: "dev@localhost", name: "Developer", role: "owner", service: false, picture: env.TETHER_DEV_PICTURE ?? "" };
  }
  const token = req.headers.get("x-foliation-user");
  if (!token) return null;
  return verifyIdentity(token, keys, { issuer: env.FOLIATION_ISSUER!, audience: env.FOLIATION_AUDIENCE ?? "" });
}

/**
 * A Foliation identity token as a Viewer, or null when it isn't valid: jose checks the signature,
 * issuer, audience and times, claims.ts the rules between claims (Foliation's vectors cover both).
 */
export async function verifyIdentity(token: string, getKey: JWTVerifyGetKey, opts: { issuer: string; audience: string; currentDate?: Date }): Promise<Viewer | null> {
  if (!wellFormed(token)) return null;
  try {
    const { payload } = await jwtVerify(token, getKey, {
      issuer: opts.issuer,
      audience: opts.audience,
      algorithms: ["EdDSA"],
      clockTolerance: 5,
      ...(opts.currentDate ? { currentDate: opts.currentDate } : {}),
    });
    // jose takes an audience array; Foliation's is always one string.
    if (typeof payload.aud !== "string") return null;
    const c = checkClaims(payload as Record<string, unknown>, opts.audience, (opts.currentDate?.getTime() ?? Date.now()) / 1000);
    if (!c) return null;
    return {
      id: c.sub,
      email: c.email,
      name: c.name,
      role: c.role,
      service: c.svc,
      picture: c.picture,
      guest: c.pub || c.anon || c.app,
      ...(c.tok ? { token: true } : {}),
    };
  } catch {
    return null;
  }
}

/** What a browser is told about who it is signed in as (no picture key when there is none). */
export const browserUser = (v: Viewer): User => ({ name: v.name, email: v.email, ...(v.picture ? { picture: v.picture } : {}), ...(v.role ? { role: v.role } : {}) });

/** Browsers: the app's owners (it runs shell commands on your machines). */
export const isOwner = (v: Viewer | null) => !!v && !v.service && !v.guest && v.role === "owner";

/**
 * Someone the app is shared with (editor or viewer): they may sign in, and see only the runners an
 * owner shared with them (shared/access.ts). Never a service token, app call or public-link visitor.
 */
export const isSharedPerson = (v: Viewer | null) => !!v && !v.service && !v.guest && !v.id.startsWith("anon:") && !!v.email && (v.role === "editor" || v.role === "viewer");

/**
 * Runners: a service token named runner or runner-* with the editor role, or in local mode any runner
 * token from the token file (named after a runner id; local.ts decides which names qualify).
 */
export const isRunner = (v: Viewer | null) => !!v && v.service && v.role === "editor" && (v.localRunner === true || /^runner(-|$)/.test(v.name));
