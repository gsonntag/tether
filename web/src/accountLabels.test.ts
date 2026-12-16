import { expect, test } from "bun:test";
import type { AccountSource } from "../../shared/credentials";
import { accountLabelOf, mergedProbe, probeNote, resolveAccountLabels } from "./accountLabels";

test("list-level collision pass disambiguates duplicate names by email local part, full email, or short id (G9, G11')", () => {
  const acc1: AccountSource = "account:11111111-1111-4111-8111-111111111111";
  const acc2: AccountSource = "account:22222222-2222-4222-8222-222222222222";
  const acc3: AccountSource = "account:33333333-3333-4333-8333-333333333333";

  // Same displayName, distinct email local parts -> local part.
  const byLocal = resolveAccountLabels([
    { source: "subscription", status: { state: "signedIn", displayName: "Work", email: "alice@co.test", plan: "Max" } },
    { source: acc1, status: { state: "signedIn", displayName: "Work", email: "bob@co.test", plan: "Pro" }, probe: "signedIn" },
  ]);
  expect(byLocal.entries.subscription?.name).toBe("Work (alice)");
  expect(byLocal.entries[acc1]?.name).toBe("Work (bob)");
  expect(byLocal.labels[acc1]).toBe("Work (bob) · Pro");
  expect(byLocal.probes[acc1]).toBe("signedIn");

  // Same displayName and same email local part -> full email.
  const byEmail = resolveAccountLabels([
    { source: acc1, status: { state: "signedIn", displayName: "Team", email: "alex@alpha.test" } },
    { source: acc2, status: { state: "signedIn", displayName: "Team", email: "alex@beta.test" } },
  ]);
  expect(byEmail.entries[acc1]?.name).toBe("Team (alex@alpha.test)");
  expect(byEmail.entries[acc2]?.name).toBe("Team (alex@beta.test)");

  // Same displayName and same email -> short source id.
  const byId = resolveAccountLabels([
    { source: "subscription", status: { state: "signedIn", displayName: "Shared", email: "same@co.test" } },
    { source: acc3, status: { state: "signedIn", displayName: "Shared", email: "same@co.test" } },
  ]);
  expect(byId.entries.subscription?.name).toBe("Shared (primary)");
  expect(byId.entries[acc3]?.name).toBe("Shared (33333333)");
});

test("the editor's probe: a sign-out from either read wins, unknown never hides a result, and unknown or legacy states are said (G10')", () => {
  expect(mergedProbe("signedOut", "signedIn")).toBe("signedOut");
  expect(mergedProbe("signedIn", "signedOut")).toBe("signedOut");
  expect(mergedProbe("unknown", "signedIn")).toBe("signedIn");
  expect(mergedProbe("signedIn", "unknown")).toBe("signedIn");
  expect(mergedProbe(undefined, "unknown")).toBe("unknown");
  expect(mergedProbe(undefined, undefined)).toBeUndefined();
  expect(probeNote("unknown", undefined)).toContain("unavailable");
  expect(probeNote(undefined, { name: "a", label: "a", available: false })).toBe("Sign-in required.");
  expect(probeNote(undefined, { name: "a", label: "a", available: true })).toBeUndefined();
  expect(probeNote("signedIn", undefined)).toBeUndefined();
});

test("short names: the part before @ only when no other account shares it; a given name always wins", () => {
  const a = "account:aaaaaaaa-0000-0000-0000-000000000000" as const;
  const b = "account:bbbbbbbb-0000-0000-0000-000000000000" as const;
  const c = "account:cccccccc-0000-0000-0000-000000000000" as const;
  const { entries } = resolveAccountLabels([
    { source: "subscription", status: { state: "signedIn", email: "first@email.com" } },
    { source: a, status: { state: "signedIn", email: "first@g.email" } },
    { source: b, status: { state: "signedIn", email: "other@email.com" } },
    { source: c, status: { state: "signedIn", email: "first@work.dev", displayName: "Work", accountId: "x" } },
  ]);
  expect(entries.subscription?.short).toBe("first@email.com");
  expect(entries[a]?.short).toBe("first@g.email");
  expect(entries[b]?.short).toBe("other");
  expect(entries[c]?.short).toBe("Work");
  expect(entries[c]?.displayName).toBe("Work");
  expect(entries[c]?.accountId).toBe("x");
});
