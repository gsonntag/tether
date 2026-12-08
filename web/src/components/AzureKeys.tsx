import { useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Heading } from "@astryxdesign/core/Heading";
import type { AzureKeySlot, CredentialStatus } from "../../../shared/credentials";
import { AZURE_DEFAULT_KEY } from "../../../shared/credentials";
import { rpc } from "../connection";

type Change = (request: Promise<CredentialStatus>) => Promise<boolean>;

/** One key: its name (renaming keeps sessions running) and its write-only secret. */
function AzureKey({ runnerId, slot, disabled, change }: { runnerId: string; slot: AzureKeySlot; disabled: boolean; change: Change }) {
  const secret = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(slot.name);
  const [hasKey, setHasKey] = useState(false);
  const primary = slot.id === AZURE_DEFAULT_KEY;
  const renamed = name.trim() !== slot.name;
  const id = `azure-key-${slot.id}`;
  return <form className="t-credential-slot" aria-label={primary ? "Azure API key" : `Azure key ${slot.name}`} autoComplete="off" onSubmit={(e) => {
    e.preventDefault();
    const key = secret.current?.value || undefined;
    if (disabled || (!key && !renamed) || !name.trim()) return;
    if (secret.current) secret.current.value = "";
    setHasKey(false);
    void change(rpc(runnerId, "setAzureKey", { id: slot.id, name: name.trim(), ...(key ? { key } : {}) }));
  }}>
    <div className="t-credential-title"><label htmlFor={id}>{primary ? "Primary key" : "Key"}</label><span className="t-credential-status">{slot.set ? `Set${slot.last4 ? ` · ••••${slot.last4}` : ""}` : "Not set"}</span></div>
    <div className="t-credential-entry">
      <input className="t-search" aria-label="Key name" value={name} maxLength={64} autoCapitalize="off" autoCorrect="off" spellCheck={false} disabled={disabled} onChange={(e) => setName(e.target.value)} />
      <input ref={secret} id={id} className="t-search" type="password" placeholder={slot.set ? "Replace key" : "API key"} autoComplete="new-password" autoCapitalize="off" autoCorrect="off" spellCheck={false} disabled={disabled} onChange={(e) => setHasKey(!!e.currentTarget.value)} />
      <Button label={hasKey ? "Save" : "Rename"} variant="primary" type="submit" isDisabled={disabled || !name.trim() || (!hasKey && !renamed)} />
      {(slot.set || !primary) && <Button label={primary ? "Unset" : "Remove"} variant="secondary" isDisabled={disabled} onClick={() => void change(rpc(runnerId, "unsetAzureKey", { id: slot.id }))} />}
    </div>
  </form>;
}

/** A new named key: a name and its secret, saved together. */
function AddAzureKey({ runnerId, disabled, change, done }: { runnerId: string; disabled: boolean; change: Change; done: () => void }) {
  const secret = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [hasKey, setHasKey] = useState(false);
  return <form className="t-credential-slot" aria-label="New Azure key" autoComplete="off" onSubmit={(e) => {
    e.preventDefault();
    const key = secret.current?.value;
    if (disabled || !key || !name.trim()) return;
    if (secret.current) secret.current.value = "";
    setHasKey(false);
    void change(rpc(runnerId, "setAzureKey", { name: name.trim(), key })).then((ok) => { if (ok) done(); });
  }}>
    <div className="t-credential-title"><span>New key</span></div>
    <div className="t-credential-entry">
      <input className="t-search" aria-label="New key name" value={name} placeholder="Name, e.g. Foundry East US2" maxLength={64} autoCapitalize="off" autoCorrect="off" spellCheck={false} disabled={disabled} onChange={(e) => setName(e.target.value)} />
      <input ref={secret} className="t-search" aria-label="New key" type="password" placeholder="API key" autoComplete="new-password" autoCapitalize="off" autoCorrect="off" spellCheck={false} disabled={disabled} onChange={(e) => setHasKey(!!e.currentTarget.value)} />
      <Button label="Add" variant="primary" type="submit" isDisabled={disabled || !hasKey || !name.trim()} />
      <Button label="Cancel" variant="secondary" isDisabled={disabled} onClick={done} />
    </div>
  </form>;
}

/**
 * Azure's keys: the primary one, and any more for deployments on other resources or regions. Each
 * deployment picks its key; with one key, all use it. A runner from before has only the primary key.
 */
export function AzureKeys({ runnerId, status, disabled, change }: { runnerId: string; status: CredentialStatus["azure"]; disabled: boolean; change: Change }) {
  const [adding, setAdding] = useState(false);
  const keys = status.keys ?? [{ id: AZURE_DEFAULT_KEY, name: "Default", set: status.set, ...(status.last4 ? { last4: status.last4 } : {}) }];
  return <section aria-label="Azure keys">
    <Heading level={3}>Keys</Heading>
    {keys.map((slot) => <AzureKey key={`${slot.id}:${slot.name}`} runnerId={runnerId} slot={slot} disabled={disabled} change={change} />)}
    {status.keys && (adding
      ? <AddAzureKey runnerId={runnerId} disabled={disabled} change={change} done={() => setAdding(false)} />
      : <Button label="Add key" variant="secondary" isDisabled={disabled} onClick={() => setAdding(true)} />)}
  </section>;
}
