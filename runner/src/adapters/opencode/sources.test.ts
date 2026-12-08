// A key session's host for an import, a title, a delete (a carry, a move in, a fork's copy, a side
// chat): the running host as it is; else started again for the deployment (Azure) or model
// (Bedrock) it was started for, whose credential revision is what it runs on.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeServe } from "./fakeServe";

const dir = mkdtempSync(join(tmpdir(), "tether-oc-sources-"));
let fake: FakeServe;
let mod: typeof import("./sources");
let creds: typeof import("../../credentials");

beforeAll(async () => {
  fake = new FakeServe();
  mod = await import("./sources");
  (await import("./hostConfig")).setKeysDirForTests(dir);
  creds = await import("../../credentials");
});
afterAll(async () => {
  fake.stop();
  (await import("./hostConfig")).setKeysDirForTests(undefined);
  rmSync(dir, { recursive: true, force: true });
});

const birth = (pid: number) => {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
};

function host(id: string, record: object, running: boolean) {
  const home = mod.hostHome(id);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "server.json"), JSON.stringify({ url: fake.endpoint.url, revision: "r1", ...record }));
  writeFileSync(join(home, "password"), fake.endpoint.password);
  if (running) writeFileSync(join(home, "process.json"), JSON.stringify({ pid: process.pid, birth: birth(process.pid) }));
  else rmSync(join(home, "process.json"), { force: true });
}

for (const [source, deployment] of [["azure", "dep-b"], ["bedrock", "model-a"]] as const) {
  test(`${source}: a running host is joined as it is; a stopped one asks for the credential of its ${source === "azure" ? "deployment" : "model"}`, async () => {
    const id = (source === "azure" ? "a" : "b").repeat(32);
    host(id, { source, deployment }, true);
    const asked: [string, string | undefined][] = [];
    (creds.CredentialStore as any).current = { snapshot: (s: string, d?: string) => (asked.push([s, d]), undefined) };
    try {
      const c = await mod.hostServer({ id, source });
      expect(await c.healthy()).toBe(true);
      expect(asked).toEqual([]);
      host(id, { source, deployment }, false);
      await expect(mod.hostServer({ id, source })).rejects.toThrow(/settings aren't there/);
      expect(asked).toEqual([[source, deployment]]);
    } finally {
      (creds.CredentialStore as any).current = undefined;
    }
  });
}
