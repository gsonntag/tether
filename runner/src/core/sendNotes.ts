// Send notes: a line a module wants the agent to read with the person's next message (the
// checkpoints' restore note, decision 8). The core asks right before a message the person sent goes
// to the harness, whichever way it goes (a new turn, a steer, a steer beside background work, a
// source change's carry, a return to a higher-priority source through a fallback hop: live.ts
// noted), puts the lines in front of it (so the transcript, live and stored, holds them as the agent
// got them), and tells the module once the harness took the message: a send that fails or is
// cancelled leaves the note for the next one, and a retry of it asks again. A command (it must start
// with "/") and a message with one of Tether's markers (a peer's, a texted one) carry none: the
// note waits for the next plain message. Tether's own sends, continues and hops that resend a
// message carry none.

/** A line for a session's next message, and what to call once it went. */
export interface SendNote {
  line: string;
  sent(): void;
}

type Provider = (sessionId: string) => SendNote | undefined;

export class SendNotes {
  private providers = new Set<Provider>();

  constructor(private log: (line: string) => void = () => {}) {}

  /** Asked for each message the person sends; returns the unsubscribe. */
  on(f: Provider): () => void {
    this.providers.add(f);
    return () => void this.providers.delete(f);
  }

  /** The notes for a message going out to `sessionId` now (none: undefined). A provider that throws is left out. */
  pending(sessionId: string): SendNote[] | undefined {
    const out: SendNote[] = [];
    for (const f of this.providers) {
      try {
        const n = f(sessionId);
        if (n?.line) out.push(n);
      } catch (e) {
        this.log(`${sessionId}: a send note failed: ${(e as Error).message}`);
      }
    }
    return out.length ? out : undefined;
  }

  /** The message carrying them went to the harness. */
  sent(notes: SendNote[] | undefined, sessionId: string): void {
    for (const n of notes ?? []) {
      try {
        n.sent();
      } catch (e) {
        this.log(`${sessionId}: a send note failed after the send: ${(e as Error).message}`);
      }
    }
  }
}
