// An OpenCode plugin Tether's servers always load (daemon.ts): a subagent runs under its parent's
// Tether mode. OpenCode gives a `task` child only its parent's deny rules (probed on 1.19.6), so a
// child of an Ask first session would run commands unasked. Here, before the `task` tool runs
// (`tool.execute.before`), the child session is made with the parent's whole ruleset (its Tether
// mode, which then decides the child's calls: its asks come as the child's permission requests)
// plus what OpenCode itself denies a child (`todowrite`, nested `task`), and the call is pointed at
// it (`task_id`, which the tool resumes instead of making its own). A child the model names by
// `task_id` gets the ruleset added. Anything that fails throws, so the call fails rather than
// running a child without its mode. A session Tether never set a mode on is left to OpenCode.
// Plain JavaScript with no imports: OpenCode loads it as it is. Only the plugin is exported
// (OpenCode calls every export as one).

const MARK = "tether-mode";

/** The child's rules: the parent's (its Tether mode last), then OpenCode's own for a subagent. */
function childRules(parent) {
  return [...parent, { permission: "todowrite", pattern: "*", action: "deny" }, { permission: "task", pattern: "*", action: "deny" }];
}

const data = (r, what) => {
  if (!r || r.error || !r.data) throw new Error(`Tether couldn't ${what}: ${JSON.stringify(r?.error ?? "no answer").slice(0, 200)}`);
  return r.data;
};

export const TetherModes = async ({ client, directory }) => ({
  "tool.execute.before": async (input, output) => {
    if (input?.tool !== "task" || !output?.args || typeof output.args !== "object") return;
    const parent = data(await client.session.get({ path: { id: input.sessionID }, query: { directory } }), "read the session starting a subagent");
    const rules = Array.isArray(parent.permission) ? parent.permission : [];
    if (!rules.some((r) => r?.permission === MARK)) return;
    const args = output.args;
    if (typeof args.task_id === "string" && args.task_id) {
      const child = data(await client.session.get({ path: { id: args.task_id }, query: { directory } }), "read the subagent");
      if (child.parentID !== input.sessionID) throw new Error("That subagent isn't this session's.");
      data(await client.session.update({ path: { id: args.task_id }, query: { directory }, body: { permission: childRules(rules) } }), "give the subagent this session's permissions");
      return;
    }
    const agent = typeof args.subagent_type === "string" ? args.subagent_type : "general";
    const made = data(
      await client.session.create({
        query: { directory },
        body: { parentID: input.sessionID, title: `${typeof args.description === "string" ? args.description : "Subagent"} (@${agent} subagent)`, agent, permission: childRules(rules) },
      }),
      "make the subagent's session with this session's permissions",
    );
    if (typeof made.id !== "string") throw new Error("Tether couldn't make the subagent's session.");
    args.task_id = made.id;
  },
});
