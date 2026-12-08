// An OpenCode plugin Tether's servers always load (daemon.ts): a subagent runs under its parent's
// Tether mode. OpenCode gives a `task` child only its parent's deny rules (probed on 1.19.6), so a
// child of an Ask first session would run commands unasked. Here, before the `task` tool runs
// (`tool.execute.before`), the child session is made with the parent's mode in force plus what
// OpenCode itself denies a child (childRules.js), and the call is pointed at it (`task_id`, which
// the tool resumes instead of making its own). A child the model names by `task_id` gets the mode
// added when it doesn't already end in it. Anything that fails throws, so the call fails rather
// than running a child without its mode. A session Tether never set a mode on is left to OpenCode.
// Only the plugin is exported (OpenCode calls every export as one). The driver checks each new
// child carries the mode, so a server without this plugin fails closed too (driver.ts).

import { childRules, lastMode, MARK } from "./childRules.js";

const data = (r, what) => {
  if (!r || r.error || !r.data) throw new Error(`Tether couldn't ${what}: ${JSON.stringify(r?.error ?? "no answer").slice(0, 200)}`);
  return r.data;
};

const markOf = (rules) => lastMode(rules)[0]?.permission === MARK ? lastMode(rules)[0].pattern : undefined;

export const TetherModes = async ({ client, directory }) => ({
  "tool.execute.before": async (input, output) => {
    if (input?.tool !== "task" || !output?.args || typeof output.args !== "object") return;
    const parent = data(await client.session.get({ path: { id: input.sessionID }, query: { directory } }), "read the session starting a subagent");
    const rules = Array.isArray(parent.permission) ? parent.permission : [];
    const mark = markOf(rules);
    if (!mark) return;
    const args = output.args;
    if (typeof args.task_id === "string" && args.task_id) {
      const child = data(await client.session.get({ path: { id: args.task_id }, query: { directory } }), "read the subagent");
      if (child.parentID !== input.sessionID) throw new Error("That subagent isn't this session's.");
      // Already in this mode: nothing to add (rules only ever append).
      if (markOf(child.permission) === mark) return;
      data(await client.session.update({ path: { id: args.task_id }, query: { directory }, body: { permission: childRules(rules) } }), "give the subagent this session's permissions");
      return;
    }
    const agent = typeof args.subagent_type === "string" ? args.subagent_type : "general";
    // An agent that isn't there: refused here, before a session is made for it.
    const agents = data(await client.app.agents({ query: { directory } }), "list OpenCode's agents");
    if (!Array.isArray(agents) || !agents.some((a) => a?.name === agent && a?.mode !== "primary")) throw new Error(`Unknown agent type: ${agent} is not a valid agent type`);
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
