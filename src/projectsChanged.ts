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

type Scope = { changed: boolean; projects: Set<string>; reregistered: Set<string> };
type Listener = (projects: ReadonlySet<string>, reregistered: ReadonlySet<string>) => void;

const scope = new AsyncLocalStorage<Scope>();
const listeners: Listener[] = [];

const emptyScope = (): Scope => ({ changed: false, projects: new Set(), reregistered: new Set() });

function signal({ projects, reregistered }: Scope): void {
  for (const fn of listeners) fn(projects, reregistered);
}

/**
 * A change to the project list has landed. `project` is the one whose measured
 * facts (src/projectFacts.ts) no longer hold; leave it out for a change that
 * touches no project's tree, such as a workspace. `reregistered` says its
 * registration was written or removed, so the name may stand for another tree.
 */
export function markProjectsChanged(project?: string, { reregistered = false }: { reregistered?: boolean } = {}): void {
  const outer = scope.getStore();
  const s = outer ?? emptyScope();
  s.changed = true;
  if (project !== undefined) s.projects.add(project);
  if (project !== undefined && reregistered) s.reregistered.add(project);
  if (!outer) signal(s);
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
  const s = emptyScope();
  try {
    return await scope.run(s, fn);
  } finally {
    if (s.changed) signal(s);
  }
}

/** Calls `fn` on every signal, with the projects whose facts no longer hold and those of them that were re-registered. */
export function onProjectsChanged(fn: Listener): void {
  listeners.push(fn);
}
