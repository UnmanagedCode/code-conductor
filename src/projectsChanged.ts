// The server side of the `projects` hint for what cc changes itself: the
// project records, the workspace registry, the worktree records, a System's
// provider command, and the git refs cc moves. Each calls
// `markProjectsChanged()` once its change has landed, naming the project whose
// measured facts it made obsolete; an operation that makes several runs inside
// `projectsOperation()`, which turns them into ONE signal when the outermost
// operation ends. A refusal or no-op that changed nothing signals nothing; a
// refusal after a change landed signals once. src/wsHub.ts drops the named
// projects' cached facts and sends one `{t:'projects'}` frame to every client.
import { AsyncLocalStorage } from 'node:async_hooks';

type Scope = { changed: boolean; projects: Set<string> };
type Listener = (projects: ReadonlySet<string>) => void;

const scope = new AsyncLocalStorage<Scope>();
const listeners: Listener[] = [];

function signal(projects: ReadonlySet<string>): void {
  for (const fn of listeners) fn(projects);
}

/**
 * A change to the project list has landed. `project` is the one whose measured
 * facts (src/projectFacts.ts) no longer hold; leave it out for a change that
 * touches no project's tree, such as a workspace.
 */
export function markProjectsChanged(project?: string): void {
  const s = scope.getStore();
  if (!s) return signal(new Set(project === undefined ? [] : [project]));
  s.changed = true;
  if (project !== undefined) s.projects.add(project);
}

/**
 * Runs one operation of several writes. The outermost operation signals once
 * when it ends, if any write landed, whether it then returns or throws: a write
 * that landed before a throw is still a change. A nested operation joins the
 * outer one. A write started inside an operation must be awaited within it:
 * a detached (fire-and-forget) write's mark lands after the operation ended,
 * and is lost.
 */
export async function projectsOperation<T>(fn: () => Promise<T>): Promise<T> {
  if (scope.getStore()) return fn();
  const s: Scope = { changed: false, projects: new Set() };
  try {
    return await scope.run(s, fn);
  } finally {
    if (s.changed) signal(s.projects);
  }
}

/** Calls `fn` on every signal, with the projects whose facts no longer hold. */
export function onProjectsChanged(fn: Listener): void {
  listeners.push(fn);
}
