import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { commandMenu, menuGroups, TETHER_NAMES, tetherRoute, type HarnessCommand } from "../../../shared/commands";
import { CommandMenu, terminalNote } from "./CommandMenu";

const harness: HarnessCommand[] = [
  { name: "compact", description: "Free up context" },
  { name: "code-review", description: "Review the branch", skill: true },
  { name: "ship-it", description: "Mine", custom: true },
];
const terminal: HarnessCommand[] = [
  { name: "doctor", description: "Health-check", terminal: "opens" },
  { name: "config", description: "Open settings", terminal: "needs" },
];
const menu = commandMenu(harness, (n, a) => tetherRoute(n, a, TETHER_NAMES.claude), terminal, TETHER_NAMES.claude);
const render = (q: string, canOpen = true) => {
  const g = menuGroups(menu, q);
  return renderToStaticMarkup(<CommandMenu items={g.items} starts={g.starts} active={g.active} onPick={() => {}} harness="Claude Code" canOpen={canOpen} />);
};
const heads = (html: string) => [...html.matchAll(/class="t-command-head"[^>]*>([^<]+)</g)].map((m) => m[1]);

test("sections with small headers, in order: Tether, the harness's, skills, custom commands", () => {
  expect(heads(render(""))).toEqual(["Tether", "Claude Code", "Skills", "Custom commands"]);
  // A search keeps only the sections it finds anything in.
  expect(heads(render("co"))).toEqual(["Tether", "Claude Code", "Skills"]);
  // One section: no header, and a skill still says so.
  const one = renderToStaticMarkup(<CommandMenu items={[harness[1]!]} starts={[{ group: "skill", at: 0 }]} active={0} onPick={() => {}} />);
  expect(heads(one)).toEqual([]);
  expect(one).toContain(">Skill<");
});

test("the terminal's own are greyed and say what picking does: opens the terminal (C), needs the terminal (D)", () => {
  const html = render("");
  expect(html).toMatch(/id="t-command-doctor"[^>]*class="t-command t-command-term"/);
  expect(html).not.toMatch(/id="t-command-doctor"[^>]*aria-disabled/);
  expect(html).toMatch(/id="t-command-config"[^>]*aria-disabled="true"[^>]*class="t-command t-command-term"/);
  expect(html).toMatch(/\/doctor<\/span><span class="t-command-kind t-command-note">opens the terminal</);
  expect(html).toMatch(/\/config<\/span><span class="t-command-kind t-command-note">needs the terminal</);
  expect(html).not.toMatch(/id="t-command-compact"[^>]*aria-disabled/);
  // No terminal here (a side chat, an older runner): every one only needs it.
  expect(render("doc", false)).toContain("needs the terminal");
  expect(render("doc", false)).not.toContain("opens the terminal");
  expect(terminalNote({ name: "x", description: "", terminal: "opens" }, true)).toBe("opens the terminal");
  // One Tether types into the box (never pressing Enter) says so.
  expect(terminalNote({ name: "x", description: "", terminal: "opens", typed: true }, true)).toBe("opens the terminal, typed for you to run");
  expect(terminalNote({ name: "x", description: "" }, true)).toBeUndefined();
});

test("the active entry is the best match, wherever its section is; ids stay what the box points at", () => {
  const html = render("doctor");
  expect(html).toMatch(/id="t-command-doctor"[^>]*aria-selected="true"/);
});
