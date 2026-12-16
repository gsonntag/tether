import { expect, test } from "bun:test";
import { EXPORT_OUTPUT_MAX, exportName, transcriptMarkdown } from "./export";
import type { Msg } from "./transcript";

const at = Date.UTC(2026, 11, 16, 7, 30);

test("the transcript as Markdown: who said what, tool calls in a line with their output fenced; thinking left out", () => {
  const msgs: Msg[] = [
    { id: "u1", role: "user", ts: 1, parts: [{ type: "text", text: "Fix the parser" }] },
    { id: "a1", role: "assistant", ts: 2, parts: [{ type: "thinking", text: "secret thoughts" }, { type: "tool", id: "t1", name: "Bash", kind: "shell", status: "done", input: {}, command: "ls", output: "a.ts\nb ``` c\n" }, { type: "text", text: "Done." }] },
    { id: "n-1", role: "notice", ts: 3, parts: [{ type: "text", text: "Context cleared." }] },
    { id: "u2", role: "user", ts: 4, origin: { kind: "peer", name: "reviewer" }, parts: [{ type: "text", text: "Looks good" }, { type: "image", mimeType: "image/png", data: "" }] },
    { id: "a2", role: "assistant", ts: 5, parts: [{ type: "text", text: "  " }] },
  ];
  const md = transcriptMarkdown(msgs, { title: "Parser", harness: "claude", projectPath: "/w/p", at });
  expect(md).toBe(
    [
      "# Parser",
      "",
      "Claude in `/w/p`, exported 2026-12-16 07:30 UTC.",
      "",
      "## You",
      "",
      "Fix the parser",
      "",
      "## Claude",
      "",
      "**Bash** `ls`",
      "",
      "````",
      "a.ts\nb ``` c",
      "````",
      "",
      "Done.",
      "",
      "## Tether",
      "",
      "Context cleared.",
      "",
      "## From reviewer",
      "",
      "Looks good",
      "",
      "*[image]*",
      "",
    ].join("\n"),
  );
  expect(md).not.toContain("secret thoughts");
});

test("a long output is cut in the file; the name is the title and the date", () => {
  const msgs: Msg[] = [{ id: "a", role: "assistant", ts: 1, parts: [{ type: "tool", id: "t", name: "Read", kind: "read", status: "done", input: {}, path: "/x", output: "y".repeat(EXPORT_OUTPUT_MAX + 10) }] }];
  expect(transcriptMarkdown(msgs, { title: "", harness: "codex", projectPath: "/w", at })).toContain("… (10 more characters)");
  expect(exportName("Fix: the parser / again!", at)).toBe("Fix-the-parser-again-2026-12-16.md");
  expect(exportName("", at)).toBe("session-2026-12-16.md");
});
