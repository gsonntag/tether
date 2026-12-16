// An assisted fix's terminal (desktop/electron/fix-terminal.cjs): the app's main process has no PTY
// of its own (Electron's Node has none built in), so it runs this with the bundled Bun, which does:
//   bun pty-host.ts <json: { file, args, cwd, cols, rows }>
// It runs that one program in a PTY and speaks JSON lines with the app:
//   stdin   {"t":"i","d":"<typed text>"}  {"t":"r","c":<cols>,"r":<rows>}  {"t":"k"} (end it)
//   stdout  {"t":"o","d":"<base64 output>"}  {"t":"x","code":<exit code or null>}
// It never looks at what is typed or printed. It ends with the program, or when the app's end of
// stdin closes (the app quit or closed the terminal).

const spec = JSON.parse(process.argv[2] ?? "{}") as { file: string; args: string[]; cwd?: string; cols?: number; rows?: number };
if (typeof spec.file !== "string" || !Array.isArray(spec.args)) {
  console.error("usage: bun pty-host.ts '{\"file\":…,\"args\":[…]}'");
  process.exit(2);
}
const size = (n: unknown, d: number) => (Number.isInteger(n) && (n as number) > 0 && (n as number) <= 1000 ? (n as number) : d);
const out = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);

const proc = Bun.spawn([spec.file, ...spec.args], {
  cwd: spec.cwd,
  env: { ...process.env, TERM: "xterm-256color" },
  terminal: {
    cols: size(spec.cols, 80),
    rows: size(spec.rows, 24),
    name: "xterm-256color",
    data: (_t, bytes) => out({ t: "o", d: Buffer.from(bytes).toString("base64") }),
  },
});
const term = proc.terminal!;

let buf = "";
process.stdin.on("data", (chunk: Buffer) => {
  buf += chunk.toString("utf8");
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m?.t === "i" && typeof m.d === "string" && !term.closed) term.write(m.d);
    else if (m?.t === "r" && !term.closed) term.resize(size(m.c, 80), size(m.r, 24));
    else if (m?.t === "k") proc.kill("SIGHUP");
  }
});
const leave = () => {
  if (proc.exitCode === null && !proc.signalCode) proc.kill("SIGHUP");
};
process.stdin.on("end", leave);
process.stdin.on("close", leave);

const code = await proc.exited;
if (!term.closed) term.close();
out({ t: "x", code: proc.signalCode ? null : code });
process.exit(0);
