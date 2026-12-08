# OpenCode acceptance

OpenCode sessions through `opencode` (SPEC §6 **OpenCode**; probe notes in
`docs/notes/opencode-probe.md`). The automated part drives the real `opencode serve` through
Tether's own session core and terminal control, with the model on a local fake provider
(`scripts/fake-chat.ts`), so it needs no key and touches none of your OpenCode config or data:

```sh
bun scripts/opencode-accept.ts
```

It covers the checks marked *(script)*; last run green on opencode 1.19.6. The rest are in the UI,
on a phone too, with your own OpenCode config.

## Discovery (no process)

- [ ] Sessions started in `opencode` itself are listed under their folder, newest first, with their
  titles and transcripts: prompts, thinking, replies, tool cards (command, file read, written,
  edited, search, todo), a subagent's card linked to its session. Nothing starts `opencode` for it.
- [ ] *(script)* A session's stored transcript has the same message ids as the live one.
- [ ] A session still running in OpenCode's own TUI updates in Tether as it goes (watched store).

## Live sessions

- [ ] *(script)* New session → OpenCode: the model list is OpenCode's providers (Default first, as
  your config picks), with efforts where a model has variants.
- [ ] *(script)* Ask first: a command waits for Approve, then runs; the card shows it done. The
  header shows "OpenCode config" and the context.
- [ ] *(script)* Bypass permissions runs commands without asking; a model picked in Tether goes with
  the next turn.
- [ ] *(script)* Deny (no reason) refuses the command and ends the turn. Deny with a reason: the
  agent reads it and goes on.
- [ ] *(script)* A message sent while it works joins the running turn (steer).
- [ ] *(script)* Stop ends the turn, with no error shown.
- [ ] A question from the agent (its `question` tool) shows its options; the answer reaches it.
- [ ] Plan mode: OpenCode's plan agent, no edits. Accept edits: edits without asking, commands ask.
- [ ] The `/` menu lists OpenCode's commands and skills; `/review` runs as OpenCode's command.
- [ ] A provider error (bad key in your config, rate limit) shows as the turn's error.

## Terminal (shared)

- [ ] *(script)* The OpenCode entry in the Terminal panel runs `opencode attach` on the session's
  server: the TUI shows the session beside Tether.
- [ ] *(script)* A prompt typed in the TUI shows in Tether's transcript; Tether can send while the
  TUI is attached.
- [ ] *(script)* Back to Tether quits the TUI; the server, and any turn on it, goes on.
- [ ] An approval asked while the TUI is attached can be answered in either; answered in one, it
  closes in the other.
- [ ] The server's password isn't on any command line (`ps`), nor in tmux's environment.

## Runner restart

- [ ] *(script)* The server outlives the runner; a turn running across the restart goes on, and the
  runner rejoins the same server and watches the turn to its end.
- [ ] Restarting the runner with a different Tether tool server replaces the shared server only
  once nothing runs on it.

## Modules

`bun scripts/opencode-modules-accept.ts` (same throwaway setup) covers the *(script)* checks here;
last run green on opencode 1.19.6.

- [ ] *(script)* Tether's tools: a `tether_*` call reaches the runner naming its own session (the
  plugin's, not the model's), unasked; each prompt carries the instructions.
- [ ] *(script)* A subagent opens as its own session from its call's card, its transcript live;
  a message to it while it runs joins its turn; Stop ends just it ("Task cancelled") and the main
  turn goes on.
- [ ] *(script)* Fork from a reply keeps the conversation up to it, titled; the original is
  untouched. A whole fork too.
- [ ] *(script)* A side chat offers the model only reading tools, and writes nothing.
- [ ] *(script)* The one-shot ask (commit message) answers and leaves no session behind.
- [ ] Move a Claude session into OpenCode: it reads the moved history without asking and replies
  "Ready."; move an OpenCode session out: its compaction summaries come along.
- [ ] Settings → Usage counts OpenCode's tokens by model.
- [ ] `tether_start` with harness `opencode` starts one; `tether_models opencode` lists its models.

## Keys (Tether-managed sources)

`bun scripts/opencode-keys-accept.ts` runs a real runner (throwaway config) over a fake relay, with
OpenAI, Azure (Responses and Chat Completions) and Anthropic faked by `scripts/fake-upstreams.ts`
over HTTPS and fake key strings; it covers the *(script)* checks. Last run green on opencode 1.19.6.

- [ ] *(script)* New session → OpenCode offers OpenCode config, the OpenAI and Anthropic keys and
  Azure once they're set.
- [ ] *(script)* On each of OpenAI, Anthropic, Azure Responses and Azure Chat: a turn with a tool
  call runs through Tether's gateway; the upstream gets the real key and only it; the header shows
  the source (confirmed on the host's `/config/providers`); Azure's deployment is pinned; the
  Anthropic turn's cost shows.
- [ ] *(script)* The agent's shell sees no key, no server password and no TETHER_* variable.
- [ ] *(script)* Azure answering with an Anthropic model (the block on): refused, nothing of the
  answer reaches OpenCode, and it isn't retried.
- [ ] *(script)* Changing the source of an OpenAI session to Anthropic: its next message goes to a
  new session on Anthropic, with the history.
- [ ] *(script)* The Terminal on a key's session attaches to its host; no key on screen or on the
  command line.
- [ ] *(script)* No key in any OpenCode process's environment or command line, nor in any config,
  database, log or file of the hosts and of OpenCode's own folders.
- [ ] Bedrock: a model row marked OpenCode in Settings → Bedrock; a session on it runs through
  Bedrock's OpenAI-compatible endpoint, under the daily spend guard. (Not scripted: needs AWS.)
- [ ] Rotating a key (or picking another Azure deployment) restarts the idle host on the next
  message; a running turn finishes on the old one first.
- [ ] A fallback chain with OpenCode steps (OpenCode config → Anthropic key) switches on a limit.
- [ ] Settings → Credentials shows OpenCode's own providers and that the keys above serve it.
- [ ] Settings → Usage counts a key session's tokens as key (or provider) usage.
