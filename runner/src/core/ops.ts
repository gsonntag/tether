import { HARNESS_LOGIN_OPS } from "../../../shared/harnessLogin";
// Runner-side handlers for the rpc ops browsers call (shared/protocol.ts `Ops`).

import type { OpArgs, OpName, OpResult } from "../../../shared/protocol";
import { redact, redactValue } from "../credentials";
import { INTERNAL, PRIMARY } from "./upstreams";

/**
 * Who asked: the upstream (server) the rpc came in on (upstreams.ts; `primary` for the one a runner
 * always has, `internal` for a module calling another), and for harness sign-in ops, the person
 * that server says it is (its relay's `loginOwner`).
 */
export interface OpContext {
  upstream: string;
  loginOwner?: string;
}

export type OpHandler<K extends OpName> = (args: OpArgs<K>, ctx: OpContext) => Promise<OpResult<K>> | OpResult<K>;

export class OpRegistry {
  private handlers = new Map<OpName, OpHandler<any>>();

  register<K extends OpName>(op: K, handler: OpHandler<K>) {
    if (this.handlers.has(op)) throw new Error(`op ${op} is already registered`);
    this.handlers.set(op, handler);
  }

  /** Runs an op from inside the runner (a module using another's): its result, or its error thrown. */
  async call<K extends OpName>(op: K, args: OpArgs<K>): Promise<OpResult<K>> {
    const h = this.handlers.get(op);
    if (!h) throw new Error(`This runner doesn't know "${op}".`);
    return (await h(args as never, { upstream: INTERNAL })) as OpResult<K>;
  }

  /** An rpc from a server: `upstream` is the one it came in on (the primary when absent). */
  async handle(op: string, args: unknown, loginOwner?: string, upstream: string = PRIMARY): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
    const h = this.handlers.get(op as OpName);
    if (!h) return { ok: false, error: `This runner doesn't know "${op}". Update and restart it.` };
    if (HARNESS_LOGIN_OPS.has(op as OpName) && (typeof loginOwner !== "string" || !loginOwner))
      return { ok: false, error: "Harness sign-in requires an owner connection through an updated server." };
    try {
      return { ok: true, data: redactValue((await h((args ?? {}) as never, { upstream, ...(loginOwner ? { loginOwner } : {}) })) ?? null) };
    } catch (e: any) {
      return { ok: false, error: redact(e?.message ?? String(e)) };
    }
  }
}
