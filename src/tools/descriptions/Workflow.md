Execute a workflow script that orchestrates multiple subagents deterministically (loops, conditionals, fan-out) rather than model-driven.

Workflows run in the background: this tool returns immediately with a task ID, and a <task-notification> carrying the script's return value arrives when the workflow completes. Do not poll or sleep for it, and never fabricate the result before it arrives. TaskStop aborts the run.

ONLY call this tool when the user has explicitly opted into multi-agent orchestration — they asked for a workflow or multi-agent orchestration in their own words ("use a workflow", "fan out agents"), or invoked a skill whose instructions call this tool. Workflows can spawn many subagents and cost real money. For any other task, even one that would benefit from parallelism, describe what a workflow could do and ask first.

`maxCostUsd` caps the run's priced spend in USD, estimated from the Agent SDK's reported cost, and is checked after each subagent or decide() call. Crossing it interrupts the subagents still running and fails the run with `Workflow budget exceeded: $X of $Y`; the journal records a `budget` line. The cap is never enforced as a hard stop when some spend in the run is unpriced: the reported total is then a lower bound, so the run logs a budget warning instead and continues.

`tools` is the allowlist of built-in tools the script itself may call: `await tools.call('Read', { file_path })`, or the shorthand `await tools.Read({ file_path })` for a listed name, with `tools.list()` and `tools.describe(name)` for discovery. Omit it for none — the script then has no `tools` global. Only the listed names are callable, and an unknown name fails the launch. Calls follow the invoking turn's permission rules; a call that would need approval fails instead of prompting, so add an allow rule or call the tool directly. Subagents are separate: `allowedTools` still governs what they may use.

Scripts are plain JavaScript and must begin with `export const meta = {...}`, a pure literal (no variables, calls, or interpolation). Pass the work list via `args`. Prefer `pipeline()` so each item moves to its next stage as soon as it is ready; `agent()` resolves to `null` on failure, so guard and filter:

  export const meta = {
    name: 'review-files',
    description: 'Review each file for bugs, verify each finding',
    phases: [{ title: 'Review' }, { title: 'Verify' }],
  }
  const findings = {type: 'object', properties: {bugs: {type: 'array', items: {type: 'string'}}}, required: ['bugs']}
  const verdict = {type: 'object', properties: {real: {type: 'boolean'}}, required: ['real']}
  const results = await pipeline(
    args.files,
    f => agent(`Review ${f} for bugs.`, { phase: 'Review', schema: findings }),
    (review, f) => parallel((review?.bugs ?? []).map(bug => () =>
      agent(`Is this a real bug in ${f}? ${bug}`, { phase: 'Verify', schema: verdict })
        .then(v => v?.real ? { file: f, bug } : null))),
  )
  return results.filter(Boolean).flat().filter(Boolean)

Before authoring a script, load the `workflow-authoring` skill — the script API, pipeline-vs-barrier rules, quality patterns, worked examples, and how to diagnose a run.
