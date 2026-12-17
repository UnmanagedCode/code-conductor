import { headSha } from './supervisor.ts';
import type { Platform } from '../platform/index.ts';
import type { ExitRecord } from './store.ts';
import { claudePluginPaths, type PluginManifest, type ManifestSource } from './manifest.ts';

// The warning an enabled dynamic-tools plugin carries while cc holds no
// reported set for it and no start is under way to learn one.
export const TOOLS_PENDING_WARNING = 'mcp tools are reported by the backend and none have been received yet — start the backend to list them';

// The PluginRow view-model: the projection GET /api/plugins serializes verbatim
// and web/src/features/settings/PluginsSection.tsx + the app switcher
// (web/src/features/views/plugins.ts) read field by field.
//
// A pure projection — it writes nothing and closes over nothing, so every input
// is passed in and no shared mutable state crosses the boundary. The registry
// gathers those inputs (it owns discovery, the runtime state map and the
// active-version resolution that self-heals a dead worktree pin) and calls this.
//
// The field set is pinned by tests/plugins-row-shape.test.mjs.

export interface PluginRow {
  id: string | null;
  name: string;
  project: string;
  // The System the plugin's project lives on, and the named codes for the
  // capabilities that stay LOCAL-ONLY when that is not `local`. Empty on a local
  // plugin. The UI reads it to HIDE the affordance rather than offer a control
  // that would refuse — see PLUGIN_BACKEND_LOCAL_ONLY in registry.ts's doStart
  // and PLUGIN_DIR_LOCAL_ONLY in contributions.ts's claudePluginDirs.
  system: string;
  localOnly: string[];
  version: string | null;
  state: string;
  enabled: boolean;
  autoStart: boolean;
  activeVersion: ManifestSource;
  manifestSource: ManifestSource;
  hasBackend: boolean;
  hasFrontend: boolean;
  navLabel: string | null;
  frontendPath: string | null;
  frontendKeepAlive: boolean;
  icon: string | null;
  category: string | null;
  hasMcp: boolean;
  conventions: Array<{ slug: string; name: string; description: string; hasScaffold: boolean }>;
  roles: Array<{ slug: string; name: string }>;
  // Namespaced ids only: a playbook's name lives in its unparsed body.
  playbooks: Array<{ slug: string }>;
  menuItems: Array<{ label: string; scope: 'project' | 'worktree'; path: string }>;
  port: number | null;
  pid: number | null;
  startedAt: string | null;
  gitHead: string | null;
  stale: boolean;
  errors: string[];
  // Non-fatal manifest findings of an `ok` entry (an unknown icon name); [] otherwise.
  warnings: string[];
  crashTail: string | null;
  // How the backend's recent runs ended, newest first (src/plugins/store.ts ExitRecord).
  exits: ExitRecord[];
}

export interface PluginRowInput {
  // The discovered entry, narrowed to what the projection reads.
  entry: {
    id: string | null;
    project: string;
    dir: string;
    system: string;
    manifest: PluginManifest | null;
    manifestSource?: ManifestSource;
    discoveryState: 'ok' | 'invalid' | 'incompatible' | 'conflict';
    errors: string[];
    warnings: string[];
  };
  // The persisted record, the in-memory runtime state and the runtime record —
  // null when the id is unknown to that owner (or absent entirely).
  reg: { enabled: boolean; autoStart: boolean } | null;
  runtime: { status: string; tail: string | null } | null;
  record: { port: number; pid: number; startedAt: string; gitHead: string | null } | null;
  exits: ExitRecord[];
  // Resolved (and, where needed, self-healed) by the caller.
  activeVersion: ManifestSource;
  // The checkout the plugin actually runs from — the worktree path for a
  // worktree-pinned plugin, else the discovered project dir.
  cwd: string;
  // The registry's platform, which reads the checkout's HEAD.
  platform: Platform;
  // Enabled, dynamic tools, no reported set cached, and not ready/starting.
  toolsPending: boolean;
}

export async function buildPluginRow({ entry, reg, runtime, record, exits, activeVersion, cwd, platform, toolsPending }: PluginRowInput): Promise<PluginRow> {
  const id = entry.id;
  const hasBackend = !!entry.manifest?.backend;
  let state: string;
  if (entry.discoveryState !== 'ok') state = entry.discoveryState;
  else if (!reg?.enabled) state = reg ? 'disabled' : 'discovered';
  // A backendless (conventions-only) plugin has no process lifecycle — it is
  // simply 'enabled', never 'stopped', so the UI shows no (broken) Start button.
  else if (!hasBackend) state = 'enabled';
  else state = runtime?.status ?? 'stopped';
  // Staleness: only worth a git spawn for a currently-running plugin — the
  // running child's code may have moved past the sha it was started at.
  let stale = false;
  if (state === 'ready' && record?.gitHead) {
    const currentHead = await headSha(cwd, platform);
    stale = !!currentHead && currentHead !== record.gitHead;
  }
  // One code per local-only capability the manifest actually declares, so a
  // plugin that declares both is told about both, and a conventions-only plugin
  // — which works anywhere, its fragments being text read through the System —
  // is told about neither.
  const localOnly: string[] = [];
  if (entry.system !== 'local') {
    if (hasBackend) localOnly.push('PLUGIN_BACKEND_LOCAL_ONLY');
    if (claudePluginPaths(entry.manifest ?? undefined).length > 0) localOnly.push('PLUGIN_DIR_LOCAL_ONLY');
    if (entry.manifest?.runCode) localOnly.push('RUN_CODE_LOCAL_ONLY');
  }
  return {
    id,
    name: entry.manifest?.name ?? entry.project,
    project: entry.project,
    system: entry.system,
    localOnly,
    version: entry.manifest?.version ?? null,
    state,
    enabled: reg?.enabled === true,
    autoStart: reg?.autoStart === true,
    activeVersion,
    manifestSource: entry.manifestSource ?? { type: 'main' },
    hasBackend,
    hasFrontend: !!entry.manifest?.frontend,
    navLabel: entry.manifest?.frontend?.navLabel ?? null,
    frontendPath: entry.manifest?.frontend?.path ?? null,
    frontendKeepAlive: entry.manifest?.frontend?.keepAlive ?? false,
    // Gated like `menuItems`: a conflict's losing manifest shares the winner's id and `enabled`.
    icon: entry.discoveryState === 'ok' ? entry.manifest?.frontend?.icon ?? null : null,
    category: entry.discoveryState === 'ok' ? entry.manifest?.frontend?.category ?? null : null,
    hasMcp: !!entry.manifest?.mcp,
    // Contribution metadata (slugs namespaced <plugin-id>/<slug>).
    // `hasScaffold` flags a convention whose pick triggers a one-time setup
    // directive (returned by create_project) in addition to any fragment.
    conventions: (entry.manifest?.conventions ?? []).map(g => ({ slug: `${id}/${g.slug}`, name: g.name, description: g.description, hasScaffold: !!g.scaffold })),
    roles: (entry.manifest?.roles ?? []).map(r => ({ slug: `${id}/${r.slug}`, name: r.name })),
    playbooks: (entry.manifest?.playbooks ?? []).map(p => ({ slug: `${id}/${p.slug}` })),
    // Only an `ok` entry contributes (the registry's contributingEntries() rule): a conflict's losing manifest shares the winner's id and so its `enabled`.
    menuItems: (entry.discoveryState === 'ok' ? entry.manifest?.menuItems ?? [] : []).map(({ label, scope, path }) => ({ label, scope, path })),
    port: record?.port ?? null,
    pid: record?.pid ?? null,
    startedAt: record?.startedAt ?? null,
    gitHead: record?.gitHead ?? null,
    stale,
    errors: entry.errors ?? [],
    warnings: entry.discoveryState === 'ok' ? [...entry.warnings, ...(toolsPending ? [TOOLS_PENDING_WARNING] : [])] : [],
    crashTail: runtime?.tail ?? null,
    exits,
  };
}
