// Account labels from the owner-only account listing: pure, so tests reach them without a connection.
import { isAccountSource, type BillingSource } from "../../shared/credentials";
import { accountDisplayLabel, type HarnessAccount, type HarnessLoginStatus } from "../../shared/harnessLogin";

export interface AccountLabelEntry {
  name: string;
  detail?: string;
  /** Joined display string (`name · detail`), empty when unsigned. */
  label: string;
  /** For a chip (accountShort): the name given it, else the email's part before "@" when no other account shares it, else the whole email. */
  short?: string;
  /** what renameHarnessAccount checks the rename against */
  accountId?: string;
  /** the name given it on this runner, if any */
  displayName?: string;
  probe?: HarnessAccount["probe"];
  available?: boolean;
  hint?: string;
}

export const labelOf = (status: HarnessLoginStatus): string => {
  if (status.state !== "signedIn") return "";
  const { name, detail } = accountDisplayLabel(status, "");
  return [name, detail].filter(Boolean).join(" · ");
};

export const accountLabelOf = (account: HarnessAccount): string => labelOf(account.status);

export interface AccountLabelInput {
  source: BillingSource;
  status?: HarnessLoginStatus;
  available?: boolean;
  probe?: HarnessAccount["probe"];
  hint?: string;
}

/**
 * Builds structured account labels with a list-level collision pass (G9):
 * when two signed-in entries share the same primary name, disambiguate with email local part
 * (or full email if local parts collide, else short source id).
 */
export function resolveAccountLabels(items: readonly AccountLabelInput[]): {
  labels: Partial<Record<BillingSource, string>>;
  entries: Partial<Record<BillingSource, AccountLabelEntry>>;
  probes: Partial<Record<BillingSource, HarnessAccount["probe"]>>;
} {
  type Draft = {
    item: AccountLabelInput;
    name: string;
    detail?: string;
    email?: string;
  };
  const drafts: Draft[] = items.map((item) => {
    const status = item.status;
    if (!status || status.state !== "signedIn") {
      return { item, name: "" };
    }
    const base = accountDisplayLabel(status, "");
    const extraDetail = base.detail;
    return {
      item,
      name: base.name,
      ...(extraDetail ? { detail: extraDetail } : {}),
      ...(status.email ? { email: status.email.trim() } : {}),
    };
  });

  // Group signed-in drafts by case-insensitive name to detect collisions.
  const groups = new Map<string, Draft[]>();
  for (const d of drafts) {
    if (!d.name) continue;
    const key = d.name.toLowerCase();
    const list = groups.get(key) ?? [];
    list.push(d);
    groups.set(key, list);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const localOf = (email?: string) => {
      const at = email?.indexOf("@") ?? -1;
      return at > 0 ? email!.slice(0, at) : "";
    };
    const locals = group.map((d) => localOf(d.email).toLowerCase());
    const emails = group.map((d) => (d.email ?? "").toLowerCase());
    const shortOf = (source: BillingSource) => (isAccountSource(source) ? source.slice(8, 16) : source === "subscription" ? "primary" : source);
    for (let i = 0; i < group.length; i++) {
      const d = group[i]!;
      const local = localOf(d.email);
      const localUnique = !!local && local.toLowerCase() !== d.name.toLowerCase() && locals.filter((x) => x === local.toLowerCase()).length === 1;
      const emailUnique = !!d.email && d.email.toLowerCase() !== d.name.toLowerCase() && emails.filter((x) => x === d.email!.toLowerCase()).length === 1;
      const tag = localUnique ? local : emailUnique ? d.email! : shortOf(d.item.source);
      d.name = `${d.name} (${tag})`;
    }
  }

  // Short names: "first" only when no other signed-in account's email starts "first@".
  const localOf = (email?: string) => (email && email.indexOf("@") > 0 ? email.slice(0, email.indexOf("@")).toLowerCase() : "");
  const localCount = new Map<string, number>();
  for (const d of drafts) if (d.name && d.email) localCount.set(localOf(d.email), (localCount.get(localOf(d.email)) ?? 0) + 1);
  const shortOf = (d: Draft) => {
    const named = d.item.status?.state === "signedIn" && d.item.status.displayName?.trim();
    if (named || !d.email || d.name.toLowerCase() !== d.email.toLowerCase()) return d.name;
    return (localCount.get(localOf(d.email)) ?? 0) > 1 ? d.email : d.email.slice(0, d.email.indexOf("@")) || d.email;
  };

  const labels: Partial<Record<BillingSource, string>> = {};
  const entries: Partial<Record<BillingSource, AccountLabelEntry>> = {};
  const probes: Partial<Record<BillingSource, HarnessAccount["probe"]>> = {};
  for (const d of drafts) {
    const label = [d.name, d.detail].filter(Boolean).join(" · ");
    labels[d.item.source] = label;
    entries[d.item.source] = {
      name: d.name,
      ...(d.detail ? { detail: d.detail } : {}),
      label,
      short: shortOf(d),
      ...(d.item.status?.state === "signedIn" && d.item.status.accountId ? { accountId: d.item.status.accountId } : {}),
      ...(d.item.status?.state === "signedIn" && d.item.status.displayName?.trim() ? { displayName: d.item.status.displayName.trim() } : {}),
      ...(d.item.probe ? { probe: d.item.probe } : {}),
      ...(d.item.available !== undefined ? { available: d.item.available } : {}),
      ...(d.item.hint ? { hint: d.item.hint } : {}),
    };
    if (d.item.probe) probes[d.item.source] = d.item.probe;
  }
  return { labels, entries, probes };
}

type Probe = HarnessAccount["probe"];

/**
 * The editor's catalog probe with the owner listing's (G10'). Neither read is known to be the newer,
 * so a sign-out from either counts, and "unknown" never hides a real result.
 */
export function mergedProbe(catalog: Probe, owner: Probe): Probe {
  if (catalog === "signedOut" || owner === "signedOut") return "signedOut";
  if (!owner || owner === "unknown") return catalog ?? owner;
  return owner;
}

/** A sign-in state that doesn't stop a step but is worth saying (G10': "unknown" is eligible). */
export function probeNote(probe: Probe, entry: AccountLabelEntry | undefined): string | undefined {
  if (probe === "unknown") return "Sign-in status unavailable. Tether checks it when the step is used.";
  // Older runners: no probe anywhere, and the owner listing says the account is unavailable.
  if (probe === undefined && entry && entry.probe === undefined && entry.available === false) return "Sign-in required.";
  return undefined;
}
