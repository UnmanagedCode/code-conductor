---
name: scripting
description: "Use when cc tool results need filtering or aggregating before you read them, when later calls depend on earlier results, or when many similar tasks can go to workers whose answers you need together: with run_code, script the calls and return only the digest."
---

# Scripting cc

Write a `run_code` program for:
- aggregating: `project_status` of every project, `describe_session` of every live worker — many full results, of which you need only the digest;
- chaining: list, filter, then read or act on only what passed (diff only the worktrees that are ahead), with a follow-up call only where a result calls for one;
- fanning out: many similar tasks for workers, whose answers you need together (see Fan-out).

A few small, independent reads need no program: make them as parallel tool calls.

In a session whose project is on another System, a file path a plugin returns (a screenshot, say) is on cc's machine, where your Read and Bash do not reach. Copy the file with `system_transfer`: `from` is `{ system: 'local', path }`, `to` is a path on your project's `system` and `remoteId`, which `list_projects` names.

```js
const out = [];
for (const { name } of (await cc.list_projects()).projects) {
  let s;
  try {
    s = await cc.project_status({ project: name, logLimit: 0 });
  } catch (e) {
    if (e.status !== 200) throw e;
    out.push(`${name}: refused ${e.code}`);
    continue;
  }
  if (!s.dirty) out.push(`${name}: ${s.gitRefusal ?? (s.isGitRepo === false ? 'not a git repo' : 'git status failed')}`);
  else out.push(`${name}: ${s.dirty.length ? s.dirty.length + ' dirty' : 'clean'}`);
}
return out;
```

A worktree from `list_projects` is `worktrees[i].worktreeName`, passed as `worktree`; the main checkout takes no `worktree`.

## Fan-out

`cc.agent(prompt, opts)` runs a worker to its final message inside your program. It needs `background: true`; one message then brings you the aggregate.

- **Several steps per item:** `cc.pipeline`, because no item waits for the slowest one. Use two `cc.parallel` steps only when the second needs all results of the first.
- **Slots:** both return one per item, in order: `{ok: true, value}` or `{ok: false, error}`. A failed slot is not null: filter on `ok`, not with `filter(Boolean)`. Report the failed ones with `error.output`, the agent's last text, which usually says why.
- **Answers your program reads** need a `schema`; the value is then the object it describes.
- **Each agent takes its own `model`**; without one it runs on the default tier.
- **Agents share a checkout** unless given a worktree: one that edits gets `createWorktree: true`. The worktree outlives the program, so land or delete it afterwards.

```js
const { projects } = await cc.list_projects();
const PROBLEMS = {
  type: 'object', additionalProperties: false, required: ['problems'],
  properties: { problems: { type: 'array', items: { type: 'string' } } },
};
const slots = await cc.pipeline(projects,
  ({ name }) => cc.agent('Read README.md and list the setup steps that no longer match the repository. Change nothing.',
    { project: name, label: `check ${name}`, model: 'fast', schema: PROBLEMS }),
  ({ problems }, { name }) => (problems.length === 0 ? { problems } : cc.agent(
    `Check each claim against the repository and return only those that hold. Change nothing.\n${problems.join('\n')}`,
    { project: name, label: `verify ${name}`, model: 'balanced', schema: PROBLEMS })),
);
return {
  done: slots.flatMap((s, i) => (s.ok ? [{ project: projects[i].name, ...s.value }] : [])),
  failed: slots.flatMap((s, i) => (s.ok ? [] : [{ project: projects[i].name, code: s.error.code, message: s.error.message, output: s.error.output }])),
};
```
