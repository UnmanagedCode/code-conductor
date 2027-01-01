// The one spawn implementation behind POST /api/instances and the headless
// runner (src/headless/runner.ts): the request body's validation and the
// Settings → Models row a model-less spawn runs on, then create(). Throws a statusCode-bearing error on a refusal, which
// the route's error middleware renders.

import { CONDUCT_PROJECT_NAME } from './conduct.ts';
import { httpError } from './httpError.ts';
import { PLAYBOOK_ENFORCEMENT_MODES, isPlaybookEnforcement } from './playbooks.ts';
import { isKnownTier, CLAUDE_BACKEND_ID, type BackendBinding } from './modelVersions.ts';
import {
  getDefaultSpawnTier, getTierBackend, defaultSpawnBinding, resolveRoleBackend, isResolvableRole,
} from './appSettings.ts';
import type { InstanceLike, InstanceManagerLike } from './instanceTypes.ts';
import { readTopics, setTopicMember } from './topics.ts';
import type { JsonSchema } from './headless/structured.ts';

// `outputSchema` is an argument and never a body field: POST /api/instances
// passes its body here.
export async function spawnFromBody(
  instances: InstanceManagerLike, body: Record<string, unknown>,
  { outputSchema }: { outputSchema?: JsonSchema } = {},
): Promise<InstanceLike> {
  // No context-window input: capacity is resolved server-side from
  // {backend, model} (see resolveContextWindowTokens), never accepted
  // from the client.
  const { project, resume, mode, effort, tier, role, thinking, model, backend, worktree, persistent, debug, autoApprovePlan, playbookEnforcement, pristine, topic } = body;
  // Omitted ⇒ a normal session. Anything but a boolean is refused rather than
  // read by truthiness, so `"false"` cannot make a session persistent.
  if (persistent !== undefined && typeof persistent !== 'boolean') {
    throw httpError(400, 'persistent must be a boolean');
  }
  // Pristine (src/pristine.ts) is New conductor's state and nothing else's.
  if (pristine === true && !(project === CONDUCT_PROJECT_NAME && persistent !== true && resume == null)) {
    throw httpError(400, `pristine applies only to a fresh normal spawn in ${CONDUCT_PROJECT_NAME}`, { code: 'PRISTINE_NOT_FRESH_CONDUCTOR' });
  }
  // `topic` files a fresh conductor under a topic (src/topics.ts) in the same
  // request, so it never shows in Other first; null or omitted means Other.
  if (topic !== undefined && topic !== null) {
    if (typeof topic !== 'string') throw httpError(400, 'topic must be a topic id or null');
    if (!(project === CONDUCT_PROJECT_NAME && resume == null)) {
      throw httpError(400, `topic applies only to a fresh spawn in ${CONDUCT_PROJECT_NAME}`, { code: 'TOPIC_NOT_FRESH_CONDUCTOR' });
    }
    if (!readTopics().topics.some(t => t.id === topic)) throw httpError(404, `topic ${topic} not found`, { code: 'TOPIC_NOT_FOUND' });
  }
  // Ingress validation for the enforcement level — instances.ts stores it
  // as an already-narrowed type, so the allow-list is checked here.
  if (playbookEnforcement !== undefined && !isPlaybookEnforcement(playbookEnforcement)) {
    throw httpError(400, `playbookEnforcement must be one of ${PLAYBOOK_ENFORCEMENT_MODES.join(' | ')}`);
  }
  // `tier`/`role` name the Settings → Models row this spawn resolves `model`,
  // `backend` and (when `effort` is omitted) the default effort from. A fresh
  // spawn that names no model runs on such a row, never the account default
  // (docs/models.md → Capability tiers & roles).
  //
  // "Names no model" is tested on the TRIMMED value: `_doCreate` trims `model`
  // itself, so an untrimmed check would let `model:""` through to a bare
  // `claude` on the account default. `backend` is trimmed the same way. A
  // whitespace-only `model` deliberately differs from MCP, which refuses it
  // BAD_MODEL; here it reads as absent and resolves a row.
  //
  // `role` ranks above `tier`, as in resolveSpawnEffort, and the name forwarded to
  // create() is the TRIMMED one that resolved the binding: a padded `role` would
  // otherwise resolve the model here and then go unrecognised by
  // resolveSpawnEffort, splitting the two axes across different rows.
  const named = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() ? v.trim() : null;
  let spawnModel = named(model);
  let spawnBackend = named(backend);
  let spawnTier = tier as string | undefined;
  let spawnRole = role as string | undefined;
  // The row a model-less fresh spawn runs on, plus the side effect of committing
  // to it: the name forwarded for effort is the one that resolved the binding.
  const takeSpawnRow = (): BackendBinding => {
    const namedRole = named(role);
    const namedTier = named(tier);
    if (namedRole && isResolvableRole(namedRole)) {
      // No need to clear a stale `tier`: resolveSpawnEffort ranks role above it.
      spawnRole = namedRole;
      return resolveRoleBackend(namedRole);
    }
    if (namedTier && isKnownTier(namedTier)) {
      spawnTier = namedTier;
      return getTierBackend(namedTier);
    }
    spawnTier = getDefaultSpawnTier();
    return defaultSpawnBinding();
  };
  if (!resume && spawnModel == null && spawnBackend == null) {
    const binding = takeSpawnRow();
    spawnModel = binding.model;
    spawnBackend = binding.backend;
  } else if (!resume && spawnModel == null && spawnBackend === CLAUDE_BACKEND_ID) {
    // A named backend with no model. The row supplies only the MODEL, and only
    // when it is bound to that backend; otherwise the request is refused
    // BACKEND_MODEL_MISSING here, because _doCreate's own guard skips the
    // identity backend. Scoped to the identity backend, the one that would reach
    // the CLI's account default. A substitution backend falls through to
    // _doCreate's refusal: do not fill it from a matching row, which would turn a
    // refusal into a spawn.
    const binding = takeSpawnRow();
    if (binding.backend !== CLAUDE_BACKEND_ID) {
      throw Object.assign(
        new Error(`backend '${spawnBackend}' was named with no model, and the row this spawn resolves to is bound to backend '${binding.backend}' — pass an explicit model, or rebind that row to '${CLAUDE_BACKEND_ID}'`),
        { statusCode: 422, code: 'BACKEND_MODEL_MISSING' },
      );
    }
    spawnModel = binding.model;
  }
  // Each field is asserted to create()'s input type — create() remains the
  // runtime validator (unknown project / bad effort → its own error), so
  // the erased casts change nothing at runtime.
  const inst = await instances.create({
    // Both callers act for a person: the UI's POST and a headless invocation.
    actor: { type: 'human' },
    project: project as string,
    resume: resume as string | undefined,
    mode: mode as string | null | undefined,
    effort: effort as string | null | undefined,
    tier: spawnTier,
    role: spawnRole,
    thinking: thinking as string | null | undefined,
    model: spawnModel,
    backend: spawnBackend,
    worktree: worktree as string | boolean | null | undefined,
    persistent: persistent === true,
    pristine: pristine === true,
    debug: debug as boolean | undefined,
    autoApprovePlan: autoApprovePlan as boolean | undefined,
    playbookEnforcement,
    outputSchema,
  });
  if (typeof topic === 'string') {
    // A fresh launch mints the public id before create() resolves.
    // Best-effort: the conductor is already live, so a failed write (the topic
    // deleted while create() ran, a store that cannot be written) leaves it in
    // Other and the spawn still answers success.
    if (inst.sessionId) {
      try { await setTopicMember(inst.sessionId, { topic }); }
      catch (e) {
        const why = (e as { code?: unknown }).code === 'TOPIC_NOT_FOUND' ? 'the topic was deleted during the spawn' : 'filing it failed';
        console.warn(`spawnFromBody: ${why}; ${inst.sessionId} stays in Other instead of topic ${topic}:`, e);
      }
    } else console.warn(`spawnFromBody: instance ${inst.id} has no sessionId after create(); topic ${topic} not recorded`);
  }
  return inst;
}
