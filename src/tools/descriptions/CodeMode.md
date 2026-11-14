Run a short script that calls tools and returns only the results you need, instead of paying a model round trip per call.

The script is **plain JavaScript, not TypeScript**: no type annotations, no `import`, no JSX. It is an async function body, so `await` and `return` work at the top level.

Call a tool with `await tools.call("Read", { file_path })`; it resolves to the tool's text output and throws when the tool fails. `tools.list()` lists the tools a script may call and `tools.describe(name)` returns one descriptor. `console.log()`/`log()` output is captured, and `args` holds the value passed in `args` verbatim.

Scripts can only call tools that are already allowed. A call that would need approval fails with an error instead of prompting — an approval prompt cannot be raised from inside a running script — and a denied call fails too. Call those tools directly, or add an allow rule. The scope never includes subagents, user questions, Workflow or CodeMode itself, and one script's calls are capped at 200 (`maxToolCalls`). This is not a sandbox: the script runs with the CLI's own privileges, like Bash.

Returns `{ result, output }`. Like Bash, a script still running after a brief wait continues in the background and its result arrives as a task notification; `run_in_background: true` returns the task ID immediately. TaskStop aborts it. An invalid script (a syntax error, a permission failure, a thrown error) returns an error result instead of reaching the host.

Example:

    const texts = await Promise.all(args.paths.map((file_path) => tools.call("Read", { file_path })));
    return texts.map((text, i) => ({ path: args.paths[i], lines: text.split("\n").length }));
