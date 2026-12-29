// Curated catalog of selectable Claude model *versions*, grouped by family: the
// `claude` BACKEND's model list (the backend registry is separate, see
// MANAGED_BACKENDS below). Single source of truth: the API ships it to the
// frontend, and it is the allow-list for a `claude` binding's model id.
//
// `id` is the bare CLI model identifier. Every entry declares exactly ONE
// `contextWindow` (raw tokens), its native capacity, plus an optional
// `launchTag`, the suffix the CLI needs to get that capacity: one model, one
// capacity, no per-spawn window choice. Resolve a {backend, model} pair's
// capacity only through resolveContextWindowTokens() in appSettings.ts.
//
// A family name passed as a model (`opus`, ...) resolves to that family's
// `default`, independent of any tier binding (spawnInstance,
// src/mcp/handlers.ts).

export type FamilyName = 'fable' | 'opus' | 'sonnet' | 'haiku';
export type TierName = 'fast' | 'balanced' | 'powerful' | 'frontier';
export type RoleName = 'conductor' | 'reviewer' | 'planner';

export interface ModelVersion {
  id: string;
  label: string;
  contextWindow: number;
  launchTag?: string;
}

export interface ModelFamily {
  family: FamilyName;
  label: string;
  default: string;
  versions: readonly ModelVersion[];
}

export interface BackendRecord {
  id: string;
  label: string;
  template: string;
  env: readonly { key: string; value: string }[];
  managed: boolean;
}

export interface CapabilityTier {
  tier: TierName;
  label: string;
}

export interface Role {
  role: RoleName;
  label: string;
}

export interface BackendBinding {
  backend: string;
  model: string;
}

export interface TierBinding {
  kind: 'tier';
  tier: TierName;
}

export const MODEL_FAMILIES: readonly ModelFamily[] = [
  {
    family: 'fable',
    label: 'Fable',
    default: 'claude-fable-5-2',
    versions: [
      { id: 'claude-fable-5-2', label: 'Fable 5.2', contextWindow: 1_000_000 },
      { id: 'claude-fable-5-1', label: 'Fable 5.1', contextWindow: 1_000_000 },
      { id: 'claude-fable-5', label: 'Fable 5', contextWindow: 1_000_000 },
    ],
  },
  {
    family: 'opus',
    label: 'Opus',
    default: 'claude-opus-5-6',
    versions: [
      { id: 'claude-opus-5-6', label: 'Opus 5.6', contextWindow: 1_000_000 },
      { id: 'claude-opus-5-5', label: 'Opus 5.5', contextWindow: 1_000_000 },
      { id: 'claude-opus-5', label: 'Opus 5', contextWindow: 1_000_000 },
      { id: 'claude-opus-4-8', label: 'Opus 4.8', contextWindow: 1_000_000 },
      { id: 'claude-opus-4-7', label: 'Opus 4.7', contextWindow: 1_000_000 },
    ],
  },
  {
    family: 'sonnet',
    label: 'Sonnet',
    default: 'claude-sonnet-5-6',
    versions: [
      { id: 'claude-sonnet-5-6', label: 'Sonnet 5.6', contextWindow: 1_000_000 },
      { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', contextWindow: 1_000_000 },
      { id: 'claude-sonnet-5', label: 'Sonnet 5', contextWindow: 1_000_000 },
      // Sonnet 4.x is the only family with separate 200k/1M builds; its 1M
      // capacity is reachable only via the `[1m]` tag, so it always launches
      // tagged.
      { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', contextWindow: 1_000_000, launchTag: '[1m]' },
      { id: 'claude-sonnet-4-5', label: 'Sonnet 4.5', contextWindow: 1_000_000, launchTag: '[1m]' },
    ],
  },
  {
    family: 'haiku',
    label: 'Haiku',
    default: 'claude-haiku-5-5',
    versions: [
      { id: 'claude-haiku-5-5', label: 'Haiku 5.5', contextWindow: 1_000_000 },
      { id: 'claude-haiku-4-5', label: 'Haiku 4.5', contextWindow: 200_000 },
    ],
  },
];

// Convenience map of family → default version id. Built from MODEL_FAMILIES,
// which lists exactly the FamilyName keys, so the resulting record genuinely
// has all four.
export const DEFAULT_VERSIONS: Record<FamilyName, string> = Object.fromEntries(
  MODEL_FAMILIES.map(f => [f.family, f.default]),
) as Record<FamilyName, string>;

export function isKnownFamily(family: unknown): family is FamilyName {
  return MODEL_FAMILIES.some(f => f.family === family);
}

// A BACKEND is a launch recipe (docs/models.md → Backends). User rows are DATA
// (`models.backends`). These two are MANAGED: every field comes from here and
// not from the store (getBackends, appSettings.ts), so `ollama`'s template
// can't drift and `claude` can't be removed.
export const MANAGED_BACKENDS: readonly BackendRecord[] = [
  { id: 'claude', label: 'Claude', template: '', env: [], managed: true },
  { id: 'ollama', label: 'Ollama', template: 'ollama launch claude --model {model} --yes --', env: [], managed: true },
];

export const MANAGED_BACKEND_IDS: readonly string[] = MANAGED_BACKENDS.map(b => b.id);

// The identity backend — the one that runs `claude` itself. Everything that
// used to branch on `backendKind === 'ollama'` now branches on
// `backend !== CLAUDE_BACKEND_ID` (i.e. "is this a substitution backend?"), so
// a user-defined backend gets the same treatment the built-in ollama row does.
export const CLAUDE_BACKEND_ID = 'claude';

// --- Capability tiers ---------------------------------------------------
// Fixed, data-driven set of abstract capability tiers exposed to spawn
// callers (UI pickers + MCP `spawn_instance`). Each tier is a bindable slot
// that maps (via Settings, see appSettings.ts `getTierBackend`) to a
// {backend, model} pair. Renaming a tier, or changing the tier count, is a
// one-line change to this array.
export const CAPABILITY_TIERS: readonly CapabilityTier[] = [
  { tier: 'fast',      label: 'Fast' },
  { tier: 'balanced',  label: 'Balanced' },
  { tier: 'powerful',  label: 'Powerful' },
  { tier: 'frontier',  label: 'Frontier' },
];

// Default tier → {backend, model} binding — each tier's Claude family default
// version.
export const DEFAULT_TIER_BACKEND: Record<TierName, BackendBinding> = {
  fast:     { backend: CLAUDE_BACKEND_ID, model: DEFAULT_VERSIONS.haiku },
  balanced: { backend: CLAUDE_BACKEND_ID, model: DEFAULT_VERSIONS.sonnet },
  powerful: { backend: CLAUDE_BACKEND_ID, model: DEFAULT_VERSIONS.opus },
  frontier: { backend: CLAUDE_BACKEND_ID, model: DEFAULT_VERSIONS.fable },
};

export function isKnownTier(tier: unknown): tier is TierName {
  return CAPABILITY_TIERS.some(t => t.tier === tier);
}

// --- Roles --------------------------------------------------------------
// Data-driven set of named roles, a second bindable layer parallel to the
// capability tiers. A role binds (via Settings, see appSettings.ts
// `getRoleBinding`) to EITHER a capability tier ({kind:'tier', tier}) — follow
// whatever that tier points at — or a concrete backend ({backend, model}, the
// same shape a tier uses). Adding a role is a one-line change to this array.
export const ROLES: readonly Role[] = [
  { role: 'conductor', label: 'Conductor' },
  { role: 'reviewer',  label: 'Reviewer' },
  { role: 'planner',   label: 'Planner' },
];

// Default role → binding: each built-in role's tier reference out of the box.
export const DEFAULT_ROLE_BINDING: Record<RoleName, TierBinding> = {
  conductor: { kind: 'tier', tier: 'powerful' },
  reviewer:  { kind: 'tier', tier: 'fast' },
  planner:   { kind: 'tier', tier: 'powerful' },
};

export function isKnownRole(role: unknown): boolean {
  return ROLES.some(r => r.role === role);
}

// Test-only export: no production caller. Kept (rather than deleted with its
// tests) because it is the per-family half of the catalog allow-list whose
// other members (isKnownFamily / isKnownClaudeModel / defaultVersion) are live.
export function isKnownVersion(family: unknown, id: unknown): id is string {
  const f = MODEL_FAMILIES.find(x => x.family === family);
  return !!f && f.versions.some(v => v.id === id);
}

// A model id is a known Claude version if any family lists it (family-agnostic
// — a tier binding stores a concrete version id, not a family).
export function isKnownClaudeModel(id: unknown): boolean {
  return MODEL_FAMILIES.some(f => f.versions.some(v => v.id === id));
}

export function defaultVersion(family: unknown): string | null {
  return MODEL_FAMILIES.find(f => f.family === family)?.default ?? null;
}

// Infer the Claude family from a bare or suffixed model id, by prefix. Returns
// null for anything that doesn't LOOK like a Claude id.
//
// This is a naming heuristic, not a backend test, and must never be used as
// one. A substitution backend is free to serve a model whose id happens to
// start with `claude-`, and conversely a non-Claude id tells you nothing about
// which registry row serves it. Only the `backend` field decides that — see
// canonicalizeModel below, which gates on it explicitly.
export function familyOf(modelId: unknown): FamilyName | null {
  if (typeof modelId !== 'string') return null;
  if (modelId.startsWith('claude-fable')) return 'fable';
  if (modelId.startsWith('claude-opus')) return 'opus';
  if (modelId.startsWith('claude-sonnet')) return 'sonnet';
  if (modelId.startsWith('claude-haiku')) return 'haiku';
  return null;
}

// Terminal `[1m]`/`[200k]` build tag. Only meaningful on a `claude` model id.
const LAUNCH_TAG_RE = /\[(200k|1m)\]$/;

// Terminal `-YYYYMMDD` snapshot date. The API reports a catalog version under
// its dated snapshot id (`claude-haiku-4-5-20251001`) while the CLI's init
// reports the catalog id. Only meaningful on a `claude` model id.
const SNAPSHOT_DATE_RE = /-\d{8}$/;

// Catalog lookup for a bare Claude version id. An exact hit wins; otherwise a
// dated snapshot id resolves to the version it snapshots. An unknown dated id
// stays unknown.
function claudeVersion(bareId: string): ModelVersion | null {
  const find = (id: string): ModelVersion | undefined => {
    for (const f of MODEL_FAMILIES) {
      const v = f.versions.find(x => x.id === id);
      if (v) return v;
    }
    return undefined;
  };
  return find(bareId) ?? (SNAPSHOT_DATE_RE.test(bareId) ? find(bareId.replace(SNAPSHOT_DATE_RE, '')) : undefined) ?? null;
}

// Native context window (raw tokens) for a `claude`-backend model id, or null
// when the catalog doesn't know it (an unlisted/future `claude-*` id). Null
// means "unknown" and must render as unknown — never as a fabricated default.
// Tolerates a launch tag and a dated snapshot suffix on the way in.
export function claudeContextWindowTokens(modelId: unknown): number | null {
  if (typeof modelId !== 'string' || !modelId) return null;
  const v = claudeVersion(modelId.replace(LAUNCH_TAG_RE, ''));
  const n = v?.contextWindow;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

// The exact model id to put on the CLI's `--model`: the catalog launch tag
// applied, after a dated snapshot id is mapped to its catalog id so the
// per-turn init/message_start spellings of one model never read as a switch.
//
// The `backend` gate is the ONLY thing that makes this a no-op for a
// substitution backend: do not replace it with a family/prefix test. A
// non-Claude model id is a byte-exact registry key that may end in `[1m]` or
// look Claude-shaped (docs/models.md → Canonicalization is gated on `backend`).
// An undefined `backend` leaves the id verbatim.
export function canonicalizeModel(modelId: string | undefined, backend: string | undefined): string | undefined {
  if (typeof modelId !== 'string' || !modelId) return modelId;
  if (backend !== CLAUDE_BACKEND_ID) return modelId;
  const bare = modelId.replace(LAUNCH_TAG_RE, '');
  const v = claudeVersion(bare);
  return v ? `${v.id}${v.launchTag ?? ''}` : bare;
}
