// The desktop app starts its local server through this: `bun server-host.ts <server/src/index.ts>`.
// The app holds the other end of this process's stdin; when the app goes away, even by a crash,
// stdin ends and the server exits with it, so no server is left holding the app's fixed port.
// (This Mac's runner is different: it is meant to outlive the app.)

const entry = process.argv[2];
if (!entry) {
  console.error("usage: bun server-host.ts <path to server/src/index.ts>");
  process.exit(2);
}
const leave = () => process.exit(0);
process.stdin.on("end", leave);
process.stdin.on("close", leave);
process.stdin.on("error", leave);
process.stdin.resume();
await import(entry);
