import path from 'node:path';
import { isKnownTier, isKnownClaudeModel, CLAUDE_BACKEND_ID, type BackendBinding, type TierBinding } from '../modelVersions.ts';
import { isSlug, SLUG_RE, SLUG_MAX } from '../identifiers.ts';
import { ALLOWED_PROP_KEYS } from '../mcp/argValidation.ts';
import { checkSchema } from '../mcp/jsonSchemaSubset.ts';
import { TOOL_AUDIENCES, type ToolAudience } from '../mcp/toolAudience.ts';
import type { System } from '../systems/system.ts';
import { splitSkillPart } from '../../shared/skillPart.ts';
import { PLUGIN_ICONS, type PluginIconName } from '../../shared/pluginIcons.ts';
import { LINK_KINDS, linkKind, type LinkKind } from '../../shared/linkKinds.ts';
import type { RunCodeMember } from '../codeMode/ctx.ts';

// Plugin manifest: `conductor.plugin.json` at the plugin project root.
// readManifest(system, dir) reads + validates; validateManifest(json) normalizes a
// parsed object into the canonical shape or returns a structured error list.
// Validation is deliberately strict at load time: anything the MCP layer's
// shallow validateArgs (src/mcp/server.ts) can't validate is rejected HERE,
// so a schema the forwarder would silently mis-validate never registers.

const MANIFEST_FILENAME = 'conductor.plugin.json';
const SUPPORTED_PLUGIN_APIS = [1];

const TOOL_NAME_RE = /^[a-zA-Z0-9_-]+$/;
const MCP_TIMEOUT_DEFAULT = 30000;
const MCP_TIMEOUT_CAP = 120000;

// A convention's `scope` is REQUIRED and explicit (no silent default). Only
// SUPPORTED scopes route today; PLANNED scopes are recognised so authors get a
// specific "not yet supported" error instead of a bare invalid-enum. Enabling a
// planned scope later is a one-line move from PLANNED → SUPPORTED here (+ wiring
// its catalog provider in server.ts) — no other file hardcodes the set.
export const SUPPORTED_CONVENTION_SCOPES = ['project', 'conductor'];
const PLANNED_CONVENTION_SCOPES = ['workspace'];
const quotedScopes = SUPPORTED_CONVENTION_SCOPES.map(s => `"${s}"`).join(', ');

// `conventions` (project-convention fragments, optionally carrying a one-time
// scaffold facet), `roles` and `playbooks` are active pluginApi:1 capabilities
// that require no backend, so a contributions-only plugin is valid. `menuItems`
// needs a frontend: its buttons open that frontend. `claudePlugin` and
// `runCode` (members a run_code program calls as `cc.<ns>.<name>()`, served by one
// module) are likewise backend-free. `handles` (the `#open/<kind>/` link kinds
// the plugin offers to open) needs a backend: cc asks it over HTTP.
const KNOWN_TOP_KEYS = new Set(['id', 'name', 'version', 'pluginApi', 'backend', 'frontend', 'mcp', 'conventions', 'roles', 'playbooks', 'claudePlugin', 'runCode', 'menuItems', 'handles']);

export const MENU_ITEMS_MAX = 8;
export const MENU_LABEL_MAX = 40;
export const MENU_PATH_MAX = 200;
const MENU_ITEM_SCOPES = ['project', 'worktree'] as const;
// RFC 3986 path characters only: no '%', '?', '#', '\', whitespace or control
// characters. A flat class, never a nested repeat (which can backtrack).
const MENU_PATH_RE = /^\/[A-Za-z0-9\-._~!$&'()*+,;=:@\/]*$/;
const PATH_RULE = `no '//', '.' or '..' segment, '?', '#', '%', '\\' or whitespace; max ${MENU_PATH_MAX} chars`;

// The path rule `menuItems[].path` and `handles[].endpoint` share: '/'-led, RFC
// 3986 path characters only, no '//' and no '.'/'..' segment.
function isPluginPath(p: unknown): p is string {
  return typeof p === 'string' && p.length <= MENU_PATH_MAX && MENU_PATH_RE.test(p)
    && !p.includes('//') && !p.split('/').some(seg => seg === '.' || seg === '..');
}


// ── Normalized manifest shapes ─────────────────────────────────────────────

export interface ConventionEntry {
  slug: string;
  name: string;
  description: string;
  file?: string;
  scope: string;
  scaffold?: { text: string } | { file: string };
}

export interface PluginRole {
  slug: string;
  name: string;
  binding: TierBinding | BackendBinding | null;
}

// A playbook graph file. `body` is the file's raw text, attached by
// readManifest only — validateManifest stays pure and never sets it. It is not
// parsed here: parsing and graph validation belong to the shared playbook
// loader (loadPlaybooks in src/playbooks.ts).
export interface PluginPlaybook {
  slug: string;
  file: string;
  body?: string;
}

export interface PluginBackend {
  start: string;
  healthPath?: string;
  readyWhen?: string;
}

export interface PluginFrontend {
  path: string;
  navLabel: string;
  keepAlive: boolean;
  icon?: PluginIconName;
  category?: string;
}

export interface PluginMcpTool {
  name: string;
  description: string;
  inputSchema: unknown;
  // Present only when declared: the tool is then served in json format too
  // (src/plugins/mcpBridge.ts); without it the tool is text-only.
  outputSchema?: Record<string, unknown>;
  // Who is offered the tool (src/mcp/toolAudience.ts); `all` when omitted.
  audience: ToolAudience;
}

interface PluginMcpBase {
  endpoint: string;
  timeoutMs: number;
}

// Exactly one tool source: the static `tools` list, or `toolsEndpoint` — a
// backend path cc asks for the set once per start (docs/plugins/tools.md →
// "Dynamic tools (reported by the backend)").
export type PluginMcp = PluginMcpBase & ({ tools: PluginMcpTool[] } | { toolsEndpoint: string });

// The tool set a plugin serves right now: the manifest's static list, or the
// set its backend last reported. What the MCP bridge consumes.
export type ResolvedPluginMcp = PluginMcpBase & { tools: PluginMcpTool[] };

// The backend path a dynamic-tools manifest names, else null.
export function dynamicToolsEndpoint(m: PluginManifest | null | undefined): string | null {
  const mcp = m?.mcp;
  return mcp && 'toolsEndpoint' in mcp ? mcp.toolsEndpoint : null;
}

export interface PluginMenuItem {
  label: string;
  scope: (typeof MENU_ITEM_SCOPES)[number];
  path: string;
}

export interface PluginHandle {
  kind: LinkKind;
  endpoint: string;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  pluginApi: number;
  backend?: PluginBackend;
  frontend?: PluginFrontend;
  mcp?: PluginMcp;
  conventions?: ConventionEntry[];
  roles?: PluginRole[];
  playbooks?: PluginPlaybook[];
  claudePlugin?: string;
  runCode?: { module: string; members: RunCodeMember[] };
  menuItems?: PluginMenuItem[];
  handles?: PluginHandle[];
}

// Which checkout of a plugin's project a manifest is read from — the main
// clone or one of its worktrees. Lives here, the dependency leaf of
// src/plugins/, because the registry, its persistence store and its row
// view-model all need it and none of them may import each other's types.
export type ManifestSource = { type: 'main' } | { type: 'worktree'; name: string };

export type ReadManifestResult =
  | null
  | { manifest: PluginManifest; warnings: string[] }
  | { errors: string[]; incompatible?: boolean; id?: string };

// Result: null (no manifest file) | { manifest, warnings } | { errors, incompatible? }
// `system` is the System the checkout lives on. A plugin lives in a PROJECT, so
// its manifest and its fragment files are project-scoped I/O and must be read
// through the project's System: a bare local read against a remote project's
// path does not fail — it reads THIS machine's file at that path and succeeds,
// registering a plugin that is not there.
export async function readManifest(system: System, dir: string): Promise<ReadManifestResult> {
  const file = path.join(dir, MANIFEST_FILENAME);
  let raw: string;
  try { raw = await system.readFile(file); }
  catch (e) {
    if ((e as { code?: unknown }).code === 'ENOENT') return null;
    return { errors: [`manifest unreadable: ${(e as Error).message}`] };
  }
  let json: unknown;
  try { json = JSON.parse(raw); }
  catch (e) { return { errors: [`manifest is not valid JSON: ${(e as Error).message}`] }; }
  const result = validateManifest(json);
  if (result && 'manifest' in result) {
    // Fragment file refs are validated for shape in validateManifest; existence
    // is checked here (we have the checkout dir) — a stale path is a load-time
    // error, consistent with the module's strict-at-load stance.
    const fileErrors = await checkFragmentFiles(system, dir, result.manifest);
    if (fileErrors.length > 0) return { errors: fileErrors, id: result.manifest.id };
    const withBodies = await readPlaybookBodies(system, dir, result.manifest);
    if ('errors' in withBodies) return { errors: withBodies.errors, id: result.manifest.id };
    return { manifest: withBodies.manifest, warnings: result.warnings };
  }
  return result;
}

// Playbook bodies are read HERE, once per manifest read, rather than lazily per
// use like convention fragments: loadPlaybooks() runs on every governed MCP
// call, so a per-call read through a remote System would cost a round trip each
// time and would make a live run's playbook vanish during an outage. A body
// read here stays coherent with the manifest that declared it, and refreshes
// whenever the manifest is re-read.
async function readPlaybookBodies(
  system: System, dir: string, manifest: PluginManifest,
): Promise<{ manifest: PluginManifest } | { errors: string[] }> {
  if (!manifest.playbooks) return { manifest };
  const errors: string[] = [];
  const playbooks: PluginPlaybook[] = [];
  for (const p of manifest.playbooks) {
    try {
      playbooks.push({ ...p, body: await system.readFile(path.join(dir, p.file)) });
    } catch (e) {
      errors.push((e as { code?: unknown }).code === 'ENOENT'
        ? `playbooks '${p.slug}' file '${p.file}' not found`
        : `playbooks '${p.slug}' file '${p.file}' unreadable: ${(e as Error).message}`);
    }
  }
  if (errors.length > 0) return { errors };
  return { manifest: { ...manifest, playbooks } };
}

// Verify every convention fragment / scaffold-facet `file` ref resolves to a
// file under `dir`, and that every fragment `file`'s skill marker (if any)
// parses — a malformed one makes the plugin `invalid` at load rather than
// shipping half a convention. Only a PARSE error does: a fragment that exists
// but cannot be read right now (EACCES, a transient System error) loads, and is
// skipped with a warning at compose time like any unreadable body. Returns a
// (possibly empty) list of errors.
async function checkFragmentFiles(system: System, dir: string, manifest: PluginManifest): Promise<string[]> {
  const refs: Array<[string, string, boolean]> = [];
  for (const g of manifest.conventions ?? []) {
    if (g.file) refs.push([`conventions '${g.slug}' file`, g.file, true]);
    if (g.scaffold && 'file' in g.scaffold) refs.push([`conventions '${g.slug}' scaffold file`, g.scaffold.file, false]);
  }
  if (manifest.runCode) refs.push(['runCode.module', manifest.runCode.module, false]);
  const errors: string[] = [];
  for (const [label, rel, fragment] of refs) {
    const abs = path.join(dir, rel);
    if (!(await system.stat(abs))) { errors.push(`${label} '${rel}' not found`); continue; }
    if (!fragment) continue;
    let text: string;
    try { text = await system.readFile(abs); }
    catch { continue; }
    try { splitSkillPart(text); }
    catch (e) { errors.push(`${label} '${rel}': ${(e as Error).message}`); }
  }
  return errors;
}

// → { manifest } (normalized, defaults applied) or { errors: [..], incompatible? }.
// `incompatible: true` marks the one discovery state the UI renders
// differently from plain `invalid` (a valid manifest for a pluginApi we
// don't speak).
export function validateManifest(json: unknown): ReadManifestResult {
  const errors: string[] = [];
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    return { errors: ['manifest must be a JSON object'] };
  }
  const raw = json as Record<string, unknown>;

  for (const k of Object.keys(raw)) {
    if (!KNOWN_TOP_KEYS.has(k)) errors.push(`unknown key '${k}'`);
  }

  if (!isSlug(raw.id)) {
    errors.push(`'id' is required and must match ${SLUG_RE.source} (max ${SLUG_MAX} chars)`);
  }
  if (typeof raw.name !== 'string' || raw.name.trim() === '') {
    errors.push("'name' is required (non-empty string)");
  }
  if (typeof raw.version !== 'string' || raw.version.trim() === '') {
    errors.push("'version' is required (non-empty string)");
  }

  if (!Number.isInteger(raw.pluginApi)) {
    errors.push("'pluginApi' is required (integer)");
  } else if (!SUPPORTED_PLUGIN_APIS.includes(raw.pluginApi as number)) {
    return { errors: [`unsupported pluginApi ${raw.pluginApi} (conductor supports: ${SUPPORTED_PLUGIN_APIS.join(', ')})`], incompatible: true, id: displayId(raw) };
  }

  const backend = validateBackend(raw.backend, errors);
  const warnings: string[] = [];
  const frontend = validateFrontend(raw.frontend, backend, raw.name, errors, warnings);
  const mcp = validateMcp(raw.mcp, backend, errors);
  const conventions = validateConventions(raw.conventions, errors);
  const roles = validateRoles(raw.roles, errors);
  const playbooks = validatePlaybooks(raw.playbooks, errors);
  const claudePlugin = validateClaudePlugin(raw.claudePlugin, errors);
  const runCode = validateRunCode(raw.runCode, mcp, errors);
  const menuItems = validateMenuItems(raw.menuItems, frontend, errors);
  const handles = validateHandles(raw.handles, backend, errors);

  if (errors.length > 0) return { errors, id: displayId(raw) };
  return {
    manifest: {
      id: typeof raw.id === 'string' ? raw.id : '',
      name: typeof raw.name === 'string' ? raw.name.trim() : '',
      version: typeof raw.version === 'string' ? raw.version.trim() : '',
      pluginApi: raw.pluginApi as number,
      ...(backend ? { backend } : {}),
      ...(frontend ? { frontend } : {}),
      ...(mcp ? { mcp } : {}),
      ...(conventions ? { conventions } : {}),
      ...(roles ? { roles } : {}),
      ...(playbooks ? { playbooks } : {}),
      ...(claudePlugin !== undefined ? { claudePlugin } : {}),
      ...(runCode ? { runCode } : {}),
      ...(menuItems ? { menuItems } : {}),
      ...(handles ? { handles } : {}),
    },
    warnings,
  };
}

// claudePlugin: OPTIONAL string — a path relative to the cc plugin root pointing
// at a Claude Code plugin root (a dir directly containing
// `.claude-plugin/plugin.json`; skills resolve at `<root>/skills/<name>/SKILL.md`).
// `"."` makes the cc plugin root itself the CC root. Shape-only here (relative,
// no `..`, no leading '/'); the `.claude-plugin/plugin.json` existence check runs
// at launch/resolve time (registry.claudePluginDirs) so a missing target warns +
// drops the flag rather than invalidating the plugin. Returns the string or
// undefined. Kept a string for now — `claudePluginPaths()` is the single accessor,
// so widening to `string | string[]` later is non-breaking.
function validateClaudePlugin(value: unknown, errors: string[]): string | undefined {
  return validateRelativePath('claudePlugin', value, errors);
}

// The shared shape check for a manifest key naming a path inside the plugin
// checkout: a non-empty string, trimmed, relative, with no `..` segment.
function validateRelativePath(key: string, value: unknown, errors: string[]): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    errors.push(`'${key}' must be a non-empty relative path`);
    return undefined;
  }
  const trimmed = value.trim();
  // Segment-level `..` check so a legitimate component like `data..v2` is fine —
  // only a real `..` path segment is a traversal.
  if (trimmed.startsWith('/') || path.isAbsolute(trimmed) || trimmed.split(/[\\/]/).includes('..')) {
    errors.push(`'${key}' must be a relative path with no '..' segment`);
    return undefined;
  }
  return trimmed;
}

// runCode: OPTIONAL `{ module, members }` — named members of the plugin's own
// namespace that a run_code program calls as `cc.<ns>.<name>(args)`. One ES
// module (a relative path, the claudePlugin rules, `.mjs`/`.js`; existence is
// checked at load by checkFragmentFiles) backs them all. Each member is
// described like an mcp tool: description, inputSchema (required, the tool
// subset) and an optional outputSchema (the tool rule). A member named like one
// of this plugin's own mcp tools is refused, so `<id>__<name>` has one meaning.
// docs/plugins/manifest.md → `runCode` is the contract.
const RUN_CODE_MEMBER_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function validateRunCode(value: unknown, mcp: PluginMcp | null, errors: string[]): PluginManifest['runCode'] | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    errors.push("'runCode' must be an object");
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    if (!['module', 'members'].includes(k)) errors.push(`unknown key 'runCode.${k}'`);
  }
  let module: string | undefined;
  if (rec.module === undefined) errors.push("'runCode.module' is required (relative path)");
  else {
    module = validateRelativePath('runCode.module', rec.module, errors);
    if (module !== undefined && !/\.(mjs|js)$/.test(module)) {
      errors.push("'runCode.module' must end with '.mjs' or '.js'");
      module = undefined;
    }
  }
  const members: RunCodeMember[] = [];
  if (!Array.isArray(rec.members) || rec.members.length === 0) {
    errors.push("'runCode.members' is required (non-empty array)");
  } else {
    // A dynamic manifest has no static names; a reported set is checked
    // against these members when it arrives (validateToolsReport).
    const toolNames = new Set((mcp && 'tools' in mcp ? mcp.tools : []).map(t => t.name));
    const seen = new Set<string>();
    rec.members.forEach((m, i) => {
      const label = `runCode.members[${i}]`;
      if (typeof m !== 'object' || m === null || Array.isArray(m)) { errors.push(`'${label}' must be an object`); return; }
      const member = m as Record<string, unknown>;
      for (const k of Object.keys(member)) {
        if (!['name', 'description', 'inputSchema', 'outputSchema'].includes(k)) errors.push(`unknown key '${label}.${k}'`);
      }
      if (typeof member.name !== 'string' || !RUN_CODE_MEMBER_NAME_RE.test(member.name) || member.name === 'then' || Object.hasOwn(Object.prototype, member.name)) {
        errors.push(`'${label}.name' is required and must match ${RUN_CODE_MEMBER_NAME_RE.source} (not 'then' or an Object.prototype property name)`);
      } else if (seen.has(member.name)) {
        errors.push(`duplicate runCode member '${member.name}'`);
      } else {
        seen.add(member.name);
        if (toolNames.has(member.name)) errors.push(`'${label}.name' '${member.name}' is also an mcp tool of this plugin`);
      }
      if (typeof member.description !== 'string' || member.description.trim() === '') {
        errors.push(`'${label}.description' is required (non-empty string)`);
      }
      checkSchemaSubset(member.inputSchema, `${label}.inputSchema`, errors);
      const outputSchema = checkOutputSchema(member.outputSchema, `${label}.outputSchema`, errors);
      members.push({
        name: typeof member.name === 'string' ? member.name : '',
        description: typeof member.description === 'string' ? member.description : '',
        inputSchema: member.inputSchema,
        ...(outputSchema ? { outputSchema } : {}),
      });
    });
  }
  return module !== undefined && members.length > 0 ? { module, members } : undefined;
}

// The one accessor consumers use to read a manifest's Claude Code plugin roots.
// Today `claudePlugin` is a single string → `[]` | `[str]`; widening the field to
// `string | string[]` later only touches validateClaudePlugin + this function.
export function claudePluginPaths(manifest: PluginManifest | null | undefined): string[] {
  return manifest?.claudePlugin ? [manifest.claudePlugin] : [];
}

// A plugin-relative fragment path: must be a relative path ending in `ext`
// (`.md` for convention fragments, `.json` for playbooks) with no `..` segment
// and no leading '/'. Resolved against the plugin checkout at read time.
function validateFragmentPath(value: unknown, label: string, errors: string[], ext = '.md'): boolean {
  if (typeof value !== 'string' || value.trim() === '') {
    errors.push(`'${label}' is required (relative ${ext} path)`);
    return false;
  }
  if (value.startsWith('/') || value.includes('..') || path.isAbsolute(value)) {
    errors.push(`'${label}' must be a relative path with no '..' segment`);
    return false;
  }
  if (!value.endsWith(ext)) {
    errors.push(`'${label}' must end with '${ext}'`);
    return false;
  }
  return true;
}

// conventions: [{ slug, name, description, scope, file?, scaffold? }] —
// convention entries contributed to a Conventions catalog (namespaced
// <plugin-id>/<slug> there). `scope` is required and routes the entry to its
// catalog (see SUPPORTED_CONVENTION_SCOPES). An entry may carry a fragment
// (`file`) and/or a one-time setup directive (`scaffold`, project scope only — no catalog
// outside project creation consumes it),
// but MUST carry at least one of the two. No backend required. Returns a
// normalized array or null.
function validateConventions(g: unknown, errors: string[]): ConventionEntry[] | null {
  if (g === undefined) return null;
  if (!Array.isArray(g) || g.length === 0) {
    errors.push("'conventions' must be a non-empty array");
    return null;
  }
  const out: ConventionEntry[] = [];
  const seen = new Set<string>();
  g.forEach((entry, i) => {
    const label = `conventions[${i}]`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      errors.push(`'${label}' must be an object`);
      return;
    }
    const e = entry as Record<string, unknown>;
    for (const k of Object.keys(e)) {
      if (!['slug', 'name', 'description', 'file', 'scope', 'scaffold'].includes(k)) errors.push(`unknown key '${label}.${k}'`);
    }
    if (!isSlug(e.slug)) {
      errors.push(`'${label}.slug' is required and must match ^[a-z][a-z0-9-]*$ (max 40 chars)`);
    } else if (seen.has(e.slug)) {
      errors.push(`duplicate convention slug '${e.slug}'`);
    } else {
      seen.add(e.slug);
    }
    if (typeof e.name !== 'string' || e.name.trim() === '') errors.push(`'${label}.name' is required (non-empty string)`);
    if (typeof e.description !== 'string' || e.description.trim() === '') errors.push(`'${label}.description' is required (non-empty string)`);
    // `file` is optional; validate its shape only when present.
    if (e.file !== undefined) validateFragmentPath(e.file, `${label}.file`, errors);
    const scaffold = validateScaffoldFacet(e.scaffold, label, errors);
    // At least one of fragment / scaffold must be present.
    if (e.file === undefined && e.scaffold === undefined) {
      errors.push(`'${label}' requires at least one of 'file' or 'scaffold'`);
    }
    validateConventionScope(e.scope, label, errors);
    out.push({
      slug: typeof e.slug === 'string' ? e.slug : '',
      name: typeof e.name === 'string' ? e.name.trim() : '',
      description: typeof e.description === 'string' ? e.description.trim() : '',
      ...(typeof e.file === 'string' ? { file: e.file } : {}),
      scope: typeof e.scope === 'string' ? e.scope : '',
      ...(scaffold ? { scaffold } : {}),
    });
  });
  return out;
}

// scaffold facet: { text | file } — a one-time project-setup directive body via
// exactly one of inline `text` or a fragment `file`. Optional; validated only
// when present. Returns the normalized facet ({text}|{file}) or null.
function validateScaffoldFacet(scaffold: unknown, label: string, errors: string[]): { text: string } | { file: string } | null {
  if (scaffold === undefined) return null;
  const sl = `${label}.scaffold`;
  if (typeof scaffold !== 'object' || scaffold === null || Array.isArray(scaffold)) {
    errors.push(`'${sl}' must be an object`);
    return null;
  }
  const s = scaffold as Record<string, unknown>;
  for (const k of Object.keys(s)) {
    if (!['text', 'file'].includes(k)) errors.push(`unknown key '${sl}.${k}'`);
  }
  const hasText = s.text !== undefined;
  const hasFile = s.file !== undefined;
  if (hasText === hasFile) {
    errors.push(`'${sl}' requires exactly one of 'text' or 'file'`);
    return null;
  }
  if (hasText) {
    if (typeof s.text !== 'string' || s.text.trim() === '') {
      errors.push(`'${sl}.text' must be a non-empty string`);
      return null;
    }
    return { text: s.text };
  }
  if (!validateFragmentPath(s.file, `${sl}.file`, errors)) return null;
  return { file: s.file as string };
}

// Required, explicit scope. A recognised-but-not-yet-wired scope gets a specific
// message; anything else gets the standard invalid-enum error.
function validateConventionScope(scope: unknown, label: string, errors: string[]): void {
  if (typeof scope !== 'string' || scope === '') {
    errors.push(`'${label}.scope' is required (one of: ${SUPPORTED_CONVENTION_SCOPES.join(', ')})`);
    return;
  }
  if (SUPPORTED_CONVENTION_SCOPES.includes(scope)) return;
  if (PLANNED_CONVENTION_SCOPES.includes(scope)) {
    const verb = SUPPORTED_CONVENTION_SCOPES.length === 1 ? 'is' : 'are';
    errors.push(`scope "${scope}" not yet supported (only ${quotedScopes} ${verb} currently accepted)`);
  } else {
    errors.push(`'${label}.scope' must be one of: ${SUPPORTED_CONVENTION_SCOPES.join(', ')}`);
  }
}

// roles: [{ slug, name, binding }] — plugin-owned roles, surfaced namespaced
// <plugin-id>/<slug> and resolvable anywhere built-in roles are. A role is a
// named model-binding indirection only (no persona/system-prompt — parity with
// built-in roles). Live-derived from enabled plugins, so no backend is required.
// Returns a normalized array or null.
function validateRoles(roles: unknown, errors: string[]): PluginRole[] | null {
  if (roles === undefined) return null;
  if (!Array.isArray(roles) || roles.length === 0) {
    errors.push("'roles' must be a non-empty array");
    return null;
  }
  const out: PluginRole[] = [];
  const seen = new Set<string>();
  roles.forEach((entry, i) => {
    const label = `roles[${i}]`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      errors.push(`'${label}' must be an object`);
      return;
    }
    const e = entry as Record<string, unknown>;
    for (const k of Object.keys(e)) {
      if (!['slug', 'name', 'binding'].includes(k)) errors.push(`unknown key '${label}.${k}'`);
    }
    if (!isSlug(e.slug)) {
      errors.push(`'${label}.slug' is required and must match ^[a-z][a-z0-9-]*$ (max 40 chars)`);
    } else if (seen.has(e.slug)) {
      errors.push(`duplicate role slug '${e.slug}'`);
    } else {
      seen.add(e.slug);
    }
    if (typeof e.name !== 'string' || e.name.trim() === '') errors.push(`'${label}.name' is required (non-empty string)`);
    const binding = validateRoleBinding(e.binding, label, errors);
    out.push({
      slug: typeof e.slug === 'string' ? e.slug : '',
      name: typeof e.name === 'string' ? e.name.trim() : '',
      binding,
    });
  });
  return out;
}

// playbooks: [{ slug, file }] — playbook graphs surfaced namespaced
// <plugin-id>/<slug> by the shared loader. No `name`/`description` here: the
// body owns them, as a built-in's does, and restating them would be a second
// source. Shape-only; the file is read by readManifest, and the graph is
// validated by loadPlaybooks (src/playbooks.ts), where a bad graph rejects only
// that playbook. No backend required. Returns a normalized array or null.
function validatePlaybooks(playbooks: unknown, errors: string[]): PluginPlaybook[] | null {
  if (playbooks === undefined) return null;
  if (!Array.isArray(playbooks) || playbooks.length === 0) {
    errors.push("'playbooks' must be a non-empty array");
    return null;
  }
  const out: PluginPlaybook[] = [];
  const seen = new Set<string>();
  playbooks.forEach((entry, i) => {
    const label = `playbooks[${i}]`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      errors.push(`'${label}' must be an object`);
      return;
    }
    const e = entry as Record<string, unknown>;
    for (const k of Object.keys(e)) {
      if (!['slug', 'file'].includes(k)) errors.push(`unknown key '${label}.${k}'`);
    }
    if (!isSlug(e.slug)) {
      errors.push(`'${label}.slug' is required and must match ^[a-z][a-z0-9-]*$ (max 40 chars)`);
    } else if (seen.has(e.slug)) {
      errors.push(`duplicate playbook slug '${e.slug}'`);
    } else {
      seen.add(e.slug);
    }
    validateFragmentPath(e.file, `${label}.file`, errors, '.json');
    out.push({
      slug: typeof e.slug === 'string' ? e.slug : '',
      file: typeof e.file === 'string' ? e.file : '',
    });
  });
  return out;
}

// menuItems: [{ label, scope, path }] — buttons in the sidebar's project and
// worktree ⋮ menus that open the plugin's frontend at `path`. Requires a
// frontend. `path` stays inside /plugins/<id>/: the host appends the only query,
// so no '%', '?', '#', '//' or '.'/'..' segment is accepted. Returns a
// normalized array or null.
function validateMenuItems(value: unknown, frontend: PluginFrontend | null, errors: string[]): PluginMenuItem[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length === 0) {
    errors.push("'menuItems' must be a non-empty array");
    return null;
  }
  if (value.length > MENU_ITEMS_MAX) {
    errors.push(`'menuItems' allows at most ${MENU_ITEMS_MAX} entries`);
    return null;
  }
  if (!frontend) {
    errors.push("'menuItems' requires 'frontend'");
    return null;
  }
  const out: PluginMenuItem[] = [];
  value.forEach((entry, i) => {
    const label = `menuItems[${i}]`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      errors.push(`'${label}' must be an object`);
      return;
    }
    const e = entry as Record<string, unknown>;
    for (const k of Object.keys(e)) {
      if (!['label', 'scope', 'path'].includes(k)) errors.push(`unknown key '${label}.${k}'`);
    }
    const text = typeof e.label === 'string' ? e.label.trim() : '';
    if (text === '' || text.length > MENU_LABEL_MAX) {
      errors.push(`'${label}.label' is required (non-empty string, max ${MENU_LABEL_MAX} chars)`);
    }
    const scope = MENU_ITEM_SCOPES.find(s => s === e.scope);
    if (!scope) errors.push(`'${label}.scope' must be one of: ${MENU_ITEM_SCOPES.join(', ')}`);
    const p = e.path;
    const pathOk = isPluginPath(p);
    if (!pathOk) errors.push(`'${label}.path' must be a '/'-led path inside the plugin's frontend (${PATH_RULE})`);
    if (text !== '' && scope && pathOk) out.push({ label: text, scope, path: p });
  });
  return out;
}

// handles: [{ kind, endpoint }] — the `#open/<kind>/` link kinds this plugin
// offers to open, each asked at `endpoint` on its backend (both the query and
// the open phase; src/links/handlers.ts). Requires a backend. `kind` must be in
// cc's registry (shared/linkKinds.ts LINK_KINDS) and appear once. Returns a
// normalized array or null. docs/plugins/manifest.md → `handles` is the contract.
function validateHandles(value: unknown, backend: PluginBackend | null, errors: string[]): PluginHandle[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length === 0) {
    errors.push("'handles' must be a non-empty array");
    return null;
  }
  if (!backend) {
    errors.push("'handles' requires 'backend'");
    return null;
  }
  const out: PluginHandle[] = [];
  const seen = new Set<string>();
  value.forEach((entry, i) => {
    const label = `handles[${i}]`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      errors.push(`'${label}' must be an object`);
      return;
    }
    const e = entry as Record<string, unknown>;
    for (const k of Object.keys(e)) {
      if (!['kind', 'endpoint'].includes(k)) errors.push(`unknown key '${label}.${k}'`);
    }
    const kind = typeof e.kind === 'string' && linkKind(e.kind) ? e.kind as LinkKind : null;
    if (!kind) errors.push(`'${label}.kind' must be one of: ${Object.keys(LINK_KINDS).join(', ')}`);
    else if (seen.has(kind)) errors.push(`duplicate handles kind '${kind}'`);
    else seen.add(kind);
    const endpoint = e.endpoint;
    if (!isPluginPath(endpoint)) errors.push(`'${label}.endpoint' must be a '/'-led path on the backend (${PATH_RULE})`);
    else if (kind) out.push({ kind, endpoint });
  });
  return out;
}

// A plugin role binding: {kind:'tier', tier} (a known capability tier) or
// {backend:'claude', model} (a known Claude version id). Any OTHER backend is
// user-local — its rows and models exist only in this user's settings — so a
// plugin can't bind to one. Validated against the shared modelVersions catalog
// at load — an unknown tier/model marks the plugin invalid. This is a load-TIME
// check only: the catalog can move on afterwards (a Claude version retired), so
// resolveRoleBackend (appSettings.ts) re-guards a claude model at resolve time
// and falls back rather than spawn a dead id. Returns the normalized binding or
// null.
//
// LEGACY SHAPE, TRANSLATED ON READ: before the backend registry a concrete binding
// was `{kind:'claude', model}`. A manifest is an EXTERNAL format — it lives in a
// third-party repo we can't migrate (the same carve-out the no-read-time-back-compat
// rule makes for the Claude CLI's jsonls), and rejecting it would mark the whole
// plugin invalid on upgrade. So `kind:'claude'` is accepted and normalized to
// `backend:'claude'`. `kind:<anything else>` stays rejected: those backends are
// user-local, exactly as before.
function validateRoleBinding(b: unknown, label: string, errors: string[]): PluginRole['binding'] {
  const bl = `${label}.binding`;
  if (typeof b !== 'object' || b === null || Array.isArray(b)) {
    errors.push(`'${bl}' is required (object {kind:'tier',tier} or {backend:'claude',model})`);
    return null;
  }
  const rec = b as Record<string, unknown>;
  if (rec.kind === 'tier') {
    for (const k of Object.keys(rec)) {
      if (!['kind', 'tier'].includes(k)) errors.push(`unknown key '${bl}.${k}'`);
    }
    if (!isKnownTier(rec.tier)) {
      errors.push(`'${bl}.tier' must be a known capability tier`);
      return null;
    }
    return { kind: 'tier', tier: rec.tier };
  }
  // `backend` (current) or `kind` (legacy pre-registry) may name the backend.
  const backendKey = rec.backend !== undefined ? 'backend' : (rec.kind !== undefined ? 'kind' : null);
  if (backendKey) {
    for (const k of Object.keys(rec)) {
      if (![backendKey, 'model'].includes(k)) errors.push(`unknown key '${bl}.${k}'`);
    }
    if (rec[backendKey] !== CLAUDE_BACKEND_ID) {
      errors.push(`'${bl}.${backendKey}' must be '${CLAUDE_BACKEND_ID}' — other backends are user-local`);
      return null;
    }
    if (!isKnownClaudeModel(rec.model)) errors.push(`'${bl}.model' must be a known Claude model id`);
    return { backend: CLAUDE_BACKEND_ID, model: typeof rec.model === 'string' ? rec.model : '' };
  }
  errors.push(`'${bl}' must be {kind:'tier',tier} or {backend:'claude',model}`);
  return null;
}

// Best-effort id for listing an invalid/incompatible manifest.
function displayId(json: Record<string, unknown>): string | undefined {
  return typeof json.id === 'string' && json.id !== '' ? json.id : undefined;
}

function validateBackend(b: unknown, errors: string[]): PluginBackend | null {
  if (b === undefined) return null;
  if (typeof b !== 'object' || b === null || Array.isArray(b)) {
    errors.push("'backend' must be an object");
    return null;
  }
  const rec = b as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    if (!['start', 'healthPath', 'readyWhen'].includes(k)) errors.push(`unknown key 'backend.${k}'`);
  }
  if (typeof rec.start !== 'string' || rec.start.trim() === '') {
    errors.push("'backend.start' is required (non-empty command string)");
  }
  if (rec.healthPath !== undefined && (typeof rec.healthPath !== 'string' || !rec.healthPath.startsWith('/'))) {
    errors.push("'backend.healthPath' must be a path starting with '/'");
  }
  if (rec.readyWhen !== undefined) {
    if (typeof rec.readyWhen !== 'string' || rec.readyWhen === '') {
      errors.push("'backend.readyWhen' must be a non-empty regex string");
    } else {
      try { new RegExp(rec.readyWhen); }
      catch (e) { errors.push(`'backend.readyWhen' is not a valid regex: ${(e as Error).message}`); }
    }
  }
  return {
    start: typeof rec.start === 'string' ? rec.start.trim() : '',
    ...(typeof rec.healthPath === 'string' ? { healthPath: rec.healthPath } : {}),
    ...(typeof rec.readyWhen === 'string' ? { readyWhen: rec.readyWhen } : {}),
  };
}

function validateFrontend(f: unknown, backend: PluginBackend | null, name: unknown, errors: string[], warnings: string[]): PluginFrontend | null {
  if (f === undefined) return null;
  if (typeof f !== 'object' || f === null || Array.isArray(f)) {
    errors.push("'frontend' must be an object");
    return null;
  }
  const rec = f as Record<string, unknown>;
  if (!backend) errors.push("'frontend' requires 'backend'");
  for (const k of Object.keys(rec)) {
    if (!['path', 'navLabel', 'keepAlive', 'icon', 'category'].includes(k)) errors.push(`unknown key 'frontend.${k}'`);
  }
  if (rec.path !== undefined && (typeof rec.path !== 'string' || !rec.path.startsWith('/'))) {
    errors.push("'frontend.path' must be a path starting with '/'");
  }
  if (rec.navLabel !== undefined && (typeof rec.navLabel !== 'string' || rec.navLabel.trim() === '')) {
    errors.push("'frontend.navLabel' must be a non-empty string");
  }
  if (rec.keepAlive !== undefined && typeof rec.keepAlive !== 'boolean') {
    errors.push("'frontend.keepAlive' must be a boolean");
  }
  let icon: PluginIconName | undefined;
  if (rec.icon !== undefined) {
    if (typeof rec.icon !== 'string' || rec.icon.trim() === '') errors.push("'frontend.icon' must be a non-empty string");
    else if ((PLUGIN_ICONS as readonly string[]).includes(rec.icon)) icon = rec.icon as PluginIconName;
    else warnings.push(`'frontend.icon' "${rec.icon}" is not a built-in icon of this cc; the generic plug is shown`);
  }
  let category: string | undefined;
  if (rec.category !== undefined) {
    if (typeof rec.category !== 'string' || rec.category.trim() === '') errors.push("'frontend.category' must be a non-empty string");
    else category = rec.category.trim().replace(/\s+/g, ' ');
  }
  return {
    path: typeof rec.path === 'string' ? rec.path : '/',
    navLabel: typeof rec.navLabel === 'string' && rec.navLabel.trim() !== '' ? rec.navLabel.trim() : (typeof name === 'string' ? name.trim() : ''),
    keepAlive: rec.keepAlive === true,
    ...(icon !== undefined ? { icon } : {}),
    ...(category !== undefined ? { category } : {}),
  };
}

function validateMcp(m: unknown, backend: PluginBackend | null, errors: string[]): PluginMcp | null {
  if (m === undefined) return null;
  if (typeof m !== 'object' || m === null || Array.isArray(m)) {
    errors.push("'mcp' must be an object");
    return null;
  }
  const rec = m as Record<string, unknown>;
  if (!backend) errors.push("'mcp' requires 'backend'");
  for (const k of Object.keys(rec)) {
    if (!['endpoint', 'scope', 'timeoutMs', 'tools', 'toolsEndpoint'].includes(k)) errors.push(`unknown key 'mcp.${k}'`);
  }
  if (typeof rec.endpoint !== 'string' || !rec.endpoint.startsWith('/')) {
    errors.push("'mcp.endpoint' is required and must be a path starting with '/'");
  }
  // `mcp.scope` is TOLERATED AND DROPPED. It stays in the accepted-key list
  // above for one concrete reason: code-hub's conductor.plugin.json ships
  // `"scope": "project"`, and rejecting the key would stop that plugin loading.
  // Its VALUE is read nowhere — per-tool visibility is `audience`
  // (src/mcp/toolAudience.ts) — so it is not normalized onto PluginMcp and not
  // enum-checked either: telling an author `"porject"` is invalid would imply
  // the value means something.
  let timeoutMs = MCP_TIMEOUT_DEFAULT;
  if (rec.timeoutMs !== undefined) {
    if (!Number.isInteger(rec.timeoutMs) || (rec.timeoutMs as number) <= 0) {
      errors.push("'mcp.timeoutMs' must be a positive integer");
    } else {
      timeoutMs = Math.min(rec.timeoutMs as number, MCP_TIMEOUT_CAP);
    }
  }
  const base = { endpoint: typeof rec.endpoint === 'string' ? rec.endpoint : '/', timeoutMs };
  if (rec.tools !== undefined && rec.toolsEndpoint !== undefined) {
    errors.push("'mcp.tools' and 'mcp.toolsEndpoint' are mutually exclusive — declare one");
    return { ...base, tools: [] };
  }
  if (rec.toolsEndpoint !== undefined) {
    if (!isPluginPath(rec.toolsEndpoint)) {
      errors.push(`'mcp.toolsEndpoint' must be a '/'-led path on the backend (${PATH_RULE})`);
      return { ...base, toolsEndpoint: '/' };
    }
    return { ...base, toolsEndpoint: rec.toolsEndpoint };
  }
  if (rec.tools === undefined) {
    errors.push("'mcp' needs exactly one of 'tools' (static) or 'toolsEndpoint' (reported by the backend)");
    return { ...base, tools: [] };
  }
  return { ...base, tools: validateToolList(rec.tools, 'mcp.tools', errors, { allowEmpty: false }) };
}

// One tool list, static (`mcp.tools`) or reported by a backend (`tools`): the
// same rules for both, errors labelled under `label`. A static list must be
// non-empty; a reported one may be empty.
function validateToolList(list: unknown, label: string, errors: string[], { allowEmpty }: { allowEmpty: boolean }): PluginMcpTool[] {
  const tools: PluginMcpTool[] = [];
  if (!Array.isArray(list) || (!allowEmpty && list.length === 0)) {
    errors.push(`'${label}' is required (${allowEmpty ? 'array' : 'non-empty array'})`);
    return tools;
  }
  const seen = new Set<string>();
  list.forEach((t, i) => {
    if (typeof t !== 'object' || t === null) { errors.push(`'${label}[${i}]' must be an object`); return; }
    const tool = t as Record<string, unknown>;
    for (const k of Object.keys(tool)) {
      if (!['name', 'description', 'inputSchema', 'outputSchema', 'audience'].includes(k)) errors.push(`unknown key '${label}[${i}].${k}'`);
    }
    if (typeof tool.name !== 'string' || !TOOL_NAME_RE.test(tool.name)) {
      errors.push(`'${label}[${i}].name' is required and must match ^[a-zA-Z0-9_-]+$`);
    } else if (seen.has(tool.name)) {
      errors.push(`duplicate tool name '${tool.name}'`);
    } else {
      seen.add(tool.name);
    }
    if (typeof tool.description !== 'string' || tool.description.trim() === '') {
      errors.push(`'${label}[${i}].description' is required (non-empty string)`);
    }
    checkSchemaSubset(tool.inputSchema, `${label}[${i}].inputSchema`, errors);
    const outputSchema = checkOutputSchema(tool.outputSchema, `${label}[${i}].outputSchema`, errors);
    // An invalid audience refuses the plugin: falling back to `all` would
    // widen a tool its author meant to restrict.
    let audience: ToolAudience = 'all';
    if (tool.audience !== undefined) {
      if (TOOL_AUDIENCES.includes(tool.audience as ToolAudience)) audience = tool.audience as ToolAudience;
      else errors.push(`'${label}[${i}].audience' must be one of: ${TOOL_AUDIENCES.join(', ')}`);
    }
    tools.push({
      name: typeof tool.name === 'string' ? tool.name : '',
      description: typeof tool.description === 'string' ? tool.description : '',
      inputSchema: tool.inputSchema,
      ...(outputSchema ? { outputSchema } : {}),
      audience,
    });
  });
  return tools;
}

// A backend's tools report: `{"tools": [ … ]}` and nothing else, each entry
// held to the static `mcp.tools[]` rules, an empty list allowed. A name equal
// to one of the plugin's runCode members is refused — the report-time half of
// validateRunCode's check, which cannot see a dynamic set at manifest time.
export function validateToolsReport(body: unknown, runCodeMemberNames: readonly string[]): { tools: PluginMcpTool[] } | { errors: string[] } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { errors: ['tools report must be a JSON object {"tools": [...]}'] };
  }
  const rec = body as Record<string, unknown>;
  const errors: string[] = [];
  for (const k of Object.keys(rec)) {
    if (k !== 'tools') errors.push(`unknown key '${k}'`);
  }
  const tools = validateToolList(rec.tools, 'tools', errors, { allowEmpty: true });
  if (Array.isArray(rec.tools)) {
    const members = new Set(runCodeMemberNames);
    rec.tools.forEach((t, i) => {
      const name = (t as { name?: unknown } | null)?.name;
      if (typeof name === 'string' && members.has(name)) errors.push(`'tools[${i}].name' '${name}' is also a runCode member of this plugin`);
    });
  }
  return errors.length > 0 ? { errors } : { tools };
}

// A tool's optional `outputSchema`: inside the strict output subset core's
// schemas use (checkSchema, src/mcp/jsonSchemaSubset.ts), with a root
// `type: "object"` — a json reply is always an object. Returns the schema when
// declared and valid, else undefined (an error pushed when declared).
function checkOutputSchema(schema: unknown, label: string, errors: string[]): Record<string, unknown> | undefined {
  if (schema === undefined) return undefined;
  try {
    checkSchema(schema);
  } catch (e) {
    errors.push(`'${label}' ${(e as Error).message}`);
    return undefined;
  }
  const rec = schema as Record<string, unknown>;
  if (rec.type !== 'object') {
    errors.push(`'${label}.type' must be 'object'`);
    return undefined;
  }
  return rec;
}

// Static check that a tool schema stays inside the subset the MCP layer's
// validateArgs actually enforces: a flat object schema. Combinators and
// nested object validation would silently not be validated, so they are
// rejected at manifest load. A boolean `additionalProperties` is accepted
// and ignored (common author idiom; validateArgs rejects unknown args
// unconditionally anyway).
const FORBIDDEN_SCHEMA_KEYS = ['$ref', 'oneOf', 'anyOf', 'allOf', 'not'];

function checkSchemaSubset(schema: unknown, label: string, errors: string[]): void {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    errors.push(`'${label}' is required (object)`);
    return;
  }
  const s = schema as Record<string, unknown>;
  if (s.type !== 'object') {
    errors.push(`'${label}.type' must be 'object'`);
  }
  for (const k of Object.keys(s)) {
    if (FORBIDDEN_SCHEMA_KEYS.includes(k)) errors.push(`'${label}' uses unsupported '${k}'`);
    else if (!['type', 'properties', 'required', 'description', 'additionalProperties'].includes(k)) {
      errors.push(`'${label}' has unsupported key '${k}'`);
    }
  }
  if (s.additionalProperties !== undefined && typeof s.additionalProperties !== 'boolean') {
    errors.push(`'${label}.additionalProperties' must be a boolean (and is ignored)`);
  }
  if (s.required !== undefined && !(Array.isArray(s.required) && s.required.every(r => typeof r === 'string'))) {
    errors.push(`'${label}.required' must be an array of strings`);
  }
  if (s.properties === undefined) return;
  if (typeof s.properties !== 'object' || s.properties === null) {
    errors.push(`'${label}.properties' must be an object`);
    return;
  }
  for (const [prop, spec] of Object.entries(s.properties as Record<string, unknown>)) {
    const pl = `${label}.properties.${prop}`;
    if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) {
      errors.push(`'${pl}' must be an object`);
      continue;
    }
    const specRec = spec as Record<string, unknown>;
    for (const k of Object.keys(specRec)) {
      if (FORBIDDEN_SCHEMA_KEYS.includes(k)) errors.push(`'${pl}' uses unsupported '${k}'`);
      else if (k === 'properties') errors.push(`'${pl}' uses nested 'properties' (nested object validation is unsupported)`);
      else if (!ALLOWED_PROP_KEYS.has(k)) errors.push(`'${pl}' has unsupported key '${k}'`);
    }
    if (typeof specRec.pattern === 'string') {
      try { new RegExp(specRec.pattern); }
      catch (e) { errors.push(`'${pl}.pattern' is not a valid regular expression: ${(e as Error).message}`); }
    }
    if (specRec.items !== undefined) {
      if (typeof specRec.items !== 'object' || specRec.items === null || Array.isArray(specRec.items)) {
        errors.push(`'${pl}.items' must be an object`);
      } else {
        for (const k of Object.keys(specRec.items as Record<string, unknown>)) {
          if (!['type', 'description'].includes(k)) errors.push(`'${pl}.items' supports only 'type' (got '${k}')`);
        }
      }
    }
  }
}
