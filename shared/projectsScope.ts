// The Projects-lens host scope (docs/embedding.md → Projects-lens host scope): which System, target and folders a
// host's window works on, and the rule that decides whether a project belongs to it. DOM-free; the URL option and the
// `projectsScope` host message both validate through `parseProjectsScope`.

export interface ProjectsScope {
  /** A System registry id; `local` is cc's own machine. */
  system: string;
  /** The target on that System: null is the provider's default (and always `local`). */
  remoteId: string | null;
  /** Absolute paths in cc's terms; empty scopes by System and target alone. */
  paths: readonly string[];
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** The scope in `v` when it is well-formed (unknown fields dropped), else null. `remoteId` must be present, as null or a non-empty string. */
export function parseProjectsScope(v: unknown): ProjectsScope | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (!nonEmpty(o.system)) return null;
  if (!Object.hasOwn(o, 'remoteId') || !(o.remoteId === null || nonEmpty(o.remoteId))) return null;
  if (!Array.isArray(o.paths) || !o.paths.every(nonEmpty)) return null;
  return { system: o.system, remoteId: o.remoteId, paths: [...o.paths] };
}

const segmentsOf = (p: string): string[] => p.split(/[\\/]+/).filter(Boolean);

/** Whether `outer` is a prefix of `inner`, segment by segment (equal lists included). */
const within = (inner: string[], outer: string[]): boolean => outer.length <= inner.length && outer.every((s, i) => s === inner[i]);

/**
 * Whether `project` belongs to `scope`: the same System and target, and (when the scope names paths) one of the project's
 * places (its path and its worktrees' paths) equal to, under or above one of them, by whole segments.
 */
export function projectInScope(
  project: { system: string; remoteId: string | null; path: string },
  worktreePaths: readonly string[],
  scope: ProjectsScope,
): boolean {
  if (project.system !== scope.system || project.remoteId !== scope.remoteId) return false;
  if (scope.paths.length === 0) return true;
  const places = [project.path, ...worktreePaths].filter((p) => p !== '').map(segmentsOf);
  const wanted = scope.paths.map(segmentsOf);
  return places.some((place) => wanted.some((w) => within(place, w) || within(w, place)));
}
