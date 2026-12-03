# Antigravity acceptance

Antigravity sessions through `agy` (SPEC §6 **Antigravity**). The automated part drives the real `agy`
through Tether's own session core and terminal control:

```sh
cd ~/some-folder && agy   # once, to trust the folder (answer Yes), then quit with two Ctrl-Cs
bun scripts/antigravity-accept.ts ~/some-folder
```

It covers the checks marked *(script)*. The rest are in the UI, on a phone too.

## Sessions

- [ ] *(script)* New session → Antigravity, Gemini 3.8 Flash, Low: the first message asks before writing a
  file; Approve writes it. The header shows the model, Low, "Google AI Pro" and the context.
- [ ] *(script)* The title is Antigravity's own after the first turn, in the header and the sidebar.
- [ ] *(script)* A message sent while it works queues, and goes after the turn. There is no "steer".
- [ ] *(script)* Stop ends a running turn; an open request closes.
- [ ] Deny (no reason) stops the turn; "Deny with reason" isn't offered.
- [ ] Model, effort and mode changed between turns apply to the next turn. Plan mode plans without editing.
- [ ] Sessions started in `agy` itself are listed under their folder, with their transcripts (tool cards:
  command, diff, file written), and can be continued from Tether.
- [ ] The `/` menu lists Antigravity's commands and skills; `/compact` runs.
- [ ] Reload mid-turn: the turn streams on. Restart the runner mid-turn: the turn is marked cut off, and a
  new message continues the conversation.

## Terminal

- [ ] *(script)* The Antigravity entry in the Terminal panel hands the session to `agy --conversation`; a
  turn typed there shows in the read-only transcript; Back to Tether quits it, and Tether drives again.
- [ ] A permission prompt in the TUI, or the folder-trust question in a new folder, shows Needs you; it
  clears once the TUI's prompt is back.
- [ ] Back to Tether while the TUI asks, or with text typed: it still quits.

## Subagents, plans, fork, side chats, move, Tether's tools

`bun scripts/antigravity-modules-accept.ts` runs the real runner (every module) behind a stand-in
relay and checks the items marked *(script)*; `--only subagent,plan,fork,side,move,peers` picks some.
The move spends one Claude Haiku turn.

- [ ] *(script)* A subagent the agent starts shows as a child session (in the sidebar and the session
  header), titled by its role, with its prompt and its own turns; the parent's call links to it (task
  card with readable summary: role/TypeName and prompt, and Open link with live child status). Its
  report reaches the parent, which goes on by itself (shown as working, then idle).
- [ ] *(script)* A subagent's approval request asks in its session (and the parent's), marked with its
  name; approving it lets it go on.
- [ ] *(script)* Stop on a running subagent stops it, and a command it runs.
- [ ] *(script)* Bypass permissions: nothing asks, the subagents' requests included; questions still
  come to you; a side chat stays read-only.
- [ ] A message to a running subagent is passed on by the main agent (`send_message`): "Sent via the
  main agent", then delivered.
- [ ] A stored session's subagents (started through Tether) are listed and open with their transcripts.
- [ ] *(script)* Plan mode: the plan opens for review; Approve leaves plan mode and the agent carries it
  out. Send feedback keeps it planning.
- [ ] *(script)* Fork (session menu) takes the whole session, says where it came from, and continues
  knowing it; the original is unchanged. No reply offers Fork from here.
- [ ] *(script)* Side chat: answers from the conversation, in the default mode; a write is refused
  without asking anyone; Bring back puts its summary in the box. With an Always-allow rule in
  `~/.gemini/antigravity-cli/settings.json`, it's refused with that reason.
- [ ] *(script)* Move to Claude Code and back: the context route, and the moved session reads its
  history file without asking.
- [ ] *(script)* Tether's tools: `tether_sessions` runs without asking and draws as a peer card. A
  `tether_send` to another session lands in its queue.
