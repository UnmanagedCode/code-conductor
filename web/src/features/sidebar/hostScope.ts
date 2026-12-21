// The host's Projects-lens scope (docs/embedding.md → Projects-lens host scope): a `projectsScope` message replaces
// the scope in effect, `null` clears it. The list, the reveal and the session search read it from state/embed.
import { onHostMessage } from '@/app/hostChannel';
import { setProjectsScope } from '@/state/embed';

/** Starts applying the host's `projectsScope` messages; returns the stop. */
export function startProjectsScopeHost(): () => void {
  return onHostMessage('projectsScope', ({ scope }) => setProjectsScope(scope));
}
