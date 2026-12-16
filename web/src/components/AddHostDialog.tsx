// "Add host" (the desktop app; docs/notes/desktop-plan.md, PR 4): an SSH alias or user@host, and an
// optional name. Tether uses the system ssh with this computer's settings (~/.ssh/config, keys,
// agent) and never asks for or keeps a password. Adding it starts its setup; its page follows it.

import { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { bridgeError, hostsBridge, useHosts } from "../desktop";
import { navigate } from "../route";

/** What may be typed as a host: an ssh alias or user@host (the app checks it again). */
export const validHostInput = (s: string) => /^[A-Za-z0-9._@:-]{1,253}$/.test(s) && !s.startsWith("-");

export function AddHostDialog() {
  const open = useHosts((s) => s.addOpen);
  const [alias, setAlias] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open) return;
    setAlias("");
    setName("");
    setError(undefined);
    setTimeout(() => input.current?.focus(), 0);
  }, [open]);
  const bridge = hostsBridge();
  if (!open || !bridge) return null;
  const close = () => !busy && useHosts.setState({ addOpen: false });
  const a = alias.trim();
  const add = async () => {
    if (!validHostInput(a)) return setError("Enter an SSH host alias or user@host, using only letters, digits and . _ @ : -");
    setBusy(true);
    setError(undefined);
    try {
      const host = await bridge.add(a, name.trim() || undefined);
      useHosts.setState({ addOpen: false });
      navigate({ page: "host", hostId: host.id });
    } catch (e) {
      setError(bridgeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog isOpen onOpenChange={(o) => !o && close()} width={460} purpose="form">
      <DialogHeader title="Add an SSH host" onOpenChange={(o) => !o && close()} />
      <form
        className="t-form t-add-host-form"
        style={{ padding: 16 }}
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <label className="t-field-label" htmlFor="t-add-host-alias">
          SSH host
        </label>
        <input ref={input} id="t-add-host-alias" className="t-search" placeholder="devbox, or me@devbox.example.com" autoCapitalize="off" autoCorrect="off" spellCheck={false} value={alias} disabled={busy} onChange={(e) => setAlias(e.currentTarget.value)} />
        <p className="t-dialog-text t-quiet-text">An alias from your ~/.ssh/config, or user@host. Tether signs in with your SSH keys and agent, never a password, then sets up its runner in ~/.tether there.</p>
        <label className="t-field-label" htmlFor="t-add-host-name">
          Name <span className="t-quiet-text">(optional)</span>
        </label>
        <input id="t-add-host-name" className="t-search" placeholder={a ? a.replace(/^.*@/, "") : "Dev box"} maxLength={60} value={name} disabled={busy} onChange={(e) => setName(e.currentTarget.value)} />
        {error && <div className="t-form-error">{error}</div>}
        <div className="t-dialog-actions">
          <Button label="Cancel" variant="secondary" isDisabled={busy} onClick={close} />
          <Button label={busy ? "Adding…" : "Add host"} variant="primary" type="submit" isDisabled={busy || !a} />
        </div>
      </form>
    </Dialog>
  );
}
