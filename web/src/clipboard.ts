// The clipboard, whichever way this page can: the Clipboard API on a secure page, else the browser's
// own copy command (plain http, as a dev stack or an SSH host's page can be).

/** To the clipboard (the selection isn't touched). True when it surely got there. */
export async function copyText(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard?.writeText)
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => copyByCommand(text),
    );
  return copyByCommand(text);
}

/** Copies through the browser's own copy command (plain http, no Clipboard API). */
export function copyByCommand(text: string): boolean {
  // Answering the copy event keeps focus where it is: in a terminal, moving it would send tmux focus reports.
  let answered = false;
  const answer = (e: ClipboardEvent) => {
    e.clipboardData?.setData("text/plain", text);
    e.preventDefault();
    e.stopImmediatePropagation();
    answered = true;
  };
  document.addEventListener("copy", answer, true);
  try {
    document.execCommand("copy");
  } catch {}
  document.removeEventListener("copy", answer, true);
  if (answered) return true;
  // Some browsers fire no copy event without a selection: a hidden text box then.
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {}
  ta.remove();
  return ok;
}
