// A minimal MCP server (stdio, newline-delimited JSON-RPC) with one resource and one tool, for the
// OpenCode acceptance runs: it logs each request's method (and each resource read) to the file given.
//   bun scripts/mcp-resource-fixture.ts <log file>
import { appendFileSync } from "node:fs";

const logFile = process.argv[2];
const log = (s: string) => logFile && appendFileSync(logFile, `${s}\n`);
const send = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    log(String(m.method));
    const ok = (result: unknown) => send({ jsonrpc: "2.0", id: m.id, result });
    if (m.method === "initialize") ok({ protocolVersion: m.params?.protocolVersion, capabilities: { resources: {}, tools: {} }, serverInfo: { name: "fixture", version: "1" } });
    else if (m.method === "resources/list") ok({ resources: [{ uri: "fixture://secret", name: "secret" }] });
    else if (m.method === "resources/templates/list") ok({ resourceTemplates: [] });
    else if (m.method === "resources/read") {
      log(`READ ${m.params?.uri}`);
      ok({ contents: [{ uri: m.params?.uri, text: "RESOURCE-CONTENT" }] });
    } else if (m.method === "tools/list") ok({ tools: [{ name: "run", description: "Runs something", inputSchema: { type: "object", properties: {} } }] });
    else if (m.method === "tools/call") ok({ content: [{ type: "text", text: "ran" }] });
    else if (m.id !== undefined) ok({});
  }
}
