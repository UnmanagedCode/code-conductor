// Persistent app-level settings, stored at `<orchStoreRoot()>/settings.json`
// (the workspace-wide central store). Currently holds the active transcribe
// model; structured as a namespaced object so future settings groups slot in
// without a schema migration.
//
// The file is a cached src/jsonDocument.ts document: reads are synchronous from
// memory, saves run one at a time, a damaged file is moved aside and reads as
// defaults, and an unreadable one refuses every save. A setter reads whatever
// it decides on inside its updateSettings() change, so it never decides on a
// document another save is about to replace; anything slow (a system probe)
// runs outside it.

import path from 'node:path';
import { orchStoreRoot, projectsBySystem } from './projects.ts';
import { markProjectsChanged, projectsOperation } from './projectsChanged.ts';
import { jsonDocument } from './jsonDocument.ts';
import { isRecord } from '../shared/basics.ts';
import {
  CAPABILITY_TIERS, DEFAULT_TIER_BACKEND, isKnownTier, isKnownClaudeModel,
  ROLES, DEFAULT_ROLE_BINDING, isKnownRole, isKnownFamily, claudeContextWindowTokens,
  MANAGED_BACKENDS, MANAGED_BACKEND_IDS, CLAUDE_BACKEND_ID,
  type BackendRecord, type BackendBinding, type TierBinding, type TierName, type RoleName,
} from './modelVersions.ts';
import { OLLAMA_CLOUD_MODELS } from './ollamaCloudModels.ts';
import { DEFAULT_EFFORT, INHERIT_EFFORT, isKnownEffort, type EffortLevel } from './effortLevels.ts';
import { httpError } from './httpError.ts';
import { isSlug, SLUG_RE, SLUG_MAX } from './identifiers.ts';
import {
  MANAGED_SYSTEMS, MANAGED_SYSTEM_IDS, disposeSystemHandle, probeSystemLaunch,
  type SystemRecord,
} from './systems/registry.ts';
import { RUN_CODE_MAX_TIMEOUT_MS } from './codeMode/limits.ts';

// The on-disk settings document, typed loosely: every leaf is `unknown` because
// the file is app-owned but pre-dates this module's conversion and can hold
// legacy/foreign values. Reads narrow at point of use (fail-safe defaults);
// writes always write well-formed values back.
interface StoredSettings {
  transcribe?: { model?: unknown };
  tts?: { enabled?: unknown; voice?: unknown; rate?: unknown };
  models?: {
    onOverage?: unknown;
    enabledTiers?: Record<string, unknown>;
    defaultTier?: unknown;
    backends?: unknown;
    customModels?: unknown;
    tierBackend?: Record<string, unknown>;
    roleBackend?: Record<string, unknown>;
    tierEffort?: Record<string, unknown>;
    roleEffort?: Record<string, unknown>;
    customRoles?: unknown;
    conductorCompactWindowEnabled?: unknown;
    conductorCompactWindowK?: unknown;
    conductorIdleNudgeEnabled?: unknown;
    landingRenewNudgeEnabled?: unknown;
    conductorIdleNudgeMinutes?: unknown;
    overageThresholdEnabled?: unknown;
    overageThresholdPct?: unknown;
  };
  spawn?: { debugByDefault?: unknown; taskTools?: unknown; autoBackground?: unknown; autoBackgroundMs?: unknown };
  systems?: { registry?: unknown };
  plugins?: { libraryDirs?: unknown; builtinLibrary?: unknown };
}

const store = jsonDocument<StoredSettings>({
  file: () => path.join(orchStoreRoot(), 'settings.json'),
  empty: () => ({}),
  parse: raw => isRecord(raw) ? raw as StoredSettings : null,
  serialize: doc => JSON.stringify(doc, null, 2),
  cached: true,
});

const loadSync = (): StoredSettings => store.read();

// `change` edits `draft`; see src/jsonDocument.ts for when it runs.
async function updateSettings<R>(change: (draft: StoredSettings) => R): Promise<R> {
  return (await store.mutate(change)).result;
}

export function getTranscribeModel(): string | null {
  const s = loadSync();
  const m = s.transcribe?.model;
  return typeof m === 'string' ? m : null;
}

export async function setTranscribeModel(name: string): Promise<string> {
  await updateSettings(d => { d.transcribe = { ...(d.transcribe || {}), model: name }; });
  return name;
}

// TTS group: the `tts` namespace holds { enabled, voice, rate }.
// `enabled` gates auto-speak of finalized assistant messages; `voice` is the
// active Piper voice name (null → built-in default, see ttsModels.ts); `rate`
// is the playback speed multiplier (1.0 = natural). Each setter spreads the
// existing namespace so it never clobbers `transcribe`/`models`.
const TTS_RATE_MIN = 0.5;
const TTS_RATE_MAX = 2.0;

export function getTtsEnabled(): boolean {
  const s = loadSync();
  return Boolean(s.tts?.enabled);
}

export async function setTtsEnabled(enabled: unknown): Promise<boolean> {
  await updateSettings(d => { d.tts = { ...(d.tts || {}), enabled: !!enabled }; });
  return !!enabled;
}

export function getTtsVoice(): string | null {
  const s = loadSync();
  const v = s.tts?.voice;
  return typeof v === 'string' ? v : null;
}

export async function setTtsVoice(name: string): Promise<string> {
  await updateSettings(d => { d.tts = { ...(d.tts || {}), voice: name }; });
  return name;
}

export function getTtsRate(): number {
  const s = loadSync();
  const r = s.tts?.rate;
  return typeof r === 'number' && Number.isFinite(r) ? r : 1.0;
}

export async function setTtsRate(rate: unknown): Promise<number> {
  const n = Number(rate);
  const clamped = Number.isFinite(n) ? Math.min(TTS_RATE_MAX, Math.max(TTS_RATE_MIN, n)) : 1.0;
  await updateSettings(d => { d.tts = { ...(d.tts || {}), rate: clamped }; });
  return clamped;
}

// Models group: action on overage (overtime). Enum 'none' | 'stop' |
// 'stop-resume'. An overage trip — a rate_limit_event with isUsingOverage ===
// true, or usage reaching the optional overage threshold — soft-interrupts the
// running turn for both 'stop' and 'stop-resume'; 'stop-resume' additionally
// arms a resume at the rate-limit reset time (docs/components/instances.md →
// Overage trip detection + central routing). Off ('none') by default — strictly
// opt-in.
const VALID_ON_OVERAGE = ['none', 'stop', 'stop-resume'];
type OnOverageAction = 'none' | 'stop' | 'stop-resume';

export function getOnOverageAction(): OnOverageAction {
  const s = loadSync();
  const v = s.models?.onOverage;
  return v === 'stop' || v === 'stop-resume' ? v : 'none';
}

export async function setOnOverageAction(action: unknown): Promise<OnOverageAction> {
  const val = typeof action === 'string' && VALID_ON_OVERAGE.includes(action) ? action as OnOverageAction : 'none';
  await updateSettings(d => { d.models = { ...(d.models || {}), onOverage: val }; });
  return val;
}

// Spawn group: debugByDefault gates whether a newly spawned instance mirrors
// raw CLI traffic to the debug dir when the spawn call doesn't name `debug`
// explicitly (see InstanceManager._doCreate). Off by default — strictly opt-in.
export function getDebugByDefault(): boolean {
  const s = loadSync();
  return Boolean(s.spawn?.debugByDefault);
}

export async function setDebugByDefault(enabled: unknown): Promise<boolean> {
  await updateSettings(d => { d.spawn = { ...(d.spawn || {}), debugByDefault: !!enabled }; });
  return !!enabled;
}

// Spawn group: taskTools opts every session cc launches into the CLI's task
// tools (CLAUDE_CODE_ENABLE_TODO_TOOLS, set in Instance.spawn). Read at each
// spawn/resume, so it applies to the next launch without a restart. Off by default.
export function getTaskToolsEnabled(): boolean { return Boolean(loadSync().spawn?.taskTools); }

export async function setTaskToolsEnabled(enabled: unknown): Promise<boolean> {
  await updateSettings(d => { d.spawn = { ...(d.spawn || {}), taskTools: !!enabled }; });
  return !!enabled;
}

// Spawn group: autoBackground opts WORKER launches into the CLI's MCP
// auto-background (CLAUDE_AUTO_BACKGROUND_TASKS + CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS,
// set in Instance.spawn); autoBackgroundMs is the threshold. Read at each
// spawn/resume. Off by default.
export const AUTO_BACKGROUND_MIN_MS = 10_000;
// The CLI's own default when the flag is on and no threshold is set (2.1.316).
export const AUTO_BACKGROUND_DEFAULT_MS = 120_000;
// run_code's ceiling, so the threshold stays below cc's per-server MCP timeout
// (CC_MCP_SERVER_TIMEOUT_MS) by RUN_CODE_TIMEOUT_GRACE_MS: a call the CLI has
// not aborted can still be backgrounded.
export const AUTO_BACKGROUND_MAX_MS = RUN_CODE_MAX_TIMEOUT_MS;

export interface AutoBackground { enabled: boolean; thresholdMs: number }

const isAutoBackgroundMs = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= AUTO_BACKGROUND_MIN_MS && v <= AUTO_BACKGROUND_MAX_MS;

export function getAutoBackground(): AutoBackground {
  const s = loadSync().spawn;
  const ms = s?.autoBackgroundMs;
  return {
    enabled: Boolean(s?.autoBackground),
    // A hand-edited value out of bounds is never served or launched with.
    thresholdMs: isAutoBackgroundMs(ms) ? ms : AUTO_BACKGROUND_DEFAULT_MS,
  };
}

// The one validator for an autoBackground patch: null when valid, else the
// reason. Out-of-range is refused, never clamped.
export function autoBackgroundPatchError(v: unknown): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'autoBackground must be an object';
  const { enabled, thresholdMs } = v as { enabled?: unknown; thresholdMs?: unknown };
  if (enabled !== undefined && typeof enabled !== 'boolean') return 'autoBackground.enabled must be a boolean';
  if (thresholdMs !== undefined && !isAutoBackgroundMs(thresholdMs)) {
    return `autoBackground.thresholdMs must be an integer number of milliseconds from ${AUTO_BACKGROUND_MIN_MS / 1000} s to ${AUTO_BACKGROUND_MAX_MS / 1000} s`;
  }
  return null;
}

export async function setAutoBackground(patch: unknown): Promise<AutoBackground> {
  const err = autoBackgroundPatchError(patch);
  if (err) throw new Error(err);
  const { enabled, thresholdMs } = patch as { enabled?: boolean; thresholdMs?: number };
  await updateSettings(d => {
    const spawn = { ...(d.spawn || {}) };
    if (enabled !== undefined) spawn.autoBackground = enabled;
    if (thresholdMs !== undefined) spawn.autoBackgroundMs = thresholdMs;
    d.spawn = spawn;
  });
  return getAutoBackground();
}

// ── Plugin Library ───────────────────────────────────────────────────────
// Local/offline catalogs (see docs/plugins/rest.md → "Local / offline catalogs").
// Hand-edited only — no setter, no UI. `libraryDirs` are extra drop-in catalog
// directories read after the store's own; `builtinLibrary: false` hides the
// built-in entries. Never throws: a malformed value is dropped, and anything but
// a literal `false` keeps the built-ins, so a typo degrades to the default.
export function getPluginLibrarySettings(): { libraryDirs: string[]; builtinLibrary: boolean } {
  const s = loadSync();
  const raw: unknown = s.plugins;
  const p = (raw && typeof raw === 'object' && !Array.isArray(raw))
    ? raw as { libraryDirs?: unknown; builtinLibrary?: unknown } : {};
  const libraryDirs: string[] = [];
  for (const d of Array.isArray(p.libraryDirs) ? p.libraryDirs : []) {
    if (typeof d !== 'string') continue;
    const t = d.trim();
    if (!path.isAbsolute(t)) continue;
    const norm = path.resolve(t);
    if (!libraryDirs.includes(norm)) libraryDirs.push(norm);
  }
  return { libraryDirs, builtinLibrary: p.builtinLibrary !== false };
}

// Models group: per-tier visibility toggle. When a tier is false it is
// hidden from all spawn pickers. All tiers default to true (opt-out).
//
// Derived from CAPABILITY_TIERS so the tier enum has a single source of
// truth; callers spread/index the result, so key order is irrelevant.
const ENABLED_TIERS_DEFAULTS = Object.fromEntries(CAPABILITY_TIERS.map(t => [t.tier, true]));

// Default spawn tier used as the fallback wherever no valid tier is set.
// Chosen to match today's fresh-install default family ('opus'), which sits
// under the 'powerful' tier in DEFAULT_TIER_BACKEND.
const DEFAULT_SPAWN_TIER: TierName = 'powerful';

export function getEnabledTiers(): Record<string, boolean> {
  const s = loadSync();
  const merged: Record<string, boolean> = { ...ENABLED_TIERS_DEFAULTS };
  if (s.models?.enabledTiers !== undefined) {
    for (const [k, v] of Object.entries(s.models.enabledTiers)) {
      merged[k] = typeof v === 'boolean' ? v : true;
    }
  }
  return merged;
}

// Disable/enable one tier. Guards against disabling the last enabled tier.
// Auto-reassigns defaultTier when the disabled tier is the current default.
export async function setTierEnabled(tier: TierName, enabled: unknown): Promise<{ enabledTiers: Record<string, boolean>; defaultSpawnTier: string }> {
  return updateSettings(d => {
    const current = getEnabledTiers();

    if (!enabled) {
      const remaining = CAPABILITY_TIERS.filter(t => t.tier !== tier && current[t.tier] !== false);
      if (remaining.length === 0) {
        throw httpError(400, 'cannot disable the last enabled tier');
      }
    }

    const nextEnabled = { ...current, [tier]: !!enabled };

    let nextDefault = typeof d.models?.defaultTier === 'string' ? d.models.defaultTier : DEFAULT_SPAWN_TIER;
    if (!enabled && nextDefault === tier) {
      // Deliberate fallback-preference order (NOT the CAPABILITY_TIERS catalog
      // order) — mirrored client-side in defaultSpawnTier()
      // (web/src/features/dialogs/SpawnDialog.tsx).
      nextDefault = ['balanced', 'fast', 'powerful', 'frontier'].find(t => t !== tier && nextEnabled[t] !== false) ?? 'balanced';
    }

    d.models = { ...(d.models || {}), enabledTiers: nextEnabled, defaultTier: nextDefault };
    return { enabledTiers: nextEnabled, defaultSpawnTier: nextDefault };
  });
}

// Models group: default spawn tier. Controls which model card is
// pre-selected when the spawn dialog opens. Defaults to 'powerful' when unset.
export function getDefaultSpawnTier(): TierName {
  const s = loadSync();
  const v = s.models?.defaultTier;
  return typeof v === 'string' && isKnownTier(v) ? v as TierName : DEFAULT_SPAWN_TIER;
}

export async function setDefaultSpawnTier(tier: unknown): Promise<TierName> {
  const val = typeof tier === 'string' && isKnownTier(tier) ? tier as TierName : DEFAULT_SPAWN_TIER;
  await updateSettings(d => { d.models = { ...(d.models || {}), defaultTier: val }; });
  return val;
}

// ── Backend registry ─────────────────────────────────────────────────────
// Models group: the user-manageable backend registry, persisted as
// `models.backends: [{ id, label, template, env:[{key,value}] }]`. A backend is
// a launch recipe — see MANAGED_BACKENDS in modelVersions.ts for the record
// contract and `resolveBackendLaunch` in claudeLauncher.ts for the one place
// `template` is consumed.
//
// Managed rows are fully CODE-authoritative: id/label/template/env/managed all
// come from MANAGED_BACKENDS — nothing on a managed row is read from the store.
// So the built-in `ollama` template can't drift, `claude` always exists, and a
// fresh install (no settings.json) still has both rows.
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseEnv(list: unknown): Array<{ key: string; value: string }> {
  if (!Array.isArray(list)) return [];
  const out: Array<{ key: string; value: string }> = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const rec = e as { key?: unknown; value?: unknown };
    const key = String(rec.key ?? '').trim();
    if (!ENV_KEY_RE.test(key)) continue;
    out.push({ key, value: String(rec.value ?? '') });
  }
  return out;
}

export function getBackends(): BackendRecord[] {
  const s = loadSync();
  const stored = Array.isArray(s.models?.backends) ? s.models.backends : [];
  // Managed rows first, in catalog order, fully code-authoritative — their
  // id/label/template/env all come from MANAGED_BACKENDS. Nothing on a managed
  // row is read from the store; any stored managed {id, env} entry is dead data
  // (stripped by migration 0024) and ignored here.
  const out: BackendRecord[] = MANAGED_BACKENDS.map(m => ({ ...m }));
  for (const b of stored) {
    if (!b || typeof b !== 'object') continue;
    const rec = b as { id?: unknown; label?: unknown; template?: unknown; env?: unknown };
    if (typeof rec.id !== 'string' || !rec.id) continue;
    if (MANAGED_BACKEND_IDS.includes(rec.id)) continue;
    out.push({
      id: rec.id,
      label: typeof rec.label === 'string' && rec.label ? rec.label : rec.id,
      template: typeof rec.template === 'string' ? rec.template : '',
      env: parseEnv(rec.env),
      managed: false,
    });
  }
  return out;
}

export function getBackend(id: string): BackendRecord | null {
  return getBackends().find(b => b.id === id) ?? null;
}

export function isKnownBackend(id: unknown): boolean {
  return typeof id === 'string' && getBackends().some(b => b.id === id);
}

// Backends a custom model (and therefore a non-Claude binding) can name: every
// SUBSTITUTION backend. The identity `claude` backend is excluded — its models
// are the MODEL_FAMILIES catalog, not user rows.
export function getSubstitutionBackends(): BackendRecord[] {
  return getBackends().filter(b => b.id !== CLAUDE_BACKEND_ID);
}

// `requireTemplate` is true for USER rows: a blank template would make the row a
// bare-`claude` alias that runs on the real Anthropic account while being treated
// as a substitution backend everywhere (unmonitored usage-window domain ⇒ no
// overage protection, no cost_usd ⇒ `—` in #costs, plus a forced
// CLAUDE_CODE_MAX_CONTEXT_TOKENS on a genuine Claude session). The managed `claude`
// row already provides identity behaviour, so such an alias adds nothing but that
// hazard. Managed rows are exempt — `claude`'s blank template comes from code.
function validateBackendFields(
  { label, template, env }: { label: unknown; template: unknown; env: unknown },
  { requireTemplate = false }: { requireTemplate?: boolean } = {},
): { label: string; template: string; env: Array<{ key: string; value: string }> } {
  const cleanLabel = String(label ?? '').trim();
  if (!cleanLabel) throw httpError(400, 'label is required');
  const cleanTemplate = String(template ?? '').trim();
  if (requireTemplate && !cleanTemplate) {
    throw httpError(
      400,
      `template is required — a backend with no template would run the Claude CLI itself while being treated as a separate provider (no overage protection, no cost tracking); bind the built-in '${CLAUDE_BACKEND_ID}' backend for that`,
    );
  }
  if (Array.isArray(env)) {
    for (const e of env) {
      const key = String(e?.key ?? '').trim();
      if (!ENV_KEY_RE.test(key)) {
        throw httpError(400, `env key '${key}' must match ${ENV_KEY_RE.source}`);
      }
    }
  }
  return { label: cleanLabel, template: cleanTemplate, env: parseEnv(env) };
}

// Persist only the user's rows — managed rows are fully code-authoritative
// (id/label/template/env), so they are never stored.
function putBackends(draft: StoredSettings, list: Array<Record<string, unknown>>): void {
  draft.models = { ...(draft.models || {}), backends: list };
}

function storedBackends(): Array<Record<string, unknown>> {
  const s = loadSync();
  const list = s.models?.backends;
  if (!Array.isArray(list)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const b of list) {
    if (!b || typeof b !== 'object') continue;
    const rec = b as Record<string, unknown>;
    if (typeof rec.id === 'string' && rec.id) out.push(rec);
  }
  return out;
}

export async function addBackend(input: { id?: unknown; label?: unknown; template?: unknown; env?: unknown } = {}): Promise<BackendRecord> {
  const { id, label, template, env } = input;
  const cleanId = String(id ?? '').trim();
  if (!isSlug(cleanId)) {
    throw httpError(400, `id must match ${SLUG_RE.source} (max ${SLUG_MAX} chars)`);
  }
  return updateSettings(d => {
    if (isKnownBackend(cleanId)) {
      throw httpError(409, `backend '${cleanId}' already exists`);
    }
    const fields = validateBackendFields({ label, template, env }, { requireTemplate: true });
    const entry = { id: cleanId, ...fields };
    putBackends(d, [...storedBackends(), entry]);
    return { ...entry, managed: false };
  });
}

// Managed rows are fully read-only — their label/template/env are all owned by
// MANAGED_BACKENDS. A user row accepts all three.
export async function updateBackend(
  id: string,
  { label, template, env }: { label?: unknown; template?: unknown; env?: unknown } = {},
): Promise<BackendRecord | null> {
  await updateSettings(d => {
    const existing = getBackend(id);
    if (!existing) return;
    if (existing.managed) {
      if (label !== undefined || template !== undefined || env !== undefined) {
        throw httpError(400, `backend '${id}' is built in — its label, template, and env cannot be edited`);
      }
      return; // no-op PATCH on a read-only row
    }
    const fields = validateBackendFields({
      label: label ?? existing.label,
      template: template ?? existing.template,
      env: env ?? existing.env,
    }, { requireTemplate: true });
    putBackends(d, [...storedBackends().filter(b => b.id !== id), { id, ...fields }]);
  });
  return getBackend(id);
}

interface LiveBackendUsage {
  backend: string;
  sessionId: string | null;
}

// LIVE instances using each backend, injected by server.ts
// (`setLiveBackendsProvider(() => instances.liveBackendUsage())`) so this
// low-level store never imports the instance registry — same seam shape as
// pluginRolesProvider below. Each entry: {backend, sessionId}. Default []
// keeps unit tests / headless runs (no manager) working.
let liveBackendsProvider: () => LiveBackendUsage[] = () => [];
export function setLiveBackendsProvider(fn: (() => LiveBackendUsage[]) | null | undefined): void {
  liveBackendsProvider = typeof fn === 'function' ? fn : (() => []);
}
function liveBackendUsage(): LiveBackendUsage[] {
  try {
    const list = liveBackendsProvider();
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

// Removing a backend NEVER cascades: a backend still referenced by a custom
// model — or still carried by a TRACKED instance — is refused (409, naming them)
// so nothing is deleted behind the user's back and no session is left pointing at
// a backend that no longer exists (which would otherwise launch the real `claude`
// on its next respawn). liveBackendUsage() deliberately counts exited instances
// too (still respawnable), so the remedy in the message is archiving/deleting the
// session — killing it leaves it in the registry's byId and re-trips this 409.
// Once nothing references it, any tier/role left pointing at one of its models
// reverts through the normal dead-binding path (see getTierBackend).
export async function removeBackend(id: string): Promise<boolean> {
  return updateSettings(d => {
    const existing = getBackend(id);
    if (!existing) return false;
    if (existing.managed) {
      throw httpError(400, `backend '${id}' is built in and cannot be removed`);
    }
    const bound = getCustomModels().filter(m => m.backend === id).map(m => m.model);
    if (bound.length) {
      throw httpError(409, `backend '${id}' still has custom models bound to it (${bound.join(', ')}) — remove them first`);
    }
    const live = liveBackendUsage().filter(u => u && u.backend === id).map(u => u.sessionId || '(unknown session)');
    if (live.length) {
      throw httpError(
        409,
        `backend '${id}' is still in use by ${live.length} open session${live.length === 1 ? '' : 's'} (${live.join(', ')}) — archive or delete ${live.length === 1 ? 'it' : 'them'} first (killing a session leaves it respawnable)`,
      );
    }
    putBackends(d, storedBackends().filter(b => b.id !== id));
    return true;
  });
}

// ── System registry ──────────────────────────────────────────────────────
// Systems group: the user-manageable registry of execution environments a
// project's tree can live on, persisted as `systems.registry: [{id, label}]`.
// A row is REGISTRATION ONLY — it declares that a system exists and what to
// call it. Nothing here connects to one.
//
// Same managed-row contract as the backend registry above: `local` is fully
// CODE-authoritative (id + label from MANAGED_SYSTEMS), never persisted to the
// store, never editable and never removable — so a fresh install with no
// settings.json still has the system every project resolves to.

// A stored `launch` is argv. A hand-edited row holding anything else has no
// provider command at all — reading a malformed one as a command would spawn
// whatever the first element stringifies to.
function readLaunch(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  const argv = v.filter((x): x is string => typeof x === 'string' && x.trim() !== '');
  return argv.length === v.length ? argv : null;
}

// Where cc puts worktree checkouts on this system. Absent/null clears it (back
// to the per-project default beside the tree); a non-empty ABSOLUTE POSIX path
// sets it. Absolute because a relative one resolves against whatever working
// directory the provider process happens to have — not a property of the
// system, and not one the user can see.
function validateWorktreesDir(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw httpError(400, 'worktreesDir must be a string or null');
  const t = v.trim();
  if (t === '') return null;
  if (!t.startsWith('/')) throw httpError(400, `worktreesDir must be an absolute path (got '${t}')`);
  const n = path.posix.normalize(t);
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

// The provider command as the API accepts it: absent/null clears it, an array
// of non-empty strings sets it. Anything else is a 400 — a row whose command
// cc cannot spawn is worse than a row with none, because it names a system that
// looks reachable.
function validateLaunch(v: unknown): string[] | null {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length === 0 || v.some(x => typeof x !== 'string' || !x.trim())) {
    throw httpError(400, 'launch must be a non-empty array of non-empty strings (argv, argv[0] is the executable)');
  }
  return (v as string[]).map(x => x.trim());
}

// Persist a row's provider command only after cc has PROVEN it reaches a
// system: spawn the command, complete the handshake, throw it away. R9's
// registration case — a system that cannot be reached is refused at save time
// with the provider's own error text, rather than saved and discovered broken
// by the first project put on it.
//
// There is no placement check beside it any more: it asserted that cc could
// create this system's session-root directory under the store, and the
// FUSE-union geometry has no session roots to place.
async function verifySystemLaunch(id: string, argv: string[]): Promise<void> {
  try {
    await probeSystemLaunch(argv);
  } catch (e) {
    throw httpError(
      502,
      `system '${id}' could not be reached with that command: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

export function getSystems(): SystemRecord[] {
  const s = loadSync();
  const stored = Array.isArray(s.systems?.registry) ? s.systems.registry : [];
  const out: SystemRecord[] = MANAGED_SYSTEMS.map(m => ({ ...m }));
  // An id identifies exactly one row. addSystem's 409 keeps a duplicate out of
  // the store, so this only fires on a hand-edited settings.json — where FIRST
  // WINS, matching what the store's own writers do (updateSystem rewrites the
  // list filtered by id, so the surviving row is the one a later edit lands on).
  const seen = new Set<string>(MANAGED_SYSTEM_IDS);
  for (const e of stored) {
    if (!e || typeof e !== 'object') continue;
    const rec = e as { id?: unknown; label?: unknown; launch?: unknown; worktreesDir?: unknown };
    if (typeof rec.id !== 'string' || !rec.id) continue;
    if (seen.has(rec.id)) continue;
    seen.add(rec.id);
    const launch = readLaunch(rec.launch);
    const worktreesDir = typeof rec.worktreesDir === 'string' && rec.worktreesDir.trim().startsWith('/')
      ? rec.worktreesDir.trim() : null;
    out.push({
      id: rec.id,
      label: typeof rec.label === 'string' && rec.label ? rec.label : rec.id,
      managed: false,
      ...(launch ? { launch } : {}),
      ...(worktreesDir ? { worktreesDir } : {}),
    });
  }
  return out;
}

export function getSystem(id: string): SystemRecord | null {
  return getSystems().find(s => s.id === id) ?? null;
}

export function isKnownSystem(id: unknown): boolean {
  return typeof id === 'string' && getSystems().some(s => s.id === id);
}

// Persist only the user's rows — the managed row is code-authoritative.
function putSystems(draft: StoredSettings, list: Array<Record<string, unknown>>): void {
  draft.systems = { ...(draft.systems || {}), registry: list };
}

function storedSystems(): Array<Record<string, unknown>> {
  const s = loadSync();
  const list = s.systems?.registry;
  if (!Array.isArray(list)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const rec = e as Record<string, unknown>;
    if (typeof rec.id === 'string' && rec.id) out.push(rec);
  }
  return out;
}

// A probe spawns the provider and may take seconds, so it runs between queued
// steps, never inside one.
export async function addSystem(
  input: { id?: unknown; label?: unknown; launch?: unknown; worktreesDir?: unknown } = {},
): Promise<SystemRecord> {
  const cleanId = String(input.id ?? '').trim();
  if (!isSlug(cleanId)) {
    throw httpError(400, `id must match ${SLUG_RE.source} (max ${SLUG_MAX} chars)`);
  }
  const refuseHeld = () => {
    if (isKnownSystem(cleanId)) throw httpError(409, `system '${cleanId}' already exists`);
  };
  // Also refuses an unreadable file before anything is spawned.
  await updateSettings(refuseHeld);
  const label = String(input.label ?? '').trim();
  if (!label) throw httpError(400, 'label is required');
  const launch = validateLaunch(input.launch);
  const worktreesDir = validateWorktreesDir(input.worktreesDir);
  if (launch) await verifySystemLaunch(cleanId, launch);
  await updateSettings(d => {
    refuseHeld();
    putSystems(d, [...storedSystems(), {
      id: cleanId, label, ...(launch ? { launch } : {}), ...(worktreesDir ? { worktreesDir } : {}),
    }]);
  });
  await announceSystemChanged(cleanId);
  return { id: cleanId, label, managed: false, ...(launch ? { launch } : {}), ...(worktreesDir ? { worktreesDir } : {}) };
}

// The id now answers for another provider: what was measured on the projects
// that name it says nothing about where they are now.
async function announceSystemChanged(id: string): Promise<void> {
  const refs = (await projectsBySystem())[id] ?? [];
  await projectsOperation(async () => { for (const { name } of refs) markProjectsChanged(name); });
}

// The managed row has nothing editable: its id and label both come from code.
// An omitted field keeps the row's value at the time of the write; an explicit
// null clears `launch` or `worktreesDir`.
export async function updateSystem(
  id: string,
  { label, launch, worktreesDir }: { label?: unknown; launch?: unknown; worktreesDir?: unknown } = {},
): Promise<SystemRecord | null> {
  const existing = await updateSettings(() => getSystem(id));
  if (!existing) return null;
  if (existing.managed) {
    if (label !== undefined || launch !== undefined || worktreesDir !== undefined) {
      throw httpError(400, `system '${id}' is built in — it cannot be edited`);
    }
    return existing; // no-op PATCH on a read-only row
  }
  const newLabel = label === undefined ? undefined : String(label ?? '').trim();
  if (newLabel === '') throw httpError(400, 'label is required');
  const newLaunch = launch === undefined ? undefined : validateLaunch(launch);
  const newWtDir = worktreesDir === undefined ? undefined : validateWorktreesDir(worktreesDir);
  // Re-probed only when the command CHANGES: an unrelated relabel of a system
  // that is currently down must not fail.
  if (newLaunch && JSON.stringify(newLaunch) !== JSON.stringify(existing.launch ?? null)) {
    await verifySystemLaunch(id, newLaunch);
  }
  let launchChanged = false;
  await updateSettings(d => {
    const row = getSystem(id);
    if (!row) return;
    const next = newLaunch === undefined ? (row.launch ?? null) : newLaunch;
    const nextWtDir = newWtDir === undefined ? (row.worktreesDir ?? null) : newWtDir;
    launchChanged = JSON.stringify(next) !== JSON.stringify(row.launch ?? null);
    putSystems(d, [...storedSystems().filter(s => s.id !== id), {
      id, label: newLabel ?? row.label, ...(next ? { launch: next } : {}), ...(nextWtDir ? { worktreesDir: nextWtDir } : {}),
    }]);
  });
  // The live handle was built from the old command; once the new one is saved
  // it must not keep being served by the process the old one started.
  if (launchChanged) {
    disposeSystemHandle(id);
    await announceSystemChanged(id);
  }
  return getSystem(id);
}

// Removal NEVER cascades: a system still named by a project record is refused
// with 409 NAMING the projects, because the alternative is a project whose
// record points at a system that no longer exists — which resolves to nothing
// and cannot be repaired without knowing which projects were affected.
// projectsBySystem() keys on the record's `system` field, so `local` is never
// "referenced" (its projects carry no field) and `.conduct` is never counted
// onto any system (it is pinned local ahead of its record).
export async function removeSystem(id: string): Promise<boolean> {
  const existing = await updateSettings(() => getSystem(id));
  if (!existing) return false;
  if (existing.managed) {
    throw httpError(400, `system '${id}' is built in and cannot be removed`);
  }
  const refs = (await projectsBySystem())[id] ?? [];
  if (refs.length) {
    // Each referent is named WITH its target: on a system serving many, the
    // project name alone does not say which one to go and look at.
    const named = refs.map(r => (r.remoteId ? `${r.name} (${r.remoteId})` : r.name));
    throw httpError(
      409,
      `system '${id}' is still named by ${refs.length} project${refs.length === 1 ? '' : 's'} (${named.join(', ')}) — move or remove ${refs.length === 1 ? 'it' : 'them'} first`,
    );
  }
  await updateSettings(d => { putSystems(d, storedSystems().filter(s => s.id !== id)); });
  disposeSystemHandle(id);
  return true;
}

// ── Custom models ────────────────────────────────────────────────────────
// Models group: custom models served by a substitution backend. Persisted as
// `models.customModels: [{ label, model, backend, contextWindow, midTurnSteering }]`,
// where `model` is the backend's own model id (an Ollama tag, say). The identity
// is the (backend, model) pair — one model id may be registered on several
// backends. This is the catalog the Settings model selector lists for a
// non-Claude backend.
interface CustomModelRecord {
  label?: unknown;
  model: string;
  backend: string;
  contextWindow?: unknown;
  // Capability flag, REQUIRED on a stored row (migration 0030 backfills `true`
  // onto every pre-existing one): false means the model cannot accept a user
  // message injected into a running turn. See resolveMidTurnSteering.
  midTurnSteering: boolean;
}

export function getCustomModels(): CustomModelRecord[] {
  const s = loadSync();
  const list = s.models?.customModels;
  if (!Array.isArray(list)) return [];
  const out: CustomModelRecord[] = [];
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const rec = m as { label?: unknown; model?: unknown; backend?: unknown; contextWindow?: unknown; midTurnSteering?: unknown };
    if (typeof rec.model === 'string' && typeof rec.backend === 'string') {
      out.push({
        label: rec.label, model: rec.model, backend: rec.backend, contextWindow: rec.contextWindow,
        // Only an explicit `false` opts out — the same "unknown ⇒ supported"
        // polarity resolveMidTurnSteering applies to an unknown model id.
        midTurnSteering: rec.midTurnSteering !== false,
      });
    }
  }
  return out;
}

// Every model registered on a substitution backend: the user's custom rows there
// plus, for the built-in `ollama` backend only, the curated cloud presets
// (bindable with no prior "Add" step). One entry per model id; a custom row
// overrides a preset of the same id, the precedence contextWindowForModel uses.
// Empty for the identity backend or an unknown id. The Change-model picker
// offers every backend's list on every session (shipped by modelsSettingsState).
export function backendModels(backend: unknown): { model: string; label: string }[] {
  if (typeof backend !== 'string' || !isKnownBackend(backend) || backend === CLAUDE_BACKEND_ID) return [];
  const out = new Map<string, string>();
  if (backend === 'ollama') for (const m of OLLAMA_CLOUD_MODELS) out.set(m.model, m.label);
  for (const m of getCustomModels()) {
    if (m.backend === backend) out.set(m.model, String(m.label));
  }
  return [...out].map(([model, label]) => ({ model, label }));
}

// True if `model` is bindable on `backend` — one of its backendModels.
export function isKnownBackendModel(backend: unknown, model: unknown): boolean {
  return backendModels(backend).some(m => m.model === model);
}

// Every backend a non-Claude model id is bindable on, in registry order; empty
// when nothing serves it. Built on isKnownBackendModel, so a user row on
// `ollama` overriding a curated preset is one candidate, not two. Used by MCP
// spawn_instance to resolve a bare model id — exactly one candidate lands there,
// several need the caller's `backend` pick.
export function backendsForModel(model: unknown): string[] {
  if (typeof model !== 'string' || !model) return [];
  return getBackends().map(b => b.id).filter(id => isKnownBackendModel(id, model));
}

// Native context window (raw tokens) for a non-Claude (backend, model) pair, or
// null when unknown. The pair's custom row wins over the curated catalog (a user
// override of a preset); the catalog fallback is keyed on the id alone, since
// the catalog belongs to `ollama` only.
//
// The match is EXACT and load-bearing: a substitution model id is an opaque
// registry key, so `gpt-5.6-sol[1m]` is a different model from `gpt-5.6-sol`.
// Anything that strips a tag before reaching here turns a known window into a
// silent null — see canonicalizeModel's backend gate in modelVersions.ts.
export function contextWindowForModel(backend: unknown, model: unknown): number | null {
  if (typeof model !== 'string' || !model) return null;
  const custom = getCustomModels().find(m => m.backend === backend && m.model === model);
  if (custom && typeof custom.contextWindow === 'number' && Number.isFinite(custom.contextWindow)) return custom.contextWindow;
  const preset = OLLAMA_CLOUD_MODELS.find(m => m.model === model);
  if (preset && Number.isFinite(preset.contextWindow)) return preset.contextWindow;
  return null;
}

// THE single place a session's context capacity is resolved, from the concrete
// {backend, exact model} pair. Returns raw tokens, or null when unknown — and
// null must be rendered as unknown, never replaced by a default, because a
// fabricated denominator reads as a real cap (a session with a fabricated 200k
// was observed processing >256k input tokens).
//
// Both arms require the EXACT model id: the Claude catalog tolerates a launch
// tag, the substitution registry does not tolerate its removal.
export function resolveContextWindowTokens(input: { backend?: unknown; model?: unknown } = {}): number | null {
  const { backend, model } = input;
  if (typeof model !== 'string' || !model) return null;
  if (backend === CLAUDE_BACKEND_ID) return claudeContextWindowTokens(model);
  return contextWindowForModel(backend, model);
}

// THE single place "can this model take a message injected into a running turn?"
// is resolved, from the concrete {backend, exact model} pair. Opt-OUT: a model
// that hard-errors or silently drops an injected steer declares
// `midTurnSteering: false`; everything else — including an unknown id — is
// steerable, which is the pre-flag behaviour. Same precedence as
// contextWindowForModel (the pair's user row overrides a curated preset) and the
// same EXACT matching (a substitution model id is an opaque registry key).
export function resolveMidTurnSteering(input: { backend?: unknown; model?: unknown } = {}): boolean {
  const { backend, model } = input;
  if (backend === CLAUDE_BACKEND_ID) return true;
  if (typeof model !== 'string' || !model) return true;
  const custom = getCustomModels().find(m => m.backend === backend && m.model === model);
  if (custom) return custom.midTurnSteering;
  const preset = OLLAMA_CLOUD_MODELS.find(m => m.model === model);
  if (preset) return preset.midTurnSteering !== false;
  return true;
}

// The editable fields' shared check (create + edit): a non-empty trimmed label and
// a positive, finite token window (stored `Math.round`ed).
function validateCustomModelFields(input: { label?: unknown; contextWindow?: unknown }): { label: string; contextWindow: number } {
  const label = String(input.label || '').trim();
  if (!label) throw httpError(400, 'label is required');
  const cw = Number(input.contextWindow);
  if (!Number.isFinite(cw) || cw <= 0) {
    throw httpError(400, 'contextWindow is required and must be a positive number of tokens');
  }
  return { label, contextWindow: Math.round(cw) };
}

// `contextWindow` is REQUIRED and must be a positive, finite number of raw tokens
// (stored `Math.round`ed): it
// drives the header ctx bar plus CLAUDE_CODE_AUTO_COMPACT_WINDOW and
// CLAUDE_CODE_MAX_CONTEXT_TOKENS at spawn, and guessing it wrong silently
// truncates or over-fills the window. `backend` must name a substitution
// backend (never `claude`).
export async function addCustomModel(input: { label?: unknown; model?: unknown; backend?: unknown; contextWindow?: unknown; midTurnSteering?: unknown } = {}): Promise<{ label: string; model: string; backend: string; contextWindow: number; midTurnSteering: boolean }> {
  const { label, model, backend, contextWindow, midTurnSteering } = input;
  const cleanLabel = String(label || '').trim();
  const cleanModel = String(model || '').trim();
  const cleanBackend = String(backend || '').trim();
  if (!cleanLabel || !cleanModel || !cleanBackend) {
    throw httpError(400, 'label, model, and backend are required');
  }
  return updateSettings(d => {
    if (cleanBackend === CLAUDE_BACKEND_ID || !isKnownBackend(cleanBackend)) {
      throw httpError(400, `backend '${cleanBackend}' is not a known custom-model backend — add it in Settings → Backends`);
    }
    const { label: validLabel, contextWindow: validWindow } = validateCustomModelFields({ label, contextWindow });
    // Opt-out: only an explicit `false` from the caller turns steering off, so an
    // omitted field stores `true` rather than leaving the row unflagged (an
    // INPUT default — the stored shape always carries the boolean).
    const entry = {
      label: validLabel, model: cleanModel, backend: cleanBackend, contextWindow: validWindow,
      midTurnSteering: midTurnSteering !== false,
    };
    // The (backend, model) pair is the identity — re-adding it updates that row in place.
    const nextList = getCustomModels().filter(m => !(m.backend === cleanBackend && m.model === cleanModel)).concat([entry]);
    d.models = { ...(d.models || {}), customModels: nextList };
    return entry;
  });
}

// Edit a custom model's label / contextWindow / midTurnSteering in place (the row
// keeps its list position). The (backend, model) pair is the identity that
// tier/role bindings and session records name, so it is never editable. An
// omitted field keeps its stored value. Edits reach a session at its next
// spawn/resume: a running one keeps its spawn-time snapshot, and its CLI env is
// fixed at spawn anyway. Returns null when no such custom row exists (built-in
// presets and Claude ids are never rows).
export async function updateCustomModel(
  backend: string, model: string,
  input: { label?: unknown; contextWindow?: unknown; midTurnSteering?: unknown; backend?: unknown; model?: unknown } = {},
): Promise<{ label: string; model: string; backend: string; contextWindow: number; midTurnSteering: boolean } | null> {
  if (input.backend !== undefined || input.model !== undefined) {
    throw httpError(400, "the (backend, model) pair is a custom model's identity and cannot be edited — remove it and add it again");
  }
  return updateSettings(d => {
    const existing = getCustomModels();
    const row = existing.find(m => m.backend === backend && m.model === model);
    if (!row) return null;
    const fields = validateCustomModelFields({
      label: input.label ?? row.label,
      contextWindow: input.contextWindow ?? row.contextWindow,
    });
    const entry = {
      label: fields.label, model, backend, contextWindow: fields.contextWindow,
      midTurnSteering: input.midTurnSteering === undefined ? row.midTurnSteering : input.midTurnSteering !== false,
    };
    const customModels = existing.map(m => (m.backend === backend && m.model === model ? entry : m));
    d.models = { ...(d.models || {}), customModels };
    return entry;
  });
}

// Remove a custom model by its (backend, model) pair. Any tier still bound to it
// falls back gracefully: getTierBackend's validation reverts the now-unknown
// binding to the tier's default Claude backend on the next read.
export async function removeCustomModel(backend: string, model: string): Promise<boolean> {
  return updateSettings(d => {
    const existing = getCustomModels();
    const nextList = existing.filter(m => !(m.backend === backend && m.model === model));
    if (nextList.length === existing.length) return false;
    d.models = { ...(d.models || {}), customModels: nextList };
    return true;
  });
}

// True if a {backend, model} binding names a real, currently-available backend
// and a model it serves: the Claude catalog for `claude`, the backend's
// registered models otherwise. Also the WS `model` frame's pair check.
export function isKnownBinding(b: unknown): b is BackendBinding {
  if (!b || typeof b !== 'object') return false;
  const rec = b as { backend?: unknown; model?: unknown };
  if (rec.backend === CLAUDE_BACKEND_ID) return isKnownClaudeModel(rec.model);
  return isKnownBackendModel(rec.backend, rec.model);
}

// Reconstruct the persisted shape of a concrete binding. A binding is exactly
// {backend, model} — every model has one native context window, so there is
// nothing else to choose. Any extra key a caller sends (e.g. a stale `window`
// from an old client) is dropped here rather than persisted.
function persistBinding(b: BackendBinding): BackendBinding {
  return { backend: b.backend, model: b.model };
}

// Models group: tier → {backend, model} binding. `backend` is 'claude' (model =
// a MODEL_FAMILIES version id) or any other registry id (model = one of that
// backend's custom models / curated presets).
//
// IMPORTANT: a valid binding is returned verbatim (no silent revert); only an
// invalid/dead binding (unknown version, or a since-removed model or backend)
// falls back to the tier's default Claude backend.
export function getTierBackend(tier: TierName): BackendBinding {
  const s = loadSync();
  const stored = s.models?.tierBackend?.[tier];
  return isKnownBinding(stored) ? stored : DEFAULT_TIER_BACKEND[tier];
}

// The {backend, model} a spawn that names no tier/role/model runs on: the tier
// selected as default in Settings → Models, resolved through its binding. Total
// by construction — getDefaultSpawnTier falls back to DEFAULT_SPAWN_TIER and
// getTierBackend to DEFAULT_TIER_BACKEND[tier] — so this never yields a null model.
export function defaultSpawnBinding(): BackendBinding {
  return getTierBackend(getDefaultSpawnTier());
}

export async function setTierBackend(tier: TierName, backend: unknown): Promise<Record<string, unknown>> {
  return updateSettings(d => {
    if (!isKnownTier(tier) || !isKnownBinding(backend)) {
      throw httpError(400, 'tierBackend must be {backend, model} naming a known backend + model');
    }
    const nextTierBackend: Record<string, unknown> = { ...(d.models?.tierBackend || {}), [tier]: persistBinding(backend) };
    d.models = { ...(d.models || {}), tierBackend: nextTierBackend };
    return nextTierBackend;
  });
}

// Roles group: role → binding. A binding is EITHER a tier binding
// ({kind:'tier', tier}) or a concrete {backend, model} pair (the same shape a
// tier binds to). The two are told apart by `kind === 'tier'`; a tier binding
// validates via isKnownTier, a concrete one via isKnownBinding.
function isValidRoleBinding(b: unknown): b is BackendBinding | TierBinding {
  if (b && typeof b === 'object' && (b as { kind?: unknown }).kind === 'tier') {
    return isKnownTier((b as { tier?: unknown }).tier);
  }
  return isKnownBinding(b);
}

// A role's fallback binding when nothing valid is stored. Built-in roles use
// their catalog default; a custom role (no catalog default) falls back to the
// current default spawn tier so it always resolves to a live backend.
function defaultRoleBinding(role: string): BackendBinding | TierBinding {
  return DEFAULT_ROLE_BINDING[role as RoleName] ?? { kind: 'tier', tier: getDefaultSpawnTier() };
}

// Role NAME matching is case-insensitive (a spawn caller may type `MyRole` for a
// role stored as `myrole`). Names are stored/displayed as the user typed them,
// but matched and deduped by lowercase. These helpers return the canonical
// STORED name (built-in or custom) for a case-insensitive lookup, or undefined.
function canonicalBuiltinRole(role: string): string | undefined {
  const lc = String(role).toLowerCase();
  return ROLES.find(r => r.role.toLowerCase() === lc)?.role;
}
function canonicalCustomRole(role: string): string | undefined {
  const lc = String(role).toLowerCase();
  return getCustomRoles().find(r => r.toLowerCase() === lc);
}
// The canonical STORED name for a plugin role (the exact '<plugin-id>/<slug>'
// id from the live provider), matched case-insensitively, or undefined. Used
// by setRoleBinding so a case-variant override targets the same roleBackend
// key as a canonical one (parity with the built-in/custom canonicalization
// above).
function canonicalPluginRole(role: string): string | undefined {
  const lc = String(role).toLowerCase();
  return getPluginRoles().find(r => r.role.toLowerCase() === lc)?.role;
}

// Stored role binding for a built-in or custom role (revert dead/invalid binding
// to the role default on read, like getTierBackend). A tier binding whose tier
// vanished, or a custom binding whose backend was removed, falls back to
// defaultRoleBinding(role). NOT for plugin roles — resolveRoleBackend handles
// those from the live provider binding.
export function getRoleBinding(role: string): BackendBinding | TierBinding {
  const s = loadSync();
  const stored = s.models?.roleBackend?.[role];
  return isValidRoleBinding(stored) ? stored : defaultRoleBinding(role);
}

// Effective binding for ANY role (plugin/built-in/custom): the tier or
// {backend,model} binding that governs the role today, NOT resolved to a concrete
// backend. A valid user override wins; else the manifest binding (plugin) or
// the stored/default binding (built-in/custom). Single source for both the
// Settings payload (which shows the binding as-is) and resolveRoleBackend
// (which then resolves it to a concrete backend).
export function effectiveRoleBinding(role: string): BackendBinding | TierBinding {
  const lc = String(role).toLowerCase();
  const pr = getPluginRoles().find(r => r.role.toLowerCase() === lc);
  if (pr) {
    const override = loadSync().models?.roleBackend?.[pr.role];
    return isValidRoleBinding(override) ? override : pr.binding;
  }
  const canonical = canonicalBuiltinRole(role) ?? canonicalCustomRole(role);
  return canonical ? getRoleBinding(canonical) : defaultRoleBinding(role);
}

export async function setRoleBinding(role: string, binding: BackendBinding | TierBinding): Promise<Record<string, unknown>> {
  return updateSettings(d => {
    // Canonicalize to the stored name so a case-variant rebind updates the same
    // roleBackend key rather than creating a duplicate. Plugin roles are included
    // — a user override of a plugin role's manifest binding is persisted under
    // its exact '<plugin-id>/<slug>' id and beats the manifest at resolve time.
    const canonical = canonicalBuiltinRole(role) ?? canonicalCustomRole(role) ?? canonicalPluginRole(role);
    if (!canonical || !isValidRoleBinding(binding)) {
      throw httpError(400, 'roleBackend must name a built-in, custom, or plugin role and be a known tier binding {kind:"tier",tier} or a {backend,model} pair');
    }
    const stored = 'kind' in binding
      ? { kind: 'tier', tier: binding.tier }
      : persistBinding(binding);
    const nextRoleBackend: Record<string, unknown> = { ...(d.models?.roleBackend || {}), [canonical]: stored };
    d.models = { ...(d.models || {}), roleBackend: nextRoleBackend };
    return nextRoleBackend;
  });
}

// Resolve a role to a concrete {backend, model}. Takes the effective binding (a
// valid user override wins, else manifest/stored/default — see
// effectiveRoleBinding) and resolves it: a tier binding delegates to
// getTierBackend (so a role→tier→dead-custom chain still reverts correctly); a
// concrete binding is returned directly. Never throws — an unknown role or a
// disabled plugin's role falls back through effectiveRoleBinding to the default
// spawn tier.
//
// The dead-Claude re-guard below protects the plugin MANIFEST claude binding
// path: a manifest binding is validated at plugin load, but the model catalog
// can move on (a Claude version retired) before this resolve, and unlike stored
// bindings (getRoleBinding reverts) or valid overrides (isValidRoleBinding
// gates) the manifest binding is NOT re-validated by effectiveRoleBinding.
// Guarding here keeps a retired plugin claude id from spawning — it reverts to
// the default spawn tier's backend instead. (A plugin manifest can only bind
// the `claude` backend; tier bindings and valid non-manifest bindings never trip
// the guard.)
export function resolveRoleBackend(role: string): BackendBinding {
  const b = effectiveRoleBinding(role);
  if ('kind' in b) return getTierBackend(b.tier);
  if (b.backend === CLAUDE_BACKEND_ID && !isKnownClaudeModel(b.model)) {
    return defaultSpawnBinding();
  }
  return persistBinding(b);
}

// ── Default effort ───────────────────────────────────────────────────────
// A SECOND axis on the same rows the bindings above live on: `models.tierEffort`
// ({tier: level}) and `models.roleEffort` ({role: 'inherit'|level}). It answers
// "how hard does a spawn on this tier/role think" — never "which model", which
// stays entirely with the bindings. Same read-time contract as the bindings: an
// invalid stored value reverts to the default on read, no migration-on-read.
//
// A ROLE stores `inherit` by default — follow the tier it is bound to — mirroring
// resolveRoleBackend's delegation of a tier reference to getTierBackend, so a role
// has one inheritance story for both axes. A tier has nothing to inherit from, so
// `inherit` is never a valid tier value.

export function getTierEffort(tier: TierName): EffortLevel {
  const s = loadSync();
  const stored = s.models?.tierEffort?.[tier];
  return isKnownEffort(stored) ? stored as EffortLevel : DEFAULT_EFFORT;
}

export async function setTierEffort(tier: TierName, effort: unknown): Promise<Record<string, unknown>> {
  if (!isKnownTier(tier) || !isKnownEffort(effort)) {
    throw httpError(400, `tierEffort must be a known capability tier and one of the effort levels (a tier has no '${INHERIT_EFFORT}')`);
  }
  return updateSettings(d => {
    const nextTierEffort: Record<string, unknown> = { ...(d.models?.tierEffort || {}), [tier]: effort };
    d.models = { ...(d.models || {}), tierEffort: nextTierEffort };
    return nextTierEffort;
  });
}

// The role's STORED effort: an explicit level, or `inherit` (the default) meaning
// "follow the bound tier". Role names are canonicalized case-insensitively, like
// getRoleBinding's callers do, so `Conductor` and `conductor` read one key.
export function getRoleEffort(role: string): EffortLevel | 'inherit' {
  const canonical = canonicalBuiltinRole(role) ?? canonicalCustomRole(role) ?? canonicalPluginRole(role);
  if (canonical === undefined) return INHERIT_EFFORT;
  const s = loadSync();
  const stored = s.models?.roleEffort?.[canonical];
  return isKnownEffort(stored) ? stored as EffortLevel : INHERIT_EFFORT;
}

export async function setRoleEffort(role: string, effort: unknown): Promise<Record<string, unknown>> {
  return updateSettings(d => {
    const canonical = canonicalBuiltinRole(role) ?? canonicalCustomRole(role) ?? canonicalPluginRole(role);
    if (!canonical || !(effort === INHERIT_EFFORT || isKnownEffort(effort))) {
      throw httpError(400, `roleEffort must name a built-in, custom, or plugin role and be '${INHERIT_EFFORT}' or one of the effort levels`);
    }
    const nextRoleEffort: Record<string, unknown> = { ...(d.models?.roleEffort || {}), [canonical]: effort };
    d.models = { ...(d.models || {}), roleEffort: nextRoleEffort };
    return nextRoleEffort;
  });
}

// What `inherit` resolves to for this role RIGHT NOW: the effort of the tier the
// role is bound to, or the global default when the role binds to a concrete
// backend+model (no tier to follow). Exported because the Settings payload ships
// it as the label of the role row's `Inherit (…)` option — the client renders that
// value, it never recomputes the chain.
export function inheritedRoleEffort(role: string): EffortLevel {
  const b = effectiveRoleBinding(role);
  return 'kind' in b ? getTierEffort(b.tier) : DEFAULT_EFFORT;
}

// The role's EFFECTIVE effort: an explicit level wins, `inherit` delegates.
export function resolveRoleEffort(role: string): EffortLevel {
  const stored = getRoleEffort(role);
  return isKnownEffort(stored) ? stored as EffortLevel : inheritedRoleEffort(role);
}

// THE resolution point for spawn effort — the whole precedence chain, in one
// place (what resolveBackendLaunch is for backend templates). Every spawn path
// routes through InstanceManager._doCreate, which calls exactly this.
//
//   1. an explicit `effort` from the caller (MCP spawn_instance, the spawn
//      dialog's Advanced options, the REST body) — validated HERE so an invalid
//      explicit value throws rather than silently decaying into a default;
//   2. the `role` the spawn resolved its model through, if any;
//   3. the `tier` the spawn resolved its model through, if any;
//   4. DEFAULT_EFFORT.
//
// Role before tier: the two are mutually exclusive in practice (a spawn resolves
// its model through one or the other — see mcp/handlers.ts spawnInstance), but
// the order is fixed so a caller that passes both gets the more specific one.
//
// An unknown tier/role name falls THROUGH to the next step rather than refusing.
// Unlike a missing backend (which would bill a real `claude` run against a foreign
// model id — see getTierBackend's callers) the only thing at stake here is which
// effort level a spawn runs at, so a refusal would be the harsher error.
//
// Paths with no tier/role at hand land on step 4 and keep today's behaviour: a
// resume recovers its model from the jsonl/session store, not from a binding, so there is
// no row to inherit an effort from. That is the sidebar one-click resume
// and spawn_instance({resume}). Two other relaunch paths never reach
// step 4 at all: the restart manifest passes the recorded `effort` explicitly (step
// 1, so a session returns at the level it was running at), and Instance.launch({resume})
// — POST /instances/:id/respawn, crash-respawn, rewind, prune — reuses the live `this.effort`
// without re-entering _doCreate. Table of all of them: docs/models.md#default-effort.
export function resolveSpawnEffort(input: { effort?: unknown; tier?: unknown; role?: unknown } = {}): EffortLevel {
  const { effort, tier, role } = input;
  // Only `undefined`/`null` mean "the caller didn't ask" (an absent JSON field, an
  // omitted MCP arg). Anything else present — including the empty string — is an
  // ATTEMPT to name a level and must be validated, not absorbed: `''` was a 400
  // before this feature and staying a 400 is what keeps "an invalid explicit value
  // never silently becomes a default" true. (The spawn dialog's `Default` option
  // is normalized to `undefined` before the POST — see
  // web/src/features/dialogs/SpawnDialog.tsx.)
  if (effort !== undefined && effort !== null) {
    if (!isKnownEffort(effort)) {
      throw httpError(400, 'invalid effort');
    }
    return effort as EffortLevel;
  }
  if (typeof role === 'string' && role && isResolvableRole(role)) return resolveRoleEffort(role);
  if (typeof tier === 'string' && tier && isKnownTier(tier)) return getTierEffort(tier as TierName);
  return DEFAULT_EFFORT;
}

// ── Custom + plugin roles ────────────────────────────────────────────────
// Plugin-owned roles are LIVE-DERIVED from enabled plugins (never persisted),
// mirroring plugin conventions: the provider is injected by server.ts
// (`setPluginRolesProvider(() => pluginHost.roles())`) so this low-level store
// never imports the plugin registry. Each entry: {role:'<plugin-id>/<slug>',
// label, binding:{kind:'tier',tier}|{backend,model}, plugin:id}. Default [] keeps
// tests / headless runs (no plugin host) working, and disabling a plugin drops
// its roles automatically (the provider derives from enabled plugins).
interface PluginRoleRecord {
  role: string;
  label: string;
  binding: BackendBinding | TierBinding;
  plugin: string;
}
let pluginRolesProvider: () => PluginRoleRecord[] = () => [];
export function setPluginRolesProvider(fn: (() => PluginRoleRecord[]) | null | undefined): void {
  pluginRolesProvider = typeof fn === 'function' ? fn : (() => []);
}
function getPluginRoles(): PluginRoleRecord[] {
  try {
    const list = pluginRolesProvider();
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

// User custom roles: persisted as `models.customRoles: [name]` — a name-only
// string list (no separate label; the name IS the display). The binding lives in
// `models.roleBackend[name]` exactly like a built-in role, so binding edits reuse
// setRoleBinding/getRoleBinding unchanged. A name is case-preserved but matched
// case-insensitively; it must be disjoint (case-insensitively) from tiers /
// built-in roles / family aliases / other custom + plugin roles. '/' is reserved
// for plugin namespacing (the regex forbids it). This name rule is DELIBERATELY
// distinct from the lowercase plugin-slug rule (manifest.ts) — a custom role name
// is a user-facing, case-preserving label, not a lowercase identifier slug.
const CUSTOM_ROLE_RE = /^[A-Za-z][A-Za-z0-9-]*$/;
const CUSTOM_ROLE_MAX = 40;

export function getCustomRoles(): string[] {
  const s = loadSync();
  const list = s.models?.customRoles;
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const r of list) {
    if (typeof r === 'string' && r) out.push(r);
  }
  return out;
}

interface RoleSummary {
  role: string;
  label?: string;
  builtin?: boolean;
  plugin?: string;
}

// The full live role catalog: built-in + user custom + plugin-owned. Built-in and
// plugin entries carry a display `label`; a custom entry is name-only ({role}).
// Single source for the Settings payload and the resolution guard.
export function getAllRoles(): RoleSummary[] {
  return [
    ...ROLES.map(r => ({ role: r.role, label: r.label, builtin: true })),
    ...getCustomRoles().map(role => ({ role })),
    ...getPluginRoles().map(r => ({ role: r.role, label: r.label, plugin: r.plugin })),
  ];
}

// True if a role name resolves to a backend today (built-in, custom, or a
// currently-enabled plugin's role), matched case-insensitively. Used by
// spawnInstance in place of the static isKnownRole so custom/plugin roles are
// spawnable everywhere built-ins are.
export function isResolvableRole(role: unknown): boolean {
  if (typeof role !== 'string' || !role) return false;
  const lc = role.toLowerCase();
  if (ROLES.some(r => r.role.toLowerCase() === lc)) return true;
  if (getCustomRoles().some(r => r.toLowerCase() === lc)) return true;
  return getPluginRoles().some(r => r.role.toLowerCase() === lc);
}

// Create a custom role (name-only). Binding defaults to the built-in `powerful`
// tier; callers rebind afterwards via setRoleBinding. Rejects a name that
// case-insensitively collides with a tier, built-in role, family alias, or an
// existing custom role. (Plugin roles are always '<id>/<slug>' and CUSTOM_ROLE_RE
// forbids '/', so a custom name can never equal a plugin role name — no guard
// needed for that.)
export async function addCustomRole(input: { role?: unknown; binding?: unknown } = {}): Promise<{ role: string }> {
  const { role, binding } = input;
  const name = String(role || '').trim();
  if (!CUSTOM_ROLE_RE.test(name) || name.length > CUSTOM_ROLE_MAX) {
    throw httpError(400, 'role must match ^[A-Za-z][A-Za-z0-9-]*$ (max 40 chars)');
  }
  const lc = name.toLowerCase();
  if (isKnownTier(lc) || isKnownRole(lc) || isKnownFamily(lc)) {
    throw httpError(400, `name '${name}' collides with a built-in tier, role, or model family`);
  }
  return updateSettings(d => {
    if (getCustomRoles().some(r => r.toLowerCase() === lc)) {
      throw httpError(409, `role '${name}' already exists`);
    }
    const b = binding ?? { kind: 'tier', tier: 'powerful' };
    if (!isValidRoleBinding(b)) {
      throw httpError(400, 'binding must be a known tier binding {kind:"tier",tier} or a {backend,model} pair');
    }
    const stored = 'kind' in b ? { kind: 'tier', tier: b.tier } : persistBinding(b);
    d.models = {
      ...(d.models || {}),
      customRoles: [...getCustomRoles(), name],
      roleBackend: { ...(d.models?.roleBackend || {}), [name]: stored },
    };
    return { role: name };
  });
}

// Remove a custom role and BOTH of its axes — binding and default effort
// (case-insensitive). Returns false if no matching custom role. Leaving either
// behind would silently re-apply to a later role of the same name: recreating
// `Tester` starts on the default tier at `inherit`, so a stranded roleEffort
// entry would spawn it at an effort nothing in the UI attributes to it.
export async function removeCustomRole(role: string): Promise<boolean> {
  return updateSettings(d => {
    const canonical = canonicalCustomRole(role);
    if (canonical === undefined) return false;
    const nextList = getCustomRoles().filter(r => r !== canonical);
    const roleBackend: Record<string, unknown> = { ...(d.models?.roleBackend || {}) };
    delete roleBackend[canonical];
    const models: NonNullable<StoredSettings['models']> = { ...(d.models || {}), customRoles: nextList, roleBackend };
    // Guarded rather than unconditional: a store with no roleEffort key has nothing
    // to strip, and materializing an empty map would write a setting the user never
    // touched (the same principle migration 0025 states for a missing `models`).
    if (d.models?.roleEffort) {
      const roleEffort = { ...d.models.roleEffort };
      delete roleEffort[canonical];
      models.roleEffort = roleEffort;
    }
    d.models = models;
    return true;
  });
}

// Models group: conductor compact window override. When enabled, sets
// CLAUDE_CODE_AUTO_COMPACT_WINDOW on the child process env for conductor
// (MCP-spawned) sessions so Claude compacts as if the window were this size.
// Value is stored in k-tokens (e.g. 200 = 200k); the env var receives raw
// tokens (value * 1000). Seeded from the orchestrator's own env if set.
// Off by default — strictly opt-in.
// COMPACT_K_MIN matches the Claude Code CLI's CLAUDE_CODE_AUTO_COMPACT_WINDOW floor (Math.max(100000, effective)) — a lower minimum here would be a silent no-op once it reaches the CLI.
// Clamped on write only (setConductorCompactWindow), matching this file's other
// clamped settings (e.g. setOverageThreshold) — a pre-existing persisted value
// below the floor is normalized once via migrations/0023-clamp-compact-window-floor.mjs,
// not re-clamped on every read.
const COMPACT_K_MIN  = 100;
const COMPACT_K_MAX  = 1000;
const COMPACT_K_STEP = 10;
const COMPACT_K_DEFAULT = 200;

function snapCompactK(k: number): number {
  const snapped = Math.round(k / COMPACT_K_STEP) * COMPACT_K_STEP;
  return Math.max(COMPACT_K_MIN, Math.min(COMPACT_K_MAX, snapped));
}

export function getConductorCompactWindow(): { enabled: boolean; value: number } {
  const s = loadSync();
  const envRaw    = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  const envTokens = envRaw ? parseInt(envRaw, 10) : null;
  const envK      = (envTokens !== null && Number.isFinite(envTokens) && envTokens > 0)
    ? snapCompactK(Math.round(envTokens / 1000))
    : null;
  const storedEnabled = s.models?.conductorCompactWindowEnabled;
  const storedK = s.models?.conductorCompactWindowK;
  return {
    enabled: typeof storedEnabled === 'boolean' ? storedEnabled : (envK !== null),
    value: typeof storedK === 'number' && Number.isFinite(storedK) ? storedK : envK ?? COMPACT_K_DEFAULT,
  };
}

export async function setConductorCompactWindow(input: { enabled: unknown; value: unknown }): Promise<{ enabled: boolean; value: number }> {
  const { enabled, value } = input;
  const n = Number(value);
  const snapped = snapCompactK(Number.isFinite(n) ? n : COMPACT_K_DEFAULT);
  await updateSettings(d => {
    d.models = {
      ...(d.models || {}),
      conductorCompactWindowEnabled: !!enabled,
      conductorCompactWindowK:       snapped,
    };
  });
  return { enabled: !!enabled, value: snapped };
}

// Models group: the idle-renewal nudge (src/idleRenewNudge.ts) — when enabled,
// an idle top-level conductor is asked once per idle stretch, this many minutes
// in, whether to renew its context before the prompt cache expires. Off by
// default — strictly opt-in. Clamped on write only, like the settings beside it.
// The floor keeps ordinary pauses from being nudged into renewal decisions; the
// ceiling stays under PROMPT_CACHE_TTL_MINUTES by more than one sweep cadence
// (IDLE_NUDGE_SWEEP_MS), so the nudge's first request reads a still-warm cache.
export const IDLE_NUDGE_MIN_MINUTES     = 10;
export const IDLE_NUDGE_MAX_MINUTES     = 59;
const IDLE_NUDGE_DEFAULT_MINUTES = 55;

function snapIdleNudgeMinutes(n: number): number {
  return Math.max(IDLE_NUDGE_MIN_MINUTES, Math.min(IDLE_NUDGE_MAX_MINUTES, Math.round(n)));
}

export function getConductorIdleNudge(): { enabled: boolean; value: number } {
  const s = loadSync();
  const storedEnabled = s.models?.conductorIdleNudgeEnabled;
  const storedMinutes = s.models?.conductorIdleNudgeMinutes;
  return {
    enabled: typeof storedEnabled === 'boolean' ? storedEnabled : false,
    value: typeof storedMinutes === 'number' && Number.isFinite(storedMinutes) ? storedMinutes : IDLE_NUDGE_DEFAULT_MINUTES,
  };
}

export async function setConductorIdleNudge(input: { enabled: unknown; value: unknown }): Promise<{ enabled: boolean; value: number }> {
  const { enabled, value } = input;
  const n = Number(value);
  const snapped = snapIdleNudgeMinutes(Number.isFinite(n) ? n : IDLE_NUDGE_DEFAULT_MINUTES);
  await updateSettings(d => {
    d.models = {
      ...(d.models || {}),
      conductorIdleNudgeEnabled: !!enabled,
      conductorIdleNudgeMinutes: snapped,
    };
  });
  return { enabled: !!enabled, value: snapped };
}

// Models group: the landing renewal nudge — when on, an MCP delete_worktree
// by a conductor of a worktree whose work landed queues LANDING_RENEW_NUDGE
// for that call's PostToolUse hook (src/mcp/handlers.ts). On unless saved off. Read at each delete, so no sync
// hook is needed.
export function getLandingRenewNudge(): boolean {
  const stored = loadSync().models?.landingRenewNudgeEnabled;
  return typeof stored === 'boolean' ? stored : true;
}

export async function setLandingRenewNudge(on: boolean): Promise<boolean> {
  await updateSettings(d => { d.models = { ...(d.models || {}), landingRenewNudgeEnabled: on }; });
  return on;
}

// Models group: optional UTILIZATION-based overage stop threshold — the single
// unified knob shared by BOTH trigger sources. When enabled, the overage auto-stop
// fires once a rate-limit window's live `utilization` crosses this percentage —
// before paid overage credits are reached. It is read by the stream-event path
// (instances.ts `_isOverageTrip`, where it only fires near Anthropic's own ~90%
// reporting) AND by the server-side usage poller (usageOverageMonitor.ts), which is
// what makes LOW thresholds actionable. Utilization-based, NOT tied to Anthropic's
// paid-overage flag — that hard `isUsingOverage` trip is always-on and independent.
// Value is an integer percent, clamped to [10,99] (floor lowered from 50 so
// conserve-early targets like 25% are settable). Off by default — strictly opt-in.
const OVERAGE_PCT_MIN     = 10;
const OVERAGE_PCT_MAX     = 99;
const OVERAGE_PCT_DEFAULT = 85;

function snapOveragePct(p: number): number {
  return Math.max(OVERAGE_PCT_MIN, Math.min(OVERAGE_PCT_MAX, Math.round(p)));
}

export function getOverageThreshold(): { enabled: boolean; value: number } {
  const s = loadSync();
  const storedEnabled = s.models?.overageThresholdEnabled;
  const storedPct = s.models?.overageThresholdPct;
  return {
    enabled: typeof storedEnabled === 'boolean' ? storedEnabled : false,
    value: typeof storedPct === 'number' && Number.isFinite(storedPct) ? storedPct : OVERAGE_PCT_DEFAULT,
  };
}

// Single source of truth for "is the account still over the overage bar?", given
// an account-usage payload (src/accountUsage.ts shape: five_hour.utilization is a
// 0–100 PERCENT). Used by BOTH the server-side poll trip (usageOverageMonitor) and
// the usage-verified auto-resume (overageResume) so the trip and the resume never
// disagree. Returns:
//   true  — still over: the five-hour window is fully consumed (utilization >= 100,
//           the usage-payload proxy for the stream-only `isUsingOverage` hard flag,
//           checked even when the optional threshold is off), OR the configured
//           threshold is enabled and its percent is still crossed.
//   false — clear: window has reset / dropped below the bar.
//   null  — can't tell: payload missing/malformed (caller treats like a failed fetch).
export function usageOverThreshold(usage: { five_hour?: { utilization?: unknown } } | null | undefined): boolean | null {
  const win = usage?.five_hour;
  if (!win || typeof win.utilization !== 'number') return null;
  if (win.utilization >= 100) return true; // hard-overage proxy (window not reset)
  const t = getOverageThreshold();
  if (t.enabled && win.utilization >= t.value) return true;
  return false;
}

export async function setOverageThreshold(input: { enabled: unknown; value: unknown }): Promise<{ enabled: boolean; value: number }> {
  const { enabled, value } = input;
  const n = Number(value);
  const snapped = snapOveragePct(Number.isFinite(n) ? n : OVERAGE_PCT_DEFAULT);
  await updateSettings(d => {
    d.models = {
      ...(d.models || {}),
      overageThresholdEnabled: !!enabled,
      overageThresholdPct:     snapped,
    };
  });
  return { enabled: !!enabled, value: snapped };
}

