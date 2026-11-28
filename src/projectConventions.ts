// Project conventions — a catalog of named sections a project selects at
// creation, composed into (and regenerated in) its own CONVENTIONS.md.
//
// Seeds are read-only (builtin: true); their bodies live in committed `.md`
// fragments under conventions/project/<slug>.md. Custom conventions
// (builtin: false) are persisted at <orchStoreRoot>/conventions/project.json
// and, in this scope only, may carry a one-time scaffold directive beside (or
// instead of) their body, as a plugin's convention may.
// Both the catalog and the compose/CRUD logic are provided by the shared
// fragment-catalog helper, which is also used by the conductor conventions
// (src/conductorConventions.ts) and the workspace conventions
// (src/workspaceConventions.ts).

import path from 'node:path';
import { orchStoreRoot } from './projects.ts';
import { createFragmentCatalog, type ExtraEntry } from './fragmentCatalog.ts';
import { conventionsDir } from './conventionsDir.ts';
import { httpError } from './httpError.ts';

// Seed metadata (bodies in conventions/project/<slug>.md).
export const SEED_PROJECT_CONVENTIONS: Array<{ slug: string; name: string; description: string }> = [
  { slug: 'design-guidelines', name: 'Design guidelines',
    description: 'YAGNI; no god-modules; single source of truth; thin bootstrap; shared service layer' },
  { slug: 'testing-guidelines', name: 'Testing guidelines',
    description: 'Prefer automated tests over manual checklists; deterministic; isolated; fake external deps; assert contracts, not incidental presentation' },
  { slug: 'documentation-guidelines', name: 'Documentation guidelines',
    description: 'Layered docs (README + docs/features/protocol/architecture); update the most-specific file(s) when behavior changes' },
  { slug: 'migration-guidelines', name: 'Migration guidelines',
    description: 'One-shot startup migrations, not read-time compat shims; no legacy aliases or dual-shape parsing; unstable APIs owe no back-compat' },
];

// Plugin-contributed convention fragments join the catalog through this
// provider. It is injected after construction (server.ts wires it to the
// plugin host) because the host is a runtime singleton, not importable here
// without a cycle. Default is a no-op so tests/imports without plugins work.
let pluginConventionsProvider: () => Promise<ExtraEntry[]> = async () => [];
export function setPluginConventionsProvider(fn: (() => Promise<ExtraEntry[]>) | null | undefined): void { pluginConventionsProvider = fn ?? (async () => []); }

const catalog = createFragmentCatalog({
  seeds: SEED_PROJECT_CONVENTIONS,
  seedDir: () => conventionsDir('project'),
  skillParts: true,
  scaffolds: true,
  storeFile: () => path.join(orchStoreRoot(), 'conventions', 'project.json'),
  noun: 'convention',
  extraProvider: () => pluginConventionsProvider(),
});

// Merged catalog: SEED_PROJECT_CONVENTIONS (builtin:true) + custom conventions (builtin:false).
// Each entry: { slug, name, description, body, builtin }.
export const getCatalog = catalog.getCatalog;
export const validateSlug = catalog.validateSlug;
export const addCustomConvention = catalog.addCustom;
export const updateCustomConvention = catalog.updateCustom;
export const deleteCustomConvention = catalog.deleteCustom;

// Resolves an array of slugs against the catalog and returns the markdown block
// composeProjectConventionsDoc places under `# Project conventions`. Unknown
// slugs produce a 400 error. Slugs whose convention carries only a scaffold
// facet (no fragment body) contribute nothing. Empty array → '' (no block).
export const composeProjectConventionsBlock = catalog.compose;

// The same composition, returning the catalog's `degraded` flag alongside the
// text off the SAME read (card 2026-0277's `composeWithMeta`). The create path
// takes this one because degradedness is a property of the document it is about
// to commit. `buildMarker` records EXACTLY the slugs of the selection it was passed — the defect
// is upstream of the marker, not in it: a degrade omits catalog entries, so the
// listing never offers the slug, and `create_project` refuses one outside the
// catalog (400), so the marker can never come to name it. No later
// regeneration adds it back (card 2026-0282).
export const composeProjectConventionsBlockWithMeta = catalog.composeWithMeta;

// Resolves selected slugs against the catalog and composes the one-time setup
// directives of those that carry a scaffold facet into a single orchestrator-
// guidance block that `create_project` RETURNS (never persisted), for the
// conductor to fold into its first worker brief. Slugs are resolved in
// selection order; unknown slug → 400; a slug without a scaffold facet is
// skipped. No scaffold facets among the selection → '' (no scaffold).
// `adopted` words the framing for an existing directory, so a worker is not
// told a codebase it is about to work in was just created.
export async function composeProjectScaffold(projectName: string, slugs: string[], { adopted = false }: { adopted?: boolean } = {}): Promise<string> {
  if (!Array.isArray(slugs) || slugs.length === 0) return '';
  const entries = await getCatalog();
  const bySlug = new Map(entries.map(e => [e.slug, e]));
  const steps: string[] = [];
  for (const slug of slugs) {
    const entry = bySlug.get(slug);
    if (!entry) {
      throw httpError(400, `unknown convention slug '${slug}'`);
    }
    if (entry.scaffold) steps.push(entry.scaffold);
  }
  if (steps.length === 0) return '';
  const numbered = steps.map((t, i) => `${i + 1}) ${t}`).join('\n\n');
  const how = adopted ? 'adopted (an existing directory)' : 'created';
  return `Project "${projectName}" was ${how} with these scaffolding steps. Complete them first, before other work:\n\n${numbered}`;
}

