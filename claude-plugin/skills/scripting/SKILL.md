---
name: scripting
description: "Use when cc tool results need filtering or aggregating before you read them, or later calls depend on earlier results: with run_code, script the calls and return only the digest."
---

# Scripting cc

Two shapes call for a `run_code` program:
- aggregating: `project_status` of every project, `describe_session` of every live worker — many full results, of which you need only the digest;
- chaining: list, filter, then read or act on only what passed (diff only the worktrees that are ahead), with a follow-up call only where a result calls for one.

A few small, independent reads need no program: make them as parallel tool calls.

A program that will run for minutes takes `background: true`: a foreground call holds your turn, and every message to you waits until it returns.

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
