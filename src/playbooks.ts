// Playbooks — the definition catalog, the load-time graph validator, and the
// pure policy decision `decide()`.
//
// A playbook is a JSON graph of STAGES. Workers are bound to a stage; the
// conductor states its intent on the calls that create or move workers; this
// module verifies the move against the graph. Playbooks govern two scopes of
// tool call, one key each on a stage:
//   • `tools`       — the CONDUCTOR's calls that address a worker in the stage
//                     (decide(), enforced at the MCP boundary by
//                     src/mcp/playbookGate.ts → check). A worker is not offered
//                     the tools this governs (core tool audience).
//   • `workerTools` — the bound worker's OWN calls, any tool name (built-in or
//                     MCP, a subagent's included), checked live per call by the
//                     PreToolUse hook (resolveWorkerTool below, enforced by
//                     playbookGate.ts → checkWorkerTool).
//
// The two entry conditions a stage can declare:
//   • `needs` — WORKER PROVENANCE: which other worker must exist, in which
//               stage. Supplied at the call site as `provenance`.
//   • `pin`   — ARGUMENT VALUES: what one tool call's arguments must be.
//
// GOVERNABLE SURFACE (targeted-only policy scope). A tool is governable iff its
// inputSchema declares a `sessionId` — it names a worker — plus `spawn_instance`,
// which is governed by the stage being ENTERED. A tool declaring no `sessionId`
// names no worker for policy to be read from, so it is ungoverned by construction
// and can never appear in a stage's `tools` map. That gap is accepted. The
// membership of that class is not restated anywhere: governableToolNames()
// computes it from buildTools(), and a hand-maintained copy would drift.

import path from 'node:path';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { orchStoreRoot } from './projects.ts';
import { createFragmentCatalog, validateSlug, type ExtraEntry } from './fragmentCatalog.ts';
import {
  type Projection, type WorkerState, hasEverBeen, liveSessionsInStage, runMembers, runRootOf, sameRun,
} from './playbookState.ts';
import { errCode, errMsg, isRecord, asRecord } from '../shared/basics.ts';

// EXPORTED FOR DISK-BINDING IN TESTS, for the same reason the validator's
// allowlists below are: tests/playbook-schema.test.mjs enumerates this directory
// to check the files on disk against SEED_PLAYBOOK_IDS, and a second copy of the
// path there would let the two drift onto different directories.
export const PLAYBOOKS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'playbooks');

// The ids of the built-in playbooks. Bodies live in playbooks/<id>.json, and
// each body owns its own `name`/`description` — restating them here would be a
// second source that drifts, so the catalog seeds carry the id only and
// getPlaybooks() reads the metadata from the parsed body.
export const SEED_PLAYBOOK_IDS = ['solo', 'relay', 'forge', 'freeform', 'section-lead'] as const;

// The playbook an unset Settings selection resolves to (see
// resolveDefaultPlaybookId in conductorConventions.ts). Typed to the seed union
// so a typo is a compile error rather than a silently empty prompt section.
export const DEFAULT_PLAYBOOK_ID: typeof SEED_PLAYBOOK_IDS[number] = 'relay';

export const TOOL_NAME_PREFIX = 'mcp__code-conductor__';

// The registered server-side tool name, with the MCP namespace prefix stripped.
// A conductor may name either form; policy maps are written bare.
export function normalizeToolName(name: string): string {
  return name.startsWith(TOOL_NAME_PREFIX) ? name.slice(TOOL_NAME_PREFIX.length) : name;
}

// `pin` may never constrain the policy layer's OWN inputs — constraining
// their value is meaningless or actively harmful.
export const PIN_FORBIDDEN_KEYS = ['sessionId', 'stage', 'playbook', 'provenance'] as const;

const WILDCARD = '*';

// Per-conductor-session enforcement level. The single home for the allow-list:
//   • 'warn'    — the refusal is logged and the call PROCEEDS anyway.
//   • 'enforce' — the refusal is returned to the caller.
// Both levels check, patch and log; neither is inert. DEFAULT_ is the
// fallback for the persisted Settings default (getDefaultPlaybookEnforcement in
// conductorConventions.ts), which is what a new conductor is born at.
export const PLAYBOOK_ENFORCEMENT_MODES = ['warn', 'enforce'] as const;
export type PlaybookEnforcement = typeof PLAYBOOK_ENFORCEMENT_MODES[number];
export const DEFAULT_PLAYBOOK_ENFORCEMENT: PlaybookEnforcement = 'enforce';

export function isPlaybookEnforcement(v: unknown): v is PlaybookEnforcement {
  return typeof v === 'string' && (PLAYBOOK_ENFORCEMENT_MODES as readonly string[]).includes(v);
}

// Absorbs the retired 'off' level off a value that predates the two-level model.
// Read-time tolerance is warranted for exactly one store — pending-resume.json,
// written by the previous build during a graceful drain and consumed once at the
// next boot — so there is no durable state left for a migration to rewrite.
//
// 'off' always lands on 'warn', never on DEFAULT_PLAYBOOK_ENFORCEMENT: bringing a
// session that was running unenforced back as enforced is a silent UPGRADE, the
// mirror of the silent downgrade src/resumeRestart.ts carries this field to
// avoid. This must hold regardless of what the shipped default currently is.
export function normalizePlaybookEnforcement(v: unknown): PlaybookEnforcement {
  if (v === 'off') return 'warn';
  return isPlaybookEnforcement(v) ? v : DEFAULT_PLAYBOOK_ENFORCEMENT;
}

// ── the tool index (governable names + their real argument names) ────────────

// toolName -> the set of its inputSchema.properties keys.
export type ToolIndex = Map<string, Set<string>>;

let toolsPromise: Promise<{ index: ToolIndex; interaction: ReadonlySet<string> }> | null = null;

// DYNAMIC import, deliberately. A static `import { buildTools } from
// './mcp/tools.ts'` would close a cycle: tools.ts -> handlers.ts, and
// handlers.ts imports THIS module (the read tools: list_playbooks /
// describe_playbook / playbook_state). Resolving the registry lazily, after
// module init, keeps the dependency one-directional.
function loadTools(): NonNullable<typeof toolsPromise> {
  if (!toolsPromise) {
    toolsPromise = (async () => {
      const { buildTools } = await import('./mcp/tools.ts');
      const index: ToolIndex = new Map();
      const interaction = new Set<string>();
      for (const tool of buildTools()) {
        const props = asRecord(asRecord(tool.inputSchema).properties);
        // The same schema gate mcp/server.ts's hasSessionIdProperty applies at
        // the prefix-resolution chokepoint: a tool is targeted iff it declares a
        // `sessionId`. spawn_instance is governed by the stage it enters.
        const governable = (!!props.sessionId) || tool.name === 'spawn_instance';
        if (governable) index.set(tool.name, new Set(Object.keys(props)));
        // An INTERACTION tool acts on the worker it names: it declares a
        // `sessionId` and is not `readOnlyHint`. Read-only tools observe and
        // conductors poll them constantly; spawn_instance is recorded by name.
        if (props.sessionId && !asRecord(tool.annotations).readOnlyHint) interaction.add(tool.name);
      }
      return { index, interaction };
    })();
  }
  return toolsPromise;
}

export async function loadToolIndex(): Promise<ToolIndex> {
  return (await loadTools()).index;
}

// The tools whose governed calls that run are recorded as event-log `call` rows
// (a refused governed call of any tool is recorded too — src/mcp/playbookGate.ts).
export async function loadInteractionTools(): Promise<ReadonlySet<string>> {
  return (await loadTools()).interaction;
}

export function governableToolNames(index: ToolIndex): string[] {
  return [...index.keys()].sort();
}

// Each governable tool with the argument names a `{pin:{…}}` on it may name —
// exactly the set validateToolPolicy accepts (inputSchema properties minus
// PIN_FORBIDDEN_KEYS), for an editor that offers pins without re-deriving it.
export function governableToolCatalog(index: ToolIndex): Array<{ name: string; pinArgs: string[] }> {
  return governableToolNames(index).map(name => ({
    name,
    pinArgs: [...(index.get(name) as Set<string>)]
      .filter(arg => !(PIN_FORBIDDEN_KEYS as readonly string[]).includes(arg))
      .sort(),
  }));
}

// ── definition types (post-validation: defaults applied) ────────────────────

export type PinLiteral = string | number | boolean | null;
export type ToolPolicy = 'allow' | 'deny' | { pin: Record<string, PinLiteral> };
export type WorkerToolPolicy = 'allow' | 'deny';

export interface NeedsEntry {
  // ANCHOR. Two jobs, deliberately one field: the stage the named worker must
  // have PASSED THROUGH (provenance, from stageHistory), and the key the caller
  // supplies its sessionId under (`provenance: {"<stage>": "<sessionId>"}`).
  stage: string;
  // Acceptable CURRENT stages, defaulting to [stage] — the strict handoff. A
  // longer list is the loosening, and it is legible: a reader can check it
  // against the graph, which a quantifier like "ever" does not allow. ["*"]
  // drops the check entirely, leaving provenance as the only constraint.
  position: string[];
  // "live" (default) — the worker is still running.
  // "retired"        — it is gone: an enforced handoff, not advice.
  // "any"            — no liveness check.
  // Answered from InstanceManager.isSessionLive (the `isLive` DecideInput
  // parameter) — THE liveness authority, never a projection of the event log.
  liveness: 'live' | 'retired' | 'any';
}

export interface Stage {
  needs: NeedsEntry[];
  workers: 'one' | 'many';
  tools: Record<string, ToolPolicy>;
  // The bound worker's own calls: tool-name pattern -> allow | deny, resolved by
  // resolveWorkerTool. Absent in the authored JSON ⇒ `{}` (everything allowed).
  workerTools: Record<string, WorkerToolPolicy>;
  // The conductor's MOVE at this stage — what it does and what it expects back.
  // Never a restatement of `tools`/`needs`/the graph: those are enforced here and
  // reported by describe_playbook, so a paraphrase is duplication that can drift.
  // ABSENT unless authored (see readDescription).
  description?: string;
}

export interface Transition {
  from: string;
  to: string;
  // A declared `on` names the tool that drives this edge — and THAT TOOL ONLY,
  // so send_prompt cannot sneak a worker past it. An edge with no `on` is driven
  // by send_prompt (which always carries `stage`).
  on?: string;
  // Reserved for the rare edge whose conductor move is not already implied by the
  // destination stage's `description` + `needs`. `on`'s semantics arrive via that
  // tool's own schema, so most edges need nothing here.
  description?: string;
}

export interface Playbook {
  id: string;
  name: string;
  description: string;
  entryStages: string[];
  stages: Record<string, Stage>;
  transitions: Transition[];
  // The contributing plugin's id. Set by loadPlaybooks, never by the validator,
  // and absent on a built-in or user-overlay playbook.
  plugin?: string;
  // Set by loadPlaybooks on a shipped definition, never by the validator;
  // absent on overlay and plugin ones. A user-overlay file overriding a
  // built-in id wins the map, so its entry carries no `builtin`.
  builtin?: true;
}

// Where the loaded definition came from — the WINNING one for an overridden
// built-in id. Read off loadPlaybooks' provenance stamps, never the id alone.
export type PlaybookSource = 'builtin' | 'user' | `plugin:${string}`;
export function playbookSource(pb: Playbook): PlaybookSource {
  if (pb.plugin !== undefined) return `plugin:${pb.plugin}`;
  return pb.builtin ? 'builtin' : 'user';
}

// The list-row payload. Shared by list_playbooks (src/mcp/handlers.ts) and
// GET /api/playbooks (src/playbookApi.ts), so the two surfaces cannot drift.
export function playbookSummary(pb: Playbook) {
  return {
    id: pb.id,
    name: pb.name,
    description: pb.description,
    entryStages: pb.entryStages,
    // Derived, because spawn_instance FAILS CLOSED: a stage is spawnable only
    // if it names spawn_instance explicitly, and a "*" wildcard confers
    // nothing. Reporting it saves the caller re-deriving a rule it can get
    // wrong.
    spawnableStages: Object.keys(pb.stages).filter(s => isSpawnable(pb.stages[s])),
  };
}

// The full-graph payload. describe_playbook renders it as text (renderPlaybook
// stays a pure function of a payload the tests can hand-build);
// GET /api/playbooks/:id serves it as JSON.
export function playbookDetail(pb: Playbook) {
  return {
    id: pb.id,
    name: pb.name,
    description: pb.description,
    entryStages: pb.entryStages,
    stages: Object.fromEntries(Object.entries(pb.stages).map(([name, stage]) => [name, {
      needs: stage.needs,
      workers: stage.workers,
      tools: stage.tools,
      workerTools: stage.workerTools,
      spawnable: isSpawnable(stage),
      // The conductor's move at this stage, when the definition authors one.
      // Left undefined when unauthored, which the rendering shows by emitting no
      // description line at all rather than an empty one.
      ...(stage.description !== undefined && { description: stage.description }),
    }])),
    // `via` is computed: an edge with no `on` is driven by send_prompt, and an
    // edge WITH one can be driven by that tool only. Both are rules the caller
    // would otherwise have to know rather than read. Lossless: the validator
    // refuses `on: "send_prompt"`, so a `via` of send_prompt always means no `on`.
    transitions: pb.transitions.map(t => ({
      from: t.from, to: t.to, via: t.on ?? 'send_prompt',
      ...(t.description !== undefined && { description: t.description }),
    })),
  };
}

// The validator's allowlists. EXPORTED FOR SCHEMA-BINDING IN TESTS — do not
// re-privatise them: tests/mcp-text-render.test.mjs reads them to assert that
// describe_playbook's rendering carries every field the schema admits, so a
// field added here fails loudly instead of vanishing from that tool's output.
export const STAGE_KEYS = new Set(['needs', 'workers', 'tools', 'workerTools', 'description']);
export const PLAYBOOK_KEYS = new Set(['id', 'name', 'description', 'entryStages', 'stages', 'transitions']);
export const TRANSITION_KEYS = new Set(['from', 'to', 'on', 'description']);
// Exported for the same reason, and it matters more here: `needs` is rendered as
// a composed cell rather than field-by-field, so a new axis silently dropping
// out of describe_playbook's text is exactly the failure that binding catches.
export const NEEDS_KEYS = new Set(['stage', 'position', 'liveness']);
// A `workerTools` key: tool-name characters plus `*`, the only wildcard.
// `|`, `(`, `.` and spaces are refused so a regex or a permission-rule spelling
// (`Bash(git:*)`) fails at load instead of silently matching nothing.
const WORKER_TOOL_PATTERN_RE = /^[A-Za-z0-9_*-]+$/;
const WORKERS_VALUES = new Set(['one', 'many']);
const LIVENESS_VALUES = new Set(['live', 'retired', 'any']);

// ── validator ───────────────────────────────────────────────────────────────

export type ValidateResult =
  | { ok: true; playbook: Playbook }
  | { ok: false; errors: string[] };

// Pure and synchronous. `index` is the tool index (see loadToolIndex) — passed
// in rather than fetched so this stays a pure function of its arguments.
// `idSource` names where the expected `id` came from, for the mismatch message.
//
// LOCATION PREFIXES ARE READ BY locateValidationError (below): a message scoped
// to a stage starts `stage '<name>':` or `stage '<name>' `, one scoped to an
// edge starts `transition <from>-><to>:` or is `duplicate transition <edge>`.
// Changing one of those shapes means updating the locator with it.
export function validatePlaybook(
  raw: unknown, id: string, index: ToolIndex, idSource = 'its filename id',
): ValidateResult {
  const errors: string[] = [];
  const err = (m: string): void => { errors.push(m); };

  if (!isRecord(raw)) return { ok: false, errors: [`playbook '${id}' must be a JSON object`] };

  for (const k of Object.keys(raw)) {
    if (!PLAYBOOK_KEYS.has(k)) err(`unknown top-level key '${k}' (allowed: ${[...PLAYBOOK_KEYS].join(', ')})`);
  }

  // id must be a valid slug and must match the file it came from.
  try {
    // String() alone would let an absent id through as the slug 'undefined'.
    if (typeof raw.id !== 'string') throw new Error('not a string');
    validateSlug(raw.id);
  } catch { err(`invalid id '${String(raw.id)}' (must match ^[a-z][a-z0-9-]*$, max 40 chars)`); }
  if (raw.id !== id) err(`id '${String(raw.id)}' does not match ${idSource} '${id}'`);
  for (const field of ['name', 'description'] as const) {
    if (typeof raw[field] !== 'string' || !raw[field].trim()) err(`${field} is required and must be a non-empty string`);
  }

  if (!isRecord(raw.stages) || Object.keys(raw.stages).length === 0) {
    // Everything below indexes into stages; without them there is nothing to check.
    err('stages must be a non-empty object');
    return { ok: false, errors };
  }
  const stageNames = new Set(Object.keys(raw.stages));

  const entryStages: string[] = [];
  if (!Array.isArray(raw.entryStages)) {
    err('entryStages must be an array of stage names');
  } else {
    for (const s of raw.entryStages) {
      if (typeof s !== 'string') { err('entryStages entries must be strings'); continue; }
      if (!stageNames.has(s)) err(`entryStages names unknown stage '${s}'`);
      else entryStages.push(s);
    }
  }

  // ── stages ──
  const stages: Record<string, Stage> = {};
  for (const [name, rawStageU] of Object.entries(raw.stages)) {
    if (!isRecord(rawStageU)) { err(`stage '${name}' must be an object`); continue; }
    const rawStage = rawStageU;
    for (const k of Object.keys(rawStage)) {
      if (!STAGE_KEYS.has(k)) err(`stage '${name}': unknown key '${k}' (allowed: ${[...STAGE_KEYS].join(', ')})`);
    }

    // needs — default []
    const needs: NeedsEntry[] = [];
    if (rawStage.needs !== undefined) {
      if (!Array.isArray(rawStage.needs)) err(`stage '${name}': needs must be an array`);
      else for (const nU of rawStage.needs) {
        if (!isRecord(nU)) { err(`stage '${name}': each needs entry must be an object`); continue; }
        for (const k of Object.keys(nU)) {
          if (!NEEDS_KEYS.has(k)) err(`stage '${name}': needs entry has unknown key '${k}' (allowed: ${[...NEEDS_KEYS].join(', ')})`);
        }
        const target = nU.stage;
        if (typeof target !== 'string' || !stageNames.has(target)) {
          err(`stage '${name}': needs names unknown stage '${String(target)}'`);
          continue;
        }
        const liveness = nU.liveness === undefined ? 'live' : nU.liveness;
        if (typeof liveness !== 'string' || !LIVENESS_VALUES.has(liveness)) {
          err(`stage '${name}': needs.liveness must be one of ${[...LIVENESS_VALUES].join(' | ')} ` +
              `(got ${JSON.stringify(nU.liveness)})`);
          continue;
        }
        // `position` defaults to the anchor alone — the strict handoff. A
        // loosening must be written out, so the exception is visible where it
        // applies rather than inherited from a word.
        const position = validatePosition({ stage: name, raw: nU.position, anchor: target, stageNames, err });
        if (!position) continue;
        needs.push({ stage: target, position, liveness: liveness as NeedsEntry['liveness'] });
      }
    }

    // workers — default "one"
    let workers: 'one' | 'many' = 'one';
    if (rawStage.workers !== undefined) {
      if (typeof rawStage.workers !== 'string' || !WORKERS_VALUES.has(rawStage.workers)) {
        err(`stage '${name}': workers must be one of ${[...WORKERS_VALUES].join(' | ')} (got ${JSON.stringify(rawStage.workers)})`);
      } else {
        workers = rawStage.workers as 'one' | 'many';
      }
    }

    // tools — default {} (all allowed, except spawn_instance which fails closed)
    const tools: Record<string, ToolPolicy> = {};
    if (rawStage.tools !== undefined) {
      if (!isRecord(rawStage.tools)) {
        err(`stage '${name}': tools must be an object mapping tool name -> policy`);
      } else {
        for (const [toolName, policy] of Object.entries(rawStage.tools)) {
          const checked = validateToolPolicy({ stage: name, toolName, policy, index, err });
          if (checked) tools[toolName] = checked;
        }
      }
    }

    const workerTools = validateWorkerTools({ stage: name, raw: rawStage.workerTools, err });

    const description = readDescription(rawStage.description, `stage '${name}'`, err);

    stages[name] = {
      needs, workers, tools, workerTools: workerTools ?? {},
      ...(description !== undefined && { description }),
    };
  }

  // ── spawnability rules ──
  const spawnable = (name: string): boolean => isSpawnable(stages[name]);

  for (const s of entryStages) {
    // An entry stage a run cannot actually start in is a definition bug.
    if (stages[s] && !spawnable(s)) {
      err(`entryStages names '${s}', which does not declare spawn_instance in its tools map — ` +
          'an entry stage must be spawnable. spawn_instance defaults to "deny" and a "*" entry does NOT ' +
          'confer spawnability: name spawn_instance explicitly.');
    }
  }

  // Run identity is DERIVED from `needs` edges, so a stage that is spawnable but
  // declares no needs and is not an entry stage produces a worker in no
  // component — a run of one, floating free of the graph it was meant to join.
  for (const [name, stage] of Object.entries(stages)) {
    if (isSpawnable(stage) && !entryStages.includes(name) && stage.needs.length === 0) {
      err(`stage '${name}' declares spawn_instance but is neither listed in entryStages nor declares a ` +
          'non-empty `needs` — a worker spawned into it would belong to no run');
    }
  }

  // ── transitions ──
  const transitions: Transition[] = [];
  const seenEdges = new Set<string>();
  // "<from>:<on>" — the driver-uniqueness index (see the duplicate-driver check).
  const seenDrivers = new Set<string>();
  if (!Array.isArray(raw.transitions)) {
    err('transitions must be an array');
  } else {
    for (const tU of raw.transitions) {
      if (!isRecord(tU)) { err('each transition must be an object'); continue; }
      for (const k of Object.keys(tU)) {
        if (!TRANSITION_KEYS.has(k)) err(`transition has unknown key '${k}' (allowed: ${[...TRANSITION_KEYS].join(', ')})`);
      }
      const from = tU.from; const to = tU.to;
      let bad = false;
      for (const [field, val] of [['from', from], ['to', to]] as const) {
        if (typeof val !== 'string' || !stageNames.has(val)) {
          err(`transition ${field} names unknown stage '${String(val)}'`);
          bad = true;
        }
      }
      if (bad) continue;
      const edge = `${String(from)}->${String(to)}`;
      if (seenEdges.has(edge)) { err(`duplicate transition ${edge}`); continue; }
      seenEdges.add(edge);
      const t: Transition = { from: from as string, to: to as string };
      // After the from/to check, so the message can name the edge it is about.
      const description = readDescription(tU.description, `transition ${edge}`, err);
      if (description !== undefined) t.description = description;
      if (tU.on !== undefined) {
        const on = tU.on;
        if (typeof on !== 'string' || !index.has(on)) {
          err(`transition ${edge}: on names '${String(on)}', which is not a governable tool ` +
              `(governable: ${governableToolNames(index).join(', ')})`);
        } else if (on === 'spawn_instance') {
          err(`transition ${edge}: on cannot be spawn_instance — spawn_instance enters a stage, it does not move a worker between stages`);
        } else if (on === 'send_prompt') {
          err(`transition ${edge}: on cannot be send_prompt — send_prompt is the DEFAULT driver for an edge with no \`on\`, so declaring it is an ambiguous no-op`);
        } else if (from === to) {
          // A self-loop is a no-op: resolveMove answers a self-edge before it
          // ever looks at drivers. An `on` here would also match the driver
          // branch, giving one edge two contradictory paths — one gated, one not.
          err(`transition ${edge}: a self-loop is a no-op — a same-stage send is legal without it — and cannot ` +
              'declare `on`: a driver would make the same edge resolve two different ways');
        } else if (seenDrivers.has(`${String(from)}:${on}`)) {
          // Two edges out of the same stage driven by the same tool: resolveMove
          // resolves a driver by (from, on) and takes the FIRST match, so the
          // second edge would be silently dead. Ambiguous, so refuse it here
          // rather than let file order decide which transition happens.
          err(`transition ${edge}: '${on}' already drives another transition out of '${String(from)}' — ` +
              'a tool can drive at most one edge per stage, or which destination fires would depend on file order');
        } else {
          t.on = on;
          seenDrivers.add(`${String(from)}:${on}`);
        }
      }
      transitions.push(t);
    }
  }

  // ── reachability ──
  for (const name of stageNames) {
    if (entryStages.includes(name)) continue;
    if (stages[name] && isSpawnable(stages[name])) continue;
    // A self-loop is not an arrival: it cannot carry a worker INTO the stage, so
    // it must not satisfy reachability the way a real inbound edge does.
    if (transitions.some(t => t.to === name && t.from !== name)) continue;
    err(`stage '${name}' is unreachable — not an entry stage, does not declare spawn_instance, and has no inbound transition`);
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    playbook: {
      id,
      name: String(raw.name),
      description: String(raw.description),
      entryStages,
      stages,
      transitions,
    },
  };
}

// Which stage or edge of `draft` a validatePlaybook message is about, or
// null/null for a playbook-level message. Matched against the draft's ACTUAL
// stage names and edges (never a pattern over the text), so stage `plan` never
// captures `plan-b`'s messages. The prefixes it reads are validatePlaybook's —
// see the note above that function.
//
// Names are free text, so a prefix can still match more than one: stage `a`'s
// `stage 'a' ` also heads every message of a stage named `a' b`. The LONGEST
// matching stage name wins, since a message names exactly one stage and the
// longer name's head contains the shorter's. Edges have no such tiebreak —
// `a->` → `b` and `a` → `->b` print the same — so an edge text matching more
// than one distinct declared edge locates to null rather than a guess.
export function locateValidationError(message: string, draft: unknown): {
  stage: string | null;
  transition: { from: string; to: string } | null;
} {
  const raw = isRecord(draft) ? draft : {};
  let stage: string | null = null;
  for (const name of isRecord(raw.stages) ? Object.keys(raw.stages) : []) {
    const head = `stage '${name}'`;
    const hit = message.startsWith(`${head}:`) || message.startsWith(`${head} `);
    if (hit && (stage === null || name.length > stage.length)) stage = name;
  }
  if (stage !== null) return { stage, transition: null };
  const edges = new Map<string, { from: string; to: string }>();
  for (const t of Array.isArray(raw.transitions) ? raw.transitions : []) {
    if (!isRecord(t) || typeof t.from !== 'string' || typeof t.to !== 'string') continue;
    const edge = `${t.from}->${t.to}`;
    if (message.startsWith(`transition ${edge}:`) || message === `duplicate transition ${edge}`) {
      edges.set(JSON.stringify([t.from, t.to]), { from: t.from, to: t.to });
    }
  }
  return { stage: null, transition: edges.size === 1 ? [...edges.values()][0] : null };
}

// The optional conductor-facing `description` on a stage or a transition.
//
// No length limit — the gate on what belongs here is editorial, not mechanical.
// But a present-and-blank value is rejected like any other malformed one: it
// would load clean and then render as a dead line wherever descriptions are
// surfaced. Between that rejection and returning `undefined` for an omitted one,
// the field is only ever ABSENT or a non-empty string — so a consumer tests for
// the key rather than comparing against a sentinel, and there is no empty value
// for a renderer to have to special-case.
function readDescription(raw: unknown, where: string, err: (m: string) => void): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw.trim()) {
    err(`${where}: description must be a non-empty string (got ${JSON.stringify(raw)})`);
    return undefined;
  }
  return raw;
}

// `needs[].position` — the acceptable CURRENT stages. Absent ⇒ [anchor], the
// strict handoff; every loosening is written out. `["*"]` drops the check.
//
// Returns null (after recording an error) rather than a partial list, so a
// malformed entry never loads as a silently weaker gate than its author wrote.
function validatePosition(
  { stage, raw, anchor, stageNames, err }:
  { stage: string; raw: unknown; anchor: string; stageNames: Set<string>; err: (m: string) => void },
): string[] | null {
  if (raw === undefined) return [anchor];
  if (!Array.isArray(raw)) {
    err(`stage '${stage}': needs.position must be an array of stage names (got ${JSON.stringify(raw)})`);
    return null;
  }
  if (raw.length === 0) {
    err(`stage '${stage}': needs.position must name at least one stage — omit it for the default ` +
        `["${anchor}"], or use ["${WILDCARD}"] to accept any stage`);
    return null;
  }
  const out: string[] = [];
  for (const m of raw) {
    if (typeof m !== 'string') {
      err(`stage '${stage}': needs.position entries must be strings (got ${JSON.stringify(m)})`);
      return null;
    }
    if (m !== WILDCARD && !stageNames.has(m)) {
      err(`stage '${stage}': needs.position names unknown stage '${m}'`);
      return null;
    }
    if (out.includes(m)) {
      err(`stage '${stage}': needs.position lists '${m}' twice`);
      return null;
    }
    out.push(m);
  }
  // A mixed list reads as if the named stages narrowed something, when "*"
  // already accepts everything — so which the author meant is unknowable.
  if (out.includes(WILDCARD) && out.length > 1) {
    err(`stage '${stage}': needs.position cannot mix "${WILDCARD}" with named stages — "${WILDCARD}" already ` +
        'accepts any stage, so the named ones would be dead');
    return null;
  }
  return out;
}

// `workerTools` — `{"<pattern>": "allow" | "deny"}`, absent ⇒ `{}`. No check
// that a pattern names a real tool: the universe (plugin MCP tools, the CLI's
// built-ins per version) is not knowable at load. An explicit `deny` on an
// exempt tool's exact name is refused, because resolveWorkerTool would ignore
// it; a wildcard covering one is fine.
//
// Returns null (after recording an error) rather than a partial map, like
// validatePosition: a malformed map never loads weaker than its author wrote.
function validateWorkerTools(
  { stage, raw, err }: { stage: string; raw: unknown; err: (m: string) => void },
): Record<string, WorkerToolPolicy> | null {
  if (raw === undefined) return {};
  if (!isRecord(raw)) {
    err(`stage '${stage}': workerTools must be an object mapping tool-name pattern -> "allow" | "deny" (got ${JSON.stringify(raw)})`);
    return null;
  }
  const out: Record<string, WorkerToolPolicy> = {};
  for (const [key, policy] of Object.entries(raw)) {
    if (!WORKER_TOOL_PATTERN_RE.test(key)) {
      err(`stage '${stage}': workerTools key ${JSON.stringify(key)} is not a tool-name pattern — use letters, ` +
          `digits, '_', '-' and '*'; '*' is the only wildcard and there is no regex`);
      return null;
    }
    if (policy !== 'allow' && policy !== 'deny') {
      err(`stage '${stage}': workerTools.${key} must be "allow" or "deny" — workerTools takes allow/deny only, ` +
          `no pin (got ${JSON.stringify(policy)})`);
      return null;
    }
    if (policy === 'deny' && WORKER_TOOLS_EXEMPT.includes(key)) {
      err(`stage '${stage}': workerTools cannot deny '${key}' — ${WORKER_TOOLS_EXEMPT.join(' and ')} are always ` +
          'allowed, so the worker can present a plan and ask a question in any stage');
      return null;
    }
    out[key] = policy;
  }
  return out;
}

function validateToolPolicy(
  { stage, toolName, policy, index, err }:
  { stage: string; toolName: string; policy: unknown; index: ToolIndex; err: (m: string) => void },
): ToolPolicy | null {
  if (toolName !== WILDCARD && !index.has(toolName)) {
    err(`stage '${stage}': '${toolName}' is not a governable tool — policy is targeted-only, so only tools ` +
        `taking a sessionId (plus spawn_instance) can be governed. Governable: ${governableToolNames(index).join(', ')}`);
    return null;
  }
  if (policy === 'allow' || policy === 'deny') return policy;
  if (!isRecord(policy) || !('pin' in policy) || Object.keys(policy).length !== 1) {
    err(`stage '${stage}': tools.${toolName} must be "allow", "deny", or { "pin": {...} } (got ${JSON.stringify(policy)})`);
    return null;
  }
  if (toolName === WILDCARD) {
    err(`stage '${stage}': the "${WILDCARD}" fallback entry cannot carry \`pin\` — there is no single tool ` +
        'schema to validate the argument names against. Name the tool explicitly.');
    return null;
  }
  if (!isRecord(policy.pin) || Object.keys(policy.pin).length === 0) {
    err(`stage '${stage}': tools.${toolName}.pin must be a non-empty object of argument -> literal value`);
    return null;
  }
  const props = index.get(toolName) as Set<string>;
  const out: Record<string, PinLiteral> = {};
  for (const [arg, val] of Object.entries(policy.pin)) {
    // ORDER IS LOAD-BEARING: the forbidden-key check must precede the
    // exists-in-inputSchema check, so a `pin` on a policy-layer input always
    // reports as one rather than as a typo. WHICH of PIN_FORBIDDEN_KEYS a given
    // tool declares varies — spawn_instance declares `playbook`/`stage`/
    // `provenance` but no `sessionId`; set_mode is the reverse, declaring
    // `sessionId` alone — so exists-first would report a `pin` on `sessionId` as an
    // unknown argument of spawn_instance, and would keep changing its message as
    // tool schemas gain or lose those properties. A test pins this precedence.
    if ((PIN_FORBIDDEN_KEYS as readonly string[]).includes(arg)) {
      err(`stage '${stage}': tools.${toolName}.pin cannot constrain '${arg}' — it is a policy-layer ` +
          'input (the stage/playbook/worker this call is about), not an ordinary tool argument.');
      continue;
    }
    if (!props.has(arg)) {
      err(`stage '${stage}': tools.${toolName}.pin names '${arg}', which is not an argument of ` +
          `${toolName} (arguments: ${[...props].sort().join(', ')})`);
      continue;
    }
    if (val !== null && typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') {
      err(`stage '${stage}': tools.${toolName}.pin.${arg} must be a literal string, number, boolean or null ` +
          '(there is no expression language)');
      continue;
    }
    out[arg] = val;
  }
  return { pin: out };
}

// A stage is spawnable iff it EXPLICITLY declares spawn_instance as "allow" or
// {pin:…}. Deliberately NOT resolvePolicy(): a `"*"` wildcard must never
// confer spawnability.
//
// This is where the schema's two rules would otherwise collide — the general
// lookup rule ("exact name, else the `"*"` entry, else the default") and the
// fail-closed rule ("a stage is spawnable only if it DECLARES spawn_instance").
// Fail-closed wins, because the entire point of the default is that forgetting
// one line must not let the conductor spawn straight into `implement` and skip
// planning; a wildcard silently rescuing that omission is precisely the failure
// the rule exists to prevent. Creating a worker is the one irreversible entry
// into the graph, so it is the one tool that must be named to be permitted.
//
// resolvePolicy keeps its general lookup for every other tool, including for
// spawn_instance's `pin` constraints once a stage IS spawnable.
export function isSpawnable(stage: Stage | undefined): boolean {
  if (!stage) return false;
  const declared = stage.tools['spawn_instance'];
  return declared !== undefined && declared !== 'deny';
}

// One-step lookup: exact tool name, else the "*" entry, else the default —
// "deny" for spawn_instance, "allow" for everything else.
//
// NOTE: spawnability does NOT go through here — see isSpawnable. A `"*"` entry
// answers "may this tool be called on a worker in this stage", which for
// spawn_instance is a different question from "may a worker be CREATED here".
export function resolvePolicy(stage: Stage, toolName: string): ToolPolicy {
  const exact = stage.tools[toolName];
  if (exact !== undefined) return exact;
  const wild = stage.tools[WILDCARD];
  if (wild !== undefined) return wild;
  return toolName === 'spawn_instance' ? 'deny' : 'allow';
}

// ── worker tools (the bound worker's own calls) ─────────────────────────────

// The refusal code on the event-log row of a worker call a stage denies.
export const WORKER_TOOL_DENIED_IN_STAGE = 'WORKER_TOOL_DENIED_IN_STAGE';

// Tools `workerTools` can never deny: without them a stage with `"*": "deny"`
// leaves a plan-mode worker unable to present its plan or escalate.
export const WORKER_TOOLS_EXEMPT: readonly string[] = ['AskUserQuestion', 'ExitPlanMode'];

// A stage's answer for one of its worker's own calls, and the `workerTools`
// key that decided it (null when no entry did). `toolName` is the RAW name the
// CLI reports (`Edit`, `mcp__code-conductor__code-kanban__move_card`), never run
// through normalizeToolName; matching is anchored and case-sensitive, `*`
// matching any run of characters. Order:
//   1. an exempt tool → allow;
//   2. an exact key (no `*`) equal to the name;
//   3. the LONGEST matching pattern other than the bare `*`; equal-length
//      matches that disagree → deny;
//   4. the `"*"` entry;
//   5. allow.
export type WorkerToolResolution = { decision: 'allow'; key: string | null } | { decision: 'deny'; key: string };
export function resolveWorkerTool(stage: Stage, toolName: string): WorkerToolResolution {
  if (WORKER_TOOLS_EXEMPT.includes(toolName)) return { decision: 'allow', key: null };
  const map = stage.workerTools;
  // Own keys only: `map[toolName]` would answer `constructor` with an inherited
  // function.
  if (Object.hasOwn(map, toolName) && !toolName.includes(WILDCARD)) return { decision: map[toolName], key: toolName };
  let best: WorkerToolResolution & { key: string } | null = null;
  for (const [key, decision] of Object.entries(map)) {
    if (key === WILDCARD || !key.includes(WILDCARD)) continue;
    // WORKER_TOOL_PATTERN_RE admits no regex metacharacter but `*`, so the rest
    // of a key is literal as written.
    if (!new RegExp(`^${key.split(WILDCARD).join('.*')}$`).test(toolName)) continue;
    if (!best || key.length > best.key.length || (key.length === best.key.length && decision === 'deny')) {
      best = { decision, key };
    }
  }
  if (best) return best;
  if (Object.hasOwn(map, WILDCARD)) return { decision: map[WILDCARD], key: WILDCARD };
  return { decision: 'allow', key: null };
}

// What the worker reads as the hook's denial reason, and the row's
// `refusal.reason`. `key` is the deciding `workerTools` entry.
export function workerToolDeniedReason(
  { playbook, stage, toolName, key }: { playbook: string; stage: string; toolName: string; key: string },
): string {
  return `cc playbook policy: stage '${stage}' of playbook '${playbook}' does not let its worker call ${toolName} ` +
    `(denied by workerTools entry '${key}'). Retrying is refused the same way. Do this step with a tool the stage ` +
    `allows, or report that it needs ${toolName} and stop.`;
}

// ── catalog ─────────────────────────────────────────────────────────────────

// Built-ins from playbooks/<id>.json via the shared fragment-catalog factory
// (seedExt: '.json'); the user overlay is a DIRECTORY of hand-authored files at
// <orchStoreRoot>/playbooks/*.json, read through the factory's extraProvider
// hook so there is no second discovery layer. Bodies come back as raw JSON
// strings which getPlaybooks() parses. No CRUD surface: playbooks are authored
// as files (by hand or by a plugin), never through a core write route.
// The overlay id the loader skips: `<id>.json` of this name is the catalog's
// store file, so an overlay playbook with it would be silently ignored.
export const RESERVED_OVERLAY_ID = 'custom';

const overlayDir = (): string => path.join(orchStoreRoot(), 'playbooks');

const catalog = createFragmentCatalog({
  seeds: SEED_PLAYBOOK_IDS.map(slug => ({ slug, name: '', description: '' })),
  seedDir: PLAYBOOKS_DIR,
  seedExt: '.json',
  // Never called (no CRUD), but the factory requires it and it must stay lazy so
  // a PROJECTS_ROOT override in tests is honoured per-call.
  storeFile: () => path.join(overlayDir(), `${RESERVED_OVERLAY_ID}.json`),
  noun: 'playbook',
  extraProvider: userPlaybookFiles,
});

// The id of every `<id>.json` in the user overlay, sorted — LOADED OR NOT: an
// invalid file still occupies its id. The reserved id is never one.
export async function userPlaybookIds(): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(overlayDir());
  } catch (e) {
    if (errCode(e) === 'ENOENT') return [];
    throw e;
  }
  // Sorted AFTER the extension is stripped: `.` sorts after `-`, so sorting
  // filenames would put `my-flow` before `my`.
  return names
    .filter(n => n.endsWith('.json'))
    .map(n => n.slice(0, -'.json'.length))
    .filter(slug => slug !== RESERVED_OVERLAY_ID)
    .sort();
}

async function userPlaybookFiles(): Promise<ExtraEntry[]> {
  const out: ExtraEntry[] = [];
  for (const slug of await userPlaybookIds()) {
    const file = path.join(overlayDir(), `${slug}.json`);
    try {
      out.push({ slug, name: '', description: '', body: await fs.readFile(file, 'utf8') });
    } catch (e) {
      console.warn(`playbooks: failed to read ${file}: ${errMsg(e)}`);
    }
  }
  return out;
}

// The third definition source: enabled plugins' playbooks, as raw bodies. `id`
// is namespaced `<plugin-id>/<slug>`; the body's own `id` must equal `slug`.
// Injected after construction (server.ts wires it to the plugin host); the
// default contributes nothing so plugin-less imports and tests work.
//
// THE `/` INVARIANT. Built-in and user-overlay ids are slugs, which cannot
// contain `/`, so a plugin playbook can never collide with one — and an id
// containing `/` is attributable to its plugin even when that plugin is no
// longer loaded (pluginIdOfPlaybook), which is the only lookup left once it is
// disabled.
export interface PluginPlaybookRecord { id: string; slug: string; plugin: string; body: string }
let pluginPlaybooksProvider: () => Promise<PluginPlaybookRecord[]> = async () => [];
export function setPluginPlaybooksProvider(fn: (() => Promise<PluginPlaybookRecord[]>) | null | undefined): void {
  pluginPlaybooksProvider = fn ?? (async () => []);
}

// Shared by every caller until a definition changes (see loadPlaybooks): treat
// the map, its playbooks and the errors as read-only.
export interface LoadResult {
  playbooks: Map<string, Playbook>;
  errors: Array<{ id: string; message: string }>;
}

// Load and validate every definition. A bad definition is REJECTED AT LOAD TIME
// (excluded from the map and reported) rather than blowing up at spawn time. A
// user-overlay file with the same id as a built-in overrides it.
//
// Plugin records are NOT routed through the catalog's extraProvider: a throw
// there discards every extra entry, the user overlay included, and a plugin body
// needs no file discovery. A throwing plugin provider costs only the plugin
// playbooks, and says so under the `plugins` error id.
async function loadFrom(plugins: { records: PluginPlaybookRecord[] } | { error: unknown }): Promise<LoadResult> {
  const index = await loadToolIndex();
  const entries = await catalog.getCatalog();
  const playbooks = new Map<string, Playbook>();
  const errors: Array<{ id: string; message: string }> = [];
  const load = (
    id: string, body: string, check: (parsed: unknown) => ValidateResult,
    stamp: { builtin?: true; plugin?: string },
  ): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch (e) {
      errors.push({ id, message: `not valid JSON: ${errMsg(e)}` });
      return;
    }
    const res = check(parsed);
    if (res.ok) playbooks.set(id, { ...res.playbook, id, ...stamp });
    else for (const message of res.errors) errors.push({ id, message });
  };
  for (const entry of entries) {
    load(entry.slug, entry.body ?? '', parsed => validatePlaybook(parsed, entry.slug, index),
      entry.builtin ? { builtin: true } : {});
  }
  if ('error' in plugins) {
    errors.push({ id: 'plugins', message: `plugin playbooks unavailable: ${errMsg(plugins.error)}` });
  }
  for (const r of 'records' in plugins ? plugins.records : []) {
    load(r.id, r.body, parsed => validatePlaybook(parsed, r.slug, index, 'its manifest slug'), { plugin: r.plugin });
  }
  return { playbooks, errors };
}

// ── definition cache ────────────────────────────────────────────────────────
//
// EXACT, NOT TIMED. Every loadPlaybooks() call revalidates the last result
// against a stat FINGERPRINT of every file it was read from — each seed file,
// the catalog store file, the overlay directory and each overlay `*.json` —
// in one parallel batch, and compares the plugin records by (id, slug, plugin,
// body).
// Any difference, a stat error other than ENOENT, or a throwing plugin
// provider takes the full load. So an edit that completed before a call began
// governs that call, and an unchanged set costs one stat batch and no read.
//
// ORDER. A full load stats the directory before listing it and every file
// before the loader reads it, so a change racing the load moves a field the
// next call compares.
//
// RACY ENTRIES. A filesystem timestamp is coarse (one kernel tick, or up to
// 2 s on FAT), so a same-size rewrite inside one granule can leave every
// field equal. A fingerprint any of whose times falls within RACY_WINDOW_MS of
// the moment it was taken is therefore never trusted: the next call reloads.
//
// COALESCING. A call joins a revalidation only if that one started after the
// call arrived; otherwise it waits for the next. At most one runs and one is
// queued, so the cost is bounded independent of the call rate and joining
// never serves a pre-edit answer.
//
// TIME BOX. A revalidation that has not settled after
// DEFINITIONS_REVALIDATE_TIMEOUT_MS (an fs op that never returns) is abandoned:
// its waiters reject, and the next call starts a fresh one instead of queuing
// behind it for the life of the process. The box is strictly longer than the
// http hook timeout (HOOK_HTTP_TIMEOUT_S, src/settings.ts — not imported:
// settings.ts reaches this module through toolResultNudges.ts), so it fires
// only after the CLI has stopped waiting on that check.

export const RACY_WINDOW_MS = 2000;
export const DEFINITIONS_REVALIDATE_TIMEOUT_MS = 690_000;

type Stamp = string; // `<path>=<ino>:<size>:<mtimeNs>:<ctimeNs>` or `<path>=ENOENT`
interface Cached {
  dir: string;
  listing: string[]; // overlay *.json file names the fingerprint covers
  stamps: Stamp[];
  records: PluginPlaybookRecord[];
  result: LoadResult;
}

let cached: Cached | null = null;
let running: Promise<LoadResult> | null = null;
let queued: Promise<LoadResult> | null = null;
let clock: () => number = Date.now;

// Tests only: the wall clock RACY_WINDOW_MS is measured against, a fresh
// cache, and no revalidation running or queued (one a failed test left parked
// is forgotten, not awaited). `null` restores Date.now.
export function _setDefinitionsClockForTest(fn: (() => number) | null): void {
  clock = fn ?? Date.now;
  cached = null;
  running = null;
  queued = null;
}

// The stamp of one path, or null on a stat error other than ENOENT (the
// fingerprint is then unusable and the caller takes the full load).
async function stampOf(file: string, racyBeforeNs: bigint): Promise<{ stamp: Stamp; racy: boolean } | null> {
  try {
    const st = await fs.stat(file, { bigint: true });
    const racy = st.mtimeNs >= racyBeforeNs || st.ctimeNs >= racyBeforeNs;
    return { stamp: `${file}=${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`, racy };
  } catch (e) {
    return errCode(e) === 'ENOENT' ? { stamp: `${file}=ENOENT`, racy: false } : null;
  }
}

// One parallel stat batch over `files`: their stamps, or null when any stat
// failed or any entry is racy.
async function stampAll(files: string[]): Promise<Stamp[] | null> {
  const racyBeforeNs = BigInt(clock() - RACY_WINDOW_MS) * 1_000_000n;
  const out = await Promise.all(files.map(f => stampOf(f, racyBeforeNs)));
  if (out.some(o => o === null || o.racy)) return null;
  return out.map(o => o!.stamp);
}

function fixedFiles(dir: string): string[] {
  return [
    ...SEED_PLAYBOOK_IDS.map(id => path.join(PLAYBOOKS_DIR, `${id}.json`)),
    path.join(dir, `${RESERVED_OVERLAY_ID}.json`),
    dir,
  ];
}

const sameRecords = (a: PluginPlaybookRecord[], b: PluginPlaybookRecord[]): boolean =>
  a.length === b.length &&
  a.every((r, i) => r.id === b[i].id && r.slug === b[i].slug && r.plugin === b[i].plugin && r.body === b[i].body);

const sameStamps = (a: Stamp[], b: Stamp[]): boolean => a.length === b.length && a.every((s, i) => s === b[i]);

async function revalidate(): Promise<LoadResult> {
  const dir = overlayDir();
  let plugins: { records: PluginPlaybookRecord[] } | { error: unknown };
  try {
    plugins = { records: await pluginPlaybooksProvider() };
  } catch (error) {
    plugins = { error };
  }
  const prev = cached;
  if (prev && prev.dir === dir && 'records' in plugins && sameRecords(plugins.records, prev.records)) {
    const stamps = await stampAll([...fixedFiles(dir), ...prev.listing.map(n => path.join(dir, n))]);
    if (stamps && sameStamps(stamps, prev.stamps)) return prev.result;
  }
  cached = null;
  // The directory is stamped before it is listed, and every file before the
  // loader reads it (see ORDER above).
  const fixed = await stampAll(fixedFiles(dir));
  let listing: string[] | null = null;
  if (fixed) {
    try {
      listing = (await fs.readdir(dir)).filter(n => n.endsWith('.json') && n !== `${RESERVED_OVERLAY_ID}.json`).sort();
    } catch (e) {
      if (errCode(e) === 'ENOENT') listing = [];
    }
  }
  const listed = listing ? await stampAll(listing.map(n => path.join(dir, n))) : null;
  const result = await loadFrom(plugins);
  if (fixed && listing && listed && 'records' in plugins) {
    cached = { dir, listing, stamps: [...fixed, ...listed], records: plugins.records, result };
  }
  return result;
}

function startRevalidation(): Promise<LoadResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const p = new Promise<LoadResult>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(
      `playbook definitions: revalidation did not settle within ${DEFINITIONS_REVALIDATE_TIMEOUT_MS} ms; abandoned`,
    )), DEFINITIONS_REVALIDATE_TIMEOUT_MS);
    timer.unref?.();
    revalidate().then(resolve, reject);
  }).finally(() => clearTimeout(timer));
  running = p;
  const clear = (): void => { if (running === p) running = null; };
  p.then(clear, clear);
  return p;
}

// The loaded definitions, revalidated per call (see "definition cache" above).
// Callers share the result object until a definition changes.
export function loadPlaybooks(): Promise<LoadResult> {
  if (!running) return startRevalidation();
  if (!queued) {
    const settled = (): void => {};
    queued = running.then(settled, settled).then(() => {
      queued = null;
      return startRevalidation();
    });
  }
  return queued;
}

// The owning plugin of a namespaced playbook id, or null for a built-in or
// user-overlay one. Read off the id alone (see the `/` invariant above), so it
// answers for a playbook that is not currently loaded.
function pluginIdOfPlaybook(id: string): string | null {
  const i = id.indexOf('/');
  return i > 0 ? id.slice(0, i) : null;
}

export async function listPlaybooks() {
  const { playbooks, errors } = await loadPlaybooks();
  return {
    playbooks: [...playbooks.values()].map(pb => ({
      ...playbookSummary(pb),
      ...(pb.plugin !== undefined && { plugin: pb.plugin }),
    })),
    // Load-time rejections. Without this a hand-authored definition that fails
    // validation is simply absent, with no way to find out why.
    errors,
  };
}

// Why a playbook a binding names is not loaded, and what restores it — the one
// wording every "no longer loaded" surface splices in. For a plugin id the
// cause is NOT asserted: the reason builders see only the loaded map, which
// cannot tell a disabled plugin from an unavailable plugin host, an invalid
// body, or a plugin whose whole manifest is invalid (a missing playbook file, a
// bad role binding — enabled still, but dropped from contributors). The text
// routes the reader to list_playbooks' errors for an unavailable host (a
// `plugins` entry) and an invalid body (an entry under the id). A disabled
// plugin and an invalid manifest both show there only as absence; the text
// names both, sending the manifest case to the plugin's Settings → Plugins row,
// where its errors live and re-enabling is refused.
export function missingPlaybookCause(id: string): string {
  const plugin = pluginIdOfPlaybook(id);
  if (plugin === null) return 'its definition was removed or renamed';
  return `it is contributed by plugin '${plugin}', which is not currently providing it. list_playbooks' errors ` +
    `says why: an entry under 'plugins' means the plugin host is unavailable, one under '${id}' means the ` +
    'plugin ships an invalid definition; with neither, the plugin is disabled (re-enabling it in Settings → ' +
    'Plugins restores it with every binding intact), removed, no longer declares it, or its manifest is invalid ' +
    'as a whole — its Settings → Plugins row carries the errors, and re-enabling is refused until it is fixed';
}

// ── the pure policy decision ────────────────────────────────────────────────

export type RefusalCode =
  | 'PLAYBOOK_UNKNOWN' | 'STAGE_UNKNOWN' | 'STAGE_NOT_SPAWNABLE' | 'TRANSITION_ILLEGAL'
  | 'NEEDS_UNSATISFIED' | 'NEEDS_WORKER_GONE' | 'ARG_PIN_CONFLICT' | 'TOOL_DENIED_IN_STAGE' | 'STAGE_AT_CAPACITY'
  | 'PLAYBOOK_MISMATCH' | 'FORWARD_DENIED_IN_STAGE';

export interface LegalMoves {
  playbook: string | null;
  stage: string | null;
  // Every edge out of `stage`, with the tool that drives it.
  transitions: Array<{ to: string; via: string }>;
}

// What the call DID to the graph, so the enforcement gate knows what to record.
// A self-edge ('self') and an ordinary governed call ('none') move nothing.
export interface Move {
  // 'resume' — spawn_instance({resume}) bringing a playbook-tracked worker back.
  // It carries `to` + `playbook` like a 'spawn', both read off the SESSION RECORD
  // rather than the arguments, but it is a distinct kind because it enters no
  // stage: see decideResume.
  kind: 'spawn' | 'resume' | 'transition' | 'self' | 'none';
  from?: string;
  to?: string;
  via?: string;
  // Set on a 'spawn' only: the playbook the new worker is bound to, which on a
  // non-root spawn is INHERITED from the `provenance` ancestors rather than supplied.
  // Carried here so the gate can write the spawn's `bind` without re-deriving
  // that inheritance.
  playbook?: string;
}

export type Decision =
  | { ok: true; patchedArgs: Record<string, unknown>; move: Move }
  | { ok: false; code: RefusalCode; reason: string; legalMoves: LegalMoves };

export interface DecideInput {
  toolName: string;
  args: Record<string, unknown>;
  projection: Projection;
  playbooks: Map<string, Playbook>;
  // THE liveness oracle (InstanceManager.isSessionLive) — REQUIRED, not
  // defaulted: a default reading the projection would be the second liveness
  // authority this module exists to eliminate. Every call site must supply one.
  isLive: (sessionId: string) => boolean;
  // spawn_instance({resume})'s PUBLIC id, when the caller reached us through the
  // MCP transport. `args.resume` is deliberately NOT it: the transport leaves an
  // exact segment id there so create() opens the transcript the caller named
  // (InstanceManager.resolveResumeRef), while `bySession` is keyed by public id.
  // Absent ⇒ fall back to `args.resume`, which is right for every caller that
  // already holds a handle (the REST route, and this module's own tests).
  resumeHandle?: string;
}

export function legalMovesFrom(playbook: Playbook | null, stage: string | null): LegalMoves {
  const transitions = playbook && stage
    ? playbook.transitions.filter(t => t.from === stage).map(t => ({ to: t.to, via: t.on ?? 'send_prompt' }))
    : [];
  return { playbook: playbook?.id ?? null, stage, transitions };
}

// TWO SCOPE RULES, and they are deliberately different:
//   • PERMISSION (`tools`) is read from the worker's CURRENT stage — "may this
//     worker be subjected to this call?"
//   • ENTRY CONDITIONS (`needs`, `pin`) are read from the RESULTING stage —
//     the entered stage for a spawn, the destination for a transition, the
//     current stage otherwise. "What must a worker in this stage look like?"
// resolveMove is what makes the split inspectable; implementing it backwards is
// easy, so both directions have their own test.
export interface ResolvedMove {
  currentStage: string | null;
  resultingStage: string | null;
  kind: Move['kind'];
  via?: string;
  // Set when the requested move is not a legal edge.
  illegal?: { code: 'TRANSITION_ILLEGAL' | 'STAGE_UNKNOWN'; reason: string };
}

export function resolveMove(
  { toolName, args, playbook, currentStage }:
  { toolName: string; args: Record<string, unknown>; playbook: Playbook; currentStage: string },
): ResolvedMove {
  // send_prompt ALWAYS carries `stage`, which makes it the default driver.
  if (toolName === 'send_prompt' && typeof args.stage === 'string') {
    const target = args.stage;
    if (target === currentStage) {
      // SELF-EDGE. Implicitly legal and never checked against the edge set, and
      // it does NOT re-run the stage's `needs`. Load-bearing: every ordinary
      // follow-up prompt is a self-edge, so without this rule every one of them
      // is refused. (The current stage's `tools` permission and its `pin`
      // still apply — the resulting stage IS the current stage.) A DECLARED
      // self-loop changes nothing: it moves no stage, so it is never routed
      // through the transition branch below.
      return { currentStage, resultingStage: currentStage, kind: 'self' };
    }
    if (!playbook.stages[target]) {
      return {
        currentStage, resultingStage: null, kind: 'none',
        illegal: { code: 'STAGE_UNKNOWN', reason: `'${target}' is not a stage of playbook '${playbook.id}'.` },
      };
    }
    const edge = playbook.transitions.find(t => t.from === currentStage && t.to === target);
    if (!edge) {
      return {
        currentStage, resultingStage: null, kind: 'none',
        illegal: {
          code: 'TRANSITION_ILLEGAL',
          reason: `playbook '${playbook.id}' has no transition ${currentStage} -> ${target}.`,
        },
      };
    }
    if (edge.on) {
      return {
        currentStage, resultingStage: null, kind: 'none',
        illegal: {
          code: 'TRANSITION_ILLEGAL',
          reason: `the ${currentStage} -> ${target} transition has via:'${edge.on}' — that tool drives it and ` +
                  `nothing else can, so send_prompt cannot. Call ${edge.on} instead.`,
        },
      };
    }
    return { currentStage, resultingStage: target, kind: 'transition', via: 'send_prompt' };
  }
  // A declared `on` auto-fires its edge on success.
  const auto = playbook.transitions.find(t => t.from === currentStage && t.on === toolName);
  if (auto) return { currentStage, resultingStage: auto.to, kind: 'transition', via: toolName };
  return { currentStage, resultingStage: currentStage, kind: 'none' };
}

export function decide(
  { toolName: rawToolName, args, projection, playbooks, isLive, resumeHandle }: DecideInput,
): Decision {
  const toolName = normalizeToolName(rawToolName);
  return toolName === 'spawn_instance'
    ? decideSpawn({ args, projection, playbooks, isLive, resumeHandle })
    : decideTargeted({ toolName, args, projection, playbooks, isLive });
}

// spawn_instance is governed by the stage being ENTERED: there is no "current"
// worker (the conductor itself is in no stage), so that one stage supplies both
// the permission (is it spawnable?) and the entry conditions (needs, pin).
function decideSpawn(
  { args, projection, playbooks, isLive, resumeHandle }:
  { args: Record<string, unknown>; projection: Projection; playbooks: Map<string, Playbook>;
    isLive: (sessionId: string) => boolean; resumeHandle?: string },
): Decision {
  const provenanceArg = isRecord(args.provenance) ? args.provenance : {};
  const suppliedProvenance: Record<string, string> = {};
  for (const [stage, sid] of Object.entries(provenanceArg)) {
    if (typeof sid === 'string') suppliedProvenance[stage] = sid;
  }
  const noMoves: LegalMoves = { playbook: null, stage: null, transitions: [] };

  // A RESUME OF A TRACKED WORKER IS NOT A SPAWN. The binding is already on the
  // session record, so it is read from there rather than demanded again — which
  // is what makes the bare spawn_instance({resume}) the SESSION_NOT_LIVE refusal
  // names actually work. A `resume` naming no tracked worker falls through to the
  // run-root logic below, so adopting a loose session by naming playbook + stage
  // is unchanged.
  // THE HANDLE, not necessarily the string create() will be handed: `bySession`
  // is keyed by public id, and the transport leaves an exact SEGMENT id in
  // `args.resume` untouched so the resume opens the transcript it names (see
  // DecideInput.resumeHandle). Every id this function prints or looks up is the
  // handle — a segment's first 8 chars would read like a public id and be none.
  const resumeId = resumeHandle || (typeof args.resume === 'string' ? args.resume : '');
  const recorded = resumeId ? projection.bySession.get(resumeId) : undefined;
  if (recorded) return decideResume({ args, resumeId, recorded, playbooks });

  // Playbook binding: declared at the run root, inherited along `needs` edges.
  let playbookId: string | null = null;
  const ancestors = Object.values(suppliedProvenance);
  if (ancestors.length > 0) {
    const seen = new Set<string>();
    for (const sid of ancestors) {
      const st = projection.bySession.get(sid);
      if (!st) {
        return refuse('NEEDS_UNSATISFIED',
          `provenance names sessionId '${sid}', which is not a playbook-tracked worker — its playbook and stage ` +
          'are unknown, so it cannot satisfy a `needs` entry.', noMoves);
      }
      seen.add(st.playbook);
    }
    if (seen.size > 1) {
      return refuse('PLAYBOOK_MISMATCH',
        `the workers named in \`provenance\` disagree about their playbook (${[...seen].sort().join(', ')}) — ` +
        'a spawn inherits one playbook along its `needs` edges.', noMoves);
    }
    playbookId = [...seen][0];
    if (typeof args.playbook === 'string' && args.playbook && args.playbook !== playbookId) {
      return refuse('PLAYBOOK_MISMATCH',
        `playbook '${args.playbook}' was supplied, but this spawn inherits '${playbookId}' from the workers ` +
        'named in `provenance`. Omit `playbook` on a non-root spawn, or name the inherited one.', noMoves);
    }
  } else if (typeof args.playbook === 'string' && args.playbook) {
    playbookId = args.playbook;
  } else if (resumeId) {
    // Reached only when `resume` names a session the projection holds nothing for —
    // the tracked case returned above. Naming the case matters: the remedy for an
    // untracked session (declare a binding) is not the remedy for a mistyped id
    // (re-send a good one).
    return refuse('PLAYBOOK_UNKNOWN',
      `session ${short(resumeId)} is not playbook-tracked — the event log holds no playbook/stage for it, ` +
      'so resuming it starts a new run and must name a `playbook` and a `stage`. ' +
      `Known playbooks: ${knownPlaybooksHint(playbooks)}.`, noMoves);
  } else {
    return refuse('PLAYBOOK_UNKNOWN',
      'this spawn has no `provenance`, so it starts a new run and must name a `playbook` and a `stage`. ' +
      `Known playbooks: ${knownPlaybooksHint(playbooks)}.`, noMoves);
  }

  const playbook = playbooks.get(playbookId);
  if (!playbook) {
    return refuse('PLAYBOOK_UNKNOWN',
      `no playbook '${playbookId}'. Known playbooks: ${knownPlaybooksHint(playbooks)}.`,
      noMoves);
  }

  const stageName = typeof args.stage === 'string' ? args.stage : '';
  if (!stageName) {
    return refuse('STAGE_UNKNOWN',
      `spawn_instance must name the \`stage\` to enter. Playbook '${playbook.id}' can be entered at: ` +
      `${playbook.entryStages.join(', ')} (or a stage whose \`needs\` you satisfy).`,
      legalMovesFrom(playbook, null));
  }
  const stage = playbook.stages[stageName];
  if (!stage) {
    return refuse('STAGE_UNKNOWN',
      `playbook '${playbook.id}' has no stage '${stageName}'. Stages: ${Object.keys(playbook.stages).join(', ')}.`,
      legalMovesFrom(playbook, null));
  }

  // Permission for a spawn IS the spawnability check (spawn_instance fails closed).
  if (!isSpawnable(stage)) {
    return refuse('STAGE_NOT_SPAWNABLE',
      `stage '${stageName}' of playbook '${playbook.id}' does not declare spawn_instance, so a worker cannot ` +
      `be created directly in it — it is transition-only. Spawnable stages: ` +
      `${Object.keys(playbook.stages).filter(s => isSpawnable(playbook.stages[s])).join(', ') || '(none)'}.`,
      legalMovesFrom(playbook, stageName));
  }

  // `needs` before capacity: the run whose slots are being counted is the one the
  // `needs` targets belong to, so there is nothing meaningful to count until
  // those targets are known-good. (decideTargeted checks them in the same order.)
  const needsRefusal = checkNeeds({ playbook, stage, stageName, suppliedProvenance, projection, subject: null, isLive });
  if (needsRefusal) return needsRefusal;

  // Capacity is scoped to the RUN (the connected component), not globally. Only
  // a non-root spawn joins an existing run, so a root spawn always has room.
  if (stage.workers === 'one' && ancestors.length > 0) {
    const anchor = ancestors[0];
    const blockers = liveSessionsInStage(projection, anchor, stageName, isLive);
    if (blockers.length > 0) {
      return refuse('STAGE_AT_CAPACITY',
        capacityReason(stageName, blockers[0]),
        legalMovesFrom(playbook, stageName));
    }
  }

  return applyPin({
    stage, stageName, playbook, toolName: 'spawn_instance', args,
    move: { kind: 'spawn', to: stageName, playbook: playbook.id },
    // ADOPTION — `resume` naming a session the projection holds nothing for. It
    // genuinely declares a new binding (hence the `spawn` move), but it creates
    // no process, so the spawn-shape half of the pin has no subject. Same rule as
    // decideResume's, stated there.
    ...(resumeId ? { skipPins: SPAWN_SHAPE_PINS } : {}),
  });
}

// spawn_instance({resume}) where the resumed session IS playbook-tracked.
//
// A RESUME IS NOT A STAGE ENTRY — one principle, and it decides every check at
// once: no spawnability, no `needs`, no capacity count. The worker is already
// bound to this stage and already belongs to this run; it is coming back to where
// it was, not arriving. One of those follows necessarily rather than as a
// preference: spawnability — a worker that transitioned into a transition-only
// stage (say solo's `implement`) and then died must still be resumable, and
// isSpawnable is false for exactly those stages.
//
// `pin` SPLITS, and it is the one check a resume does not skip wholesale:
//   • SPAWN-SHAPE keys (SPAWN_SHAPE_PINS, above applyPin) are dropped. relay's
//     `plan` pins createWorktree, and injecting it would hand a resumed session a
//     brand-new worktree — a cwd that by construction holds none of its history.
//     `title` is dropped too: it names the session at birth and must not undo a rename.
//   • POLICY keys — `mode`, above all — still apply, filled or refused exactly as
//     on a spawn. Skipping them would be a WIDENING, not a simplification: with
//     no pinned mode and none supplied, _doCreateResolved falls back to
//     effectiveResumeMode(null) = DEFAULT_RESUME_MODE, i.e. bypassPermissions
//     (src/sessionModes.ts) — inside a stage that asked for something narrower.
//     A resume never grants; it re-asserts what the stage declared.
// So `patchedArgs` is the caller's own `args` object whenever the policy
// remainder is empty, which is the common case.
//
// The binding therefore comes off the record, and a supplied one is checked
// against it rather than applied: MATCH-OR-REFUSE, the same rule (and the same
// PLAYBOOK_MISMATCH code) a non-root spawn already uses for an inherited playbook
// — "omit it, or name the recorded one". `playbook` and `stage` are checked
// INDEPENDENTLY: a matching playbook with a differing stage is still a conflict.
function decideResume(
  { args, resumeId, recorded, playbooks }:
  { args: Record<string, unknown>; resumeId: string; recorded: WorkerState; playbooks: Map<string, Playbook> },
): Decision {
  const playbook = playbooks.get(recorded.playbook) ?? null;
  const bound = `'${recorded.playbook}'/'${recorded.stage}'`;
  const moves = legalMovesFrom(playbook, recorded.stage);

  // Same fact as decideTargeted's: definitions are not pinned to a run, so a
  // worker can outlive its own. Refused here rather than resumed into nothing.
  // A recorded STAGE that no longer exists is deliberately not checked — nothing
  // on this path reads the stage object, and the next send_prompt gets
  // decideTargeted's STAGE_UNKNOWN, which explains the same cause.
  if (!playbook) {
    return refuse('PLAYBOOK_UNKNOWN',
      `session ${short(resumeId)} is bound to playbook '${recorded.playbook}', which is no longer loaded — ` +
      `${missingPlaybookCause(recorded.playbook)}. Playbook definitions are not pinned to a worker. ` +
      `Known playbooks: ${knownPlaybooksHint(playbooks)}.`, moves);
  }

  if (isRecord(args.provenance) && Object.keys(args.provenance).length > 0) {
    return refuse('PLAYBOOK_MISMATCH',
      `spawn_instance({resume:"${short(resumeId)}"}) restores a worker already bound to ${bound}; a resume enters ` +
      'no stage, so it satisfies no `needs` and takes no `provenance`. Drop `provenance` to resume it, or omit ' +
      '`resume` to spawn a new worker into that stage.', moves);
  }

  const suppliedPlaybook = typeof args.playbook === 'string' && args.playbook ? args.playbook : null;
  const suppliedStage = typeof args.stage === 'string' && args.stage ? args.stage : null;
  if ((suppliedPlaybook !== null && suppliedPlaybook !== recorded.playbook)
      || (suppliedStage !== null && suppliedStage !== recorded.stage)) {
    // BOTH pairs are printed. One refusal has to be enough to retry legally —
    // the same standard the run-root PLAYBOOK_UNKNOWN meets by listing every
    // playbook with its entry stages.
    return refuse('PLAYBOOK_MISMATCH',
      `spawn_instance({resume:"${short(resumeId)}"}) restores a worker already bound to ${bound}, but this call ` +
      `names '${suppliedPlaybook ?? recorded.playbook}'/'${suppliedStage ?? recorded.stage}'. A resume inherits ` +
      'its binding from the session record — omit `playbook`/`stage`, or name the recorded pair.', moves);
  }

  const move: Move = { kind: 'resume', to: recorded.stage, playbook: recorded.playbook };
  // A recorded stage that no longer exists is deliberately not an error here (see
  // the header) — and with no stage object there is simply no pin to read. The
  // resume goes through; the next send_prompt reports STAGE_UNKNOWN.
  const stage = playbook.stages[recorded.stage];
  if (!stage) return { ok: true, patchedArgs: args, move };
  return applyPin({
    stage, stageName: recorded.stage, playbook, toolName: 'spawn_instance', args, move,
    skipPins: SPAWN_SHAPE_PINS,
  });
}

function decideTargeted(
  { toolName, args, projection, playbooks, isLive }:
  { toolName: string; args: Record<string, unknown>; projection: Projection; playbooks: Map<string, Playbook>;
    isLive: (sessionId: string) => boolean },
): Decision {
  const sessionId = typeof args.sessionId === 'string' ? args.sessionId : '';
  const subject = sessionId ? projection.bySession.get(sessionId) : undefined;

  // ONE EVALUATION, TWO CONSUMPTION POINTS. The forward source is a second
  // subject of this call (see checkForwardSource), and the ordering is
  // load-bearing in both directions:
  //   • The TARGET's own permission wins when the target is tracked — "you may
  //     not call send_prompt on this worker at all" subsumes any argument-level
  //     objection, and reporting it first costs one round-trip instead of two.
  //   • The source check still fires when the target is UNTRACKED, which is why
  //     it cannot live inside the tracked-subject branch below.
  const forwardRefusal = checkForwardSource({ args, projection, playbooks, subject });

  // Not a playbook-tracked worker (not conducted at all, or spawned before this
  // process began tracking the run) — ungoverned, nothing to check.
  if (!subject) return forwardRefusal ?? { ok: true, patchedArgs: args, move: { kind: 'none' } };

  const playbook = playbooks.get(subject.playbook);
  if (!playbook) {
    // §9 settled: definitions are NOT pinned to a run, so a live worker can
    // outlive its definition. Say so plainly — this is not a caller error.
    return refuse('PLAYBOOK_UNKNOWN',
      `worker ${short(sessionId)} is bound to playbook '${subject.playbook}', which is no longer loaded — ` +
      `${missingPlaybookCause(subject.playbook)}` +
      `${pluginIdOfPlaybook(subject.playbook) === null ? ' while this worker was live' : ''}. ` +
      'Playbook definitions are not pinned to a running worker. Retire the worker, or restore the definition. ' +
      `Known playbooks: ${[...playbooks.keys()].sort().join(', ') || '(none)'}.`,
      { playbook: subject.playbook, stage: subject.stage, transitions: [] });
  }
  const currentStage = playbook.stages[subject.stage];
  if (!currentStage) {
    return refuse('STAGE_UNKNOWN',
      `worker ${short(sessionId)} is in stage '${subject.stage}', which no longer exists in playbook ` +
      `'${playbook.id}' — the definition was edited while this worker was live, and playbooks are not pinned ` +
      `to a running worker. This is not a problem with your call. Stages now: ` +
      `${Object.keys(playbook.stages).join(', ')}. Retire the worker, or restore the stage.`,
      { playbook: playbook.id, stage: subject.stage, transitions: [] });
  }

  // ── SCOPE RULE 1: permission from the CURRENT stage ──
  const policy = resolvePolicy(currentStage, toolName);
  if (policy === 'deny') {
    return refuse('TOOL_DENIED_IN_STAGE',
      `${toolName} is denied for a worker in stage '${subject.stage}' of playbook '${playbook.id}'.`,
      legalMovesFrom(playbook, subject.stage));
  }
  if (forwardRefusal) return forwardRefusal;

  const moved = resolveMove({ toolName, args, playbook, currentStage: subject.stage });
  if (moved.illegal) {
    return refuse(moved.illegal.code,
      `worker ${short(sessionId)} is in stage '${subject.stage}': ${moved.illegal.reason}`,
      legalMovesFrom(playbook, subject.stage));
  }

  // ── SCOPE RULE 2: needs + pin from the RESULTING stage ──
  const resultingName = moved.resultingStage as string;
  const resulting = playbook.stages[resultingName];
  const move: Move =
    moved.kind === 'transition'
      ? { kind: 'transition', from: subject.stage, to: resultingName, via: moved.via }
      : { kind: moved.kind };

  // A self-edge does NOT re-run the stage's `needs` (and neither does a call
  // that moves nothing) — only an ENTRY into a stage does.
  if (moved.kind === 'transition') {
    const suppliedProvenance: Record<string, string> = {};
    if (isRecord(args.provenance)) {
      for (const [s, sid] of Object.entries(args.provenance)) if (typeof sid === 'string') suppliedProvenance[s] = sid;
    }
    const needsRefusal = checkNeeds({
      playbook, stage: resulting, stageName: resultingName, suppliedProvenance, projection, subject: sessionId, isLive,
    });
    if (needsRefusal) return needsRefusal;

    if (resulting.workers === 'one') {
      const blockers = liveSessionsInStage(projection, sessionId, resultingName, isLive);
      if (blockers.length > 0) {
        return refuse('STAGE_AT_CAPACITY',
          capacityReason(resultingName, blockers[0]),
          legalMovesFrom(playbook, subject.stage));
      }
    }
  }

  return applyPin({ stage: resulting, stageName: resultingName, playbook, toolName, args, move });
}

// `needs` — WORKER PROVENANCE (not argument values; that is `pin`). The
// caller passes {stage: sessionId}; each named worker must be in the run, must
// have passed through the anchor stage, and must satisfy the entry's `liveness`
// and `position`.
//
// LIVENESS IS CHECKED BEFORE POSITION, deliberately: a worker that is both gone
// and moved on should report the gone-ness, which is the more actionable fact
// and the one that subsumes the other. A test pins the order.
// The prose form of one entry, for the "you did not pass it" refusal. The
// strict default renders as plainly as it reads in the definition.
function describeNeed(need: NeedsEntry): string {
  const who = need.liveness === 'live' ? 'live worker'
    : need.liveness === 'retired' ? 'RETIRED worker'
    : 'worker';
  if (need.position.includes(WILDCARD)) return `${who} that has passed through stage '${need.stage}'`;
  const where = need.position.map(s => `'${s}'`).join(' or ');
  return need.position.length === 1 && need.position[0] === need.stage
    ? `${who} in stage ${where}`
    : `${who} that has passed through stage '${need.stage}' and is now in ${where}`;
}

function checkNeeds(
  { playbook, stage, stageName, suppliedProvenance, projection, subject, isLive }:
  { playbook: Playbook; stage: Stage; stageName: string; suppliedProvenance: Record<string, string>;
    projection: Projection; subject: string | null; isLive: (sessionId: string) => boolean },
): Decision | null {
  const moves = legalMovesFrom(playbook, stageName);
  // Run scoping's anchor. On a TRANSITION the subject already belongs to a run,
  // so a worker from another run cannot satisfy its entry conditions — this is
  // what keeps two concurrent runs of the same playbook independent. On a SPAWN
  // the `needs` edges are what DEFINE the run, so there is nothing to compare
  // against yet; instead every named worker must already share one component,
  // or the new worker's run would be ambiguous.
  const anchor = subject ?? Object.values(suppliedProvenance)[0];
  for (const need of stage.needs) {
    const sid = suppliedProvenance[need.stage];
    if (!sid) {
      return refuse('NEEDS_UNSATISFIED',
        `stage '${stageName}' of playbook '${playbook.id}' requires a ${describeNeed(need)}: ` +
        `pass provenance: { "${need.stage}": "<sessionId>" }.` +
        needCensus({ need, playbook, projection, anchor, isLive, moves }),
        moves);
    }
    const refusal = checkNeedEntry({ need, sid, playbook, projection, anchor, isLive, moves });
    if (refusal) return refusal;
  }
  return null;
}

// The run census appended to the "you did not pass it" refusal: which workers
// of the anchor's run would satisfy the need, or that none does and which
// passed through its stage but are gone. Every candidate is judged by
// checkNeedEntry — the gate's own per-worker check — so the census never names
// a worker the gate would then refuse. Provenance is never filled in from it.
// No anchor (a run-root spawn with no provenance) ⇒ no run to count, no census.
// Any anchor that does reach here is playbook-tracked — an untracked provenance
// worker is refused before checkNeeds, and a transition's anchor is its tracked
// subject — so it always has a run root.
function needCensus(
  { need, playbook, projection, anchor, isLive, moves }:
  { need: NeedsEntry; playbook: Playbook; projection: Projection; anchor: string | undefined;
    isLive: (sessionId: string) => boolean; moves: LegalMoves },
): string {
  if (!anchor) return '';
  const members = runMembers(projection, anchor);
  const satisfiers = members.filter(m => checkNeedEntry({ need, sid: m, playbook, projection, anchor, isLive, moves }) === null);
  if (satisfiers.length > 0) return ` Workers in this run that satisfy it: ${satisfiers.map(short).join(', ')}.`;
  const gone = need.liveness === 'live'
    ? members.filter(m => hasEverBeen(projection, m, need.stage) && !isLive(m))
    : [];
  return ' No worker in this run satisfies it right now.' + (gone.length === 0 ? '' :
    ` ${gone.map(short).join(', ')} passed through '${need.stage}' but ${gone.length === 1 ? 'has' : 'have'} ` +
    'no running process — spawn a replacement and name that one.');
}

// One named worker against one `needs` entry: tracked, same playbook,
// provenance, liveness, retirement, position, run scope — in that order.
// null ⇒ it satisfies the entry.
function checkNeedEntry(
  { need, sid, playbook, projection, anchor, isLive, moves }:
  { need: NeedsEntry; sid: string; playbook: Playbook; projection: Projection; anchor: string | undefined;
    isLive: (sessionId: string) => boolean; moves: LegalMoves },
): Decision | null {
  const target = projection.bySession.get(sid);
  if (!target) {
    return refuse('NEEDS_UNSATISFIED',
      `needs.${need.stage} names sessionId '${sid}', which is not a playbook-tracked worker.`, moves);
  }
  if (target.playbook !== playbook.id) {
    return refuse('PLAYBOOK_MISMATCH',
      `needs.${need.stage} names a worker on playbook '${target.playbook}', not '${playbook.id}'.`, moves);
  }
  // PROVENANCE — the anchor. Always required; it is what the `needs` key means.
  if (!hasEverBeen(projection, sid, need.stage)) {
    return refuse('NEEDS_UNSATISFIED',
      `needs.${need.stage} requires worker ${short(sid)} to have passed through stage '${need.stage}', but its ` +
      `history is: ${target.stageHistory.join(' -> ')}.`, moves);
  }
  // LIVENESS — before position (see the header).
  if (need.liveness === 'live' && !isLive(sid)) {
    return refuse('NEEDS_WORKER_GONE',
      `needs.${need.stage} requires worker ${short(sid)} to still be running, but it has no running process ` +
      `(last known stage '${target.stage}'). This is not a wiring mistake: the worker you named is gone. Spawn ` +
      `a replacement and name that one, or use a stage whose needs declare liveness:"any".`,
      moves);
  }
  if (need.liveness === 'retired' && isLive(sid)) {
    return refuse('NEEDS_UNSATISFIED',
      `needs.${need.stage} requires worker ${short(sid)} to be RETIRED before this stage is entered, but it is ` +
      `still running (in '${target.stage}'). Retire it first: kill_instance({sessionId: "${short(sid)}"}).`,
      moves);
  }
  // POSITION — the acceptable current stages.
  if (!need.position.includes(WILDCARD) && !need.position.includes(target.stage)) {
    return refuse('NEEDS_UNSATISFIED',
      `needs.${need.stage} accepts worker ${short(sid)} only in ${need.position.map(s => `'${s}'`).join(' or ')}, ` +
      `but it is in '${target.stage}'. If '${target.stage}' should be acceptable here, add it to that stage's ` +
      'needs.position.',
      moves);
  }
  // RUN SCOPE — see checkNeeds' anchor.
  if (anchor && anchor !== sid && runRootOf(projection, anchor) !== null && !sameRun(projection, anchor, sid)) {
    return refuse('NEEDS_UNSATISFIED',
      `needs.${need.stage} names worker ${short(sid)}, which belongs to a different run than ` +
      `${short(anchor)}. \`needs\` is scoped to one run — a worker from another run cannot satisfy it.`,
      moves);
  }
  return null;
}

// The FORWARD SOURCE — send_prompt's second subject. A forward READS that
// worker's recent output (selectRecentMessages, src/mcp/handlers.ts), so the
// source is checked for `get_recent_messages` against ITS OWN current stage.
// PERMISSION ONLY: `stage`/`provenance` on this call belong to the TARGET, so
// running the target's move against the source would refuse relay's own
// implement<-plan forward as a TRANSITION_ILLEGAL plan -> implement.
//
// Only the deny/allow axis is read. A `pin` names argument values of a CALL,
// and a forward makes no get_recent_messages call to constrain.
//
// Run membership is deliberately NOT checked — see protocol/playbooks.md's known
// limitations. freeform declares no `needs`, so its workers are each their own
// run root and a same-run rule would refuse the fan-out that stage invites.
//
// `legalMoves` is the TARGET's: it answers "where can the worker you are
// driving go", and edges out of the source's stage are noise.
function checkForwardSource(
  { args, projection, playbooks, subject }:
  { args: Record<string, unknown>; projection: Projection; playbooks: Map<string, Playbook>;
    subject: WorkerState | undefined },
): Decision | null {
  // Malformed `forward` is the handler's case (FORWARD_SESSION_UNKNOWN); policy
  // does not duplicate an argument check.
  const forward = asRecord(args.forward);
  const sourceId = typeof forward.sessionId === 'string' ? forward.sessionId : '';
  if (!sourceId) return null;

  // Not playbook-tracked ⇒ ungoverned, the same rule an untracked TARGET gets.
  const source = projection.bySession.get(sourceId);
  if (!source) return null;

  // Definition drift on the source passes: resolvePolicy defaults to `allow`, so
  // an unresolvable stage lands where an unauthored one does, and the source's
  // own next call already reports the drift with its existing codes.
  const sourcePlaybook = playbooks.get(source.playbook);
  const sourceStage = sourcePlaybook?.stages[source.stage];
  if (!sourceStage) return null;

  if (resolvePolicy(sourceStage, 'get_recent_messages') !== 'deny') return null;

  const targetPlaybook = subject ? playbooks.get(subject.playbook) ?? null : null;
  return refuse('FORWARD_DENIED_IN_STAGE',
    `forward names worker ${short(sourceId)} as the source, but get_recent_messages is denied for a worker in ` +
    `stage '${source.stage}' of playbook '${source.playbook}' — a forward READS that worker's recent output, so ` +
    'the source needs that permission. Drop `forward`, or forward from a worker whose stage permits the read.',
    legalMovesFrom(targetPlaybook, subject?.stage ?? null));
}

// The pinned args a RESUME drops: every one describes how to CREATE a process
// (or, for `title`, how to name the session at its creation), and a resume's
// subject already exists. `createWorktree` is the damaging one —
// injecting it hands a resumed session a brand-new worktree, at a cwd that by
// construction holds none of its history — and `model` is merely moot, since
// the session record (else the jsonl) recovers it. `backend` goes with `model`:
// it only picks among the backends serving a named model id, so injected alone
// it gets the resume refused BAD_MODEL, and the session record already holds
// the pair. `title` names the session at birth; the resumed session already has
// its name, which the worker or the human may have changed since, so re-applying
// the pin would overwrite that rename. A title is not policy, so skipping it
// widens nothing.
//
// ENUMERATING WHAT TO STRIP, not what to keep, is the fail-safe direction: a
// future pinned key stays enforced by default rather than being silently
// dropped. Everything not listed is POLICY and still applies — see decideResume.
const SPAWN_SHAPE_PINS: ReadonlySet<string> = new Set(['createWorktree', 'baseWorktree', 'name', 'model', 'backend', 'title']);

// `pin` — ARGUMENT VALUES (not worker provenance; that is `needs`). Omitted
// by the caller ⇒ filled in; supplied and mismatched ⇒ refused. A hard
// constraint, never an overridable default.
//
// `skipPins` names keys to leave alone entirely — neither filled nor checked.
// Only the resume paths pass it, and only SPAWN_SHAPE_PINS.
function applyPin(
  { stage, stageName, playbook, toolName, args, move, skipPins }:
  { stage: Stage; stageName: string; playbook: Playbook; toolName: string;
    args: Record<string, unknown>; move: Move; skipPins?: ReadonlySet<string> },
): Decision {
  const policy = resolvePolicy(stage, toolName);
  if (typeof policy === 'string') return { ok: true, patchedArgs: args, move };
  // Copied only if something is actually filled in, so a call with nothing left
  // to pin hands back the caller's OWN object — which is what makes "a resume's
  // args pass through unchanged" an identity claim rather than a deep-equal one.
  let patched: Record<string, unknown> | null = null;
  for (const [arg, want] of Object.entries(policy.pin)) {
    if (skipPins?.has(arg)) continue;
    if (!(arg in args) || args[arg] === undefined) {
      (patched ??= { ...args })[arg] = want;
      continue;
    }
    if (args[arg] !== want) {
      return refuse('ARG_PIN_CONFLICT',
        `stage '${stageName}' of playbook '${playbook.id}' requires ${toolName} to be called with ` +
        `${arg}=${JSON.stringify(want)}, but ${JSON.stringify(args[arg])} was supplied. This is a hard ` +
        'constraint, not a default — omit the argument and it will be filled in.',
        legalMovesFrom(playbook, stageName));
    }
  }
  return { ok: true, patchedArgs: patched ?? args, move };
}

function refuse(code: RefusalCode, reason: string, legalMoves: LegalMoves): Decision {
  return { ok: false, code, reason, legalMoves };
}

// Every playbook with the stages it can actually be entered at, e.g.
// "solo (enter at: plan), freeform (enter at: freeform)".
//
// Under `enforce` a conductor's FIRST spawn is refused unless it already names a
// playbook — and it has no way to know one without asking. Naming
// the entry stages here, not just the playbook ids, is what makes that refusal
// recoverable in one round-trip instead of two (name, then stage). `legalMoves`
// cannot carry this: it describes edges out of ONE known stage, and there is no
// stage yet. Spawnable-only, since a transition-only entry stage would be a dead
// end (isSpawnable is the same predicate the spawn check below uses).
function knownPlaybooksHint(playbooks: Map<string, Playbook>): string {
  const ids = [...playbooks.keys()].sort();
  if (ids.length === 0) return '(none)';
  return ids.map(id => {
    const pb = playbooks.get(id) as Playbook;
    const entries = pb.entryStages.filter(s => isSpawnable(pb.stages[s]));
    return `${id} (${entries.length > 0 ? `enter at: ${entries.join(', ')}` : 'no spawnable entry stage'})`;
  }).join(', ');
}

function short(sessionId: string): string {
  return sessionId.slice(0, 8);
}

// The STAGE_AT_CAPACITY reason, shared by the spawn and transition sites: names
// the blocking worker (both in the narrative and in the copy-pasteable call —
// sessionId args are prefix-resolved at the MCP boundary, so the shortened id
// works) and offers the `workers:"many"` alternative. Capacity counts LIVE
// processes (InstanceManager.isSessionLive), so a session the orchestrator no
// longer knows about (e.g. after a host reboot) holds no slot at all — there is
// nothing to reconcile and no wedge to recover from.
function capacityReason(stageName: string, blockingSessionId: string): string {
  return `stage '${stageName}' declares workers:"one" and this run already has a live worker in it: ` +
    `${short(blockingSessionId)}. Retire it (kill_instance({sessionId: "${short(blockingSessionId)}"})) to free ` +
    'the slot, or use a playbook whose stage declares workers:"many".';
}
