// The data-driven backend REGISTRY: managed vs user rows, template substitution,
// env injection, custom models (backend + required contextWindow), tier/role
// bindings on the {backend, model} shape (validation gates + no-silent-revert),
// the Claude-only familyOf (canonicalize no-op for non-Claude ids), the
// {backend,model}-shaped session backend record, and the Settings routes — plus
// `src/claudeLauncher.ts`'s launch-resolution primitives, of which
// `resolveBackendLaunch` is one and `resolveClaudeBin` the other.

import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { bootServer, api, freshProjectsRoot, rmrf } from './helpers.mjs';
import {
  addCustomModel, getCustomModels, removeCustomModel, isKnownBackendModel, backendModels,
  getTierBackend, setTierBackend, contextWindowForModel, backendsForModel, resolveMidTurnSteering, resolveContextWindowTokens,
  getRoleBinding, setRoleBinding, resolveRoleBackend, setPluginRolesProvider,
  getBackends, getBackend, isKnownBackend, getSubstitutionBackends,
  addBackend, updateBackend, removeBackend,
} from '../src/appSettings.ts';
import {
  familyOf, canonicalizeModel, isKnownClaudeModel, MANAGED_BACKENDS,
  MANAGED_BACKEND_IDS, CLAUDE_BACKEND_ID, DEFAULT_VERSIONS, DEFAULT_TIER_BACKEND, DEFAULT_ROLE_BINDING,
} from '../src/modelVersions.ts';
import { resolveBackendLaunch, backendEnv, resolveClaudeBin } from '../src/claudeLauncher.ts';
import { posixPlatform } from '../src/platform/index.ts';
import { OLLAMA_CLOUD_MODELS } from '../src/ollamaCloudModels.ts';
import { getSessionBackend, setSessionBackend, sessionsFile } from '../src/sessionStore.ts';

const CLAUDE_BIN = { command: '/usr/bin/claude', prefixArgs: [] };

// ── modelVersions: Claude-only familyOf + no-regression ─────────────────────
test('familyOf classifies Claude ids by name only; canonicalize is gated on BACKEND', () => {
  assert.equal(familyOf('claude-opus-4-8'), 'opus');
  assert.equal(familyOf('gemma4:cloud'), null);
  // canonicalize's no-op for a substitution model comes from the `backend`
  // argument, NOT from familyOf returning null. A Claude-SHAPED id on a
  // substitution backend is still returned verbatim — going by the name is
  // exactly the inference that used to truncate registry keys.
  assert.equal(canonicalizeModel('gemma4:cloud', 'ollama'), 'gemma4:cloud');
  assert.equal(canonicalizeModel('claude-sonnet-4-6', 'my-proxy'), 'claude-sonnet-4-6');
  assert.equal(canonicalizeModel('claude-sonnet-5', CLAUDE_BACKEND_ID), 'claude-sonnet-5');
  assert.equal(isKnownClaudeModel('claude-opus-4-8'), true);
  assert.equal(isKnownClaudeModel('gemma4:cloud'), false);
  assert.deepEqual(MANAGED_BACKEND_IDS.slice().sort(), ['claude', 'ollama']);
  assert.equal(DEFAULT_TIER_BACKEND.powerful.backend, CLAUDE_BACKEND_ID);
  assert.equal(typeof DEFAULT_TIER_BACKEND.powerful.model, 'string');
  // The identity row has no template; the ollama row carries the substitution.
  assert.equal(MANAGED_BACKENDS.find(b => b.id === 'claude').template, '');
  assert.equal(MANAGED_BACKENDS.find(b => b.id === 'ollama').template,
    'ollama launch claude --model {model} --yes --');
});

// ── resolveClaudeBin: the CLAUDE_BIN entrance ───────────────────────────────
describe('resolveClaudeBin (CLAUDE_BIN → {command, prefixArgs})', () => {
  // An EMPTY CLAUDE_BIN is a SHIPPED spelling, not a hypothetical:
  // `docker/compose.yaml` carries `CLAUDE_BIN: ${CLAUDE_BIN:-}`, which renders
  // literally as `""`. A default that fires only on `undefined` left `command`
  // empty there, and every spawn — Instance.spawn, health.ts's boot probe,
  // summarize.ts, claudeShellEnv.ts, all of which resolve through this one
  // function — became `spawn('')`.
  const withBin = (v, fn) => {
    const saved = process.env.CLAUDE_BIN;
    if (v === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = v;
    try { fn(); } finally {
      if (saved === undefined) delete process.env.CLAUDE_BIN;
      else process.env.CLAUDE_BIN = saved;
    }
  };

  test('unset, empty and whitespace-only all resolve to the stock claude', () => {
    for (const v of [undefined, '', '   ']) {
      withBin(v, () => {
        assert.deepEqual(resolveClaudeBin(posixPlatform), { command: 'claude', prefixArgs: [] },
          `CLAUDE_BIN=${JSON.stringify(v)} must resolve to the stock claude`);
      });
    }
  });

  // THE GUARD AGAINST OVER-CORRECTING: a `||` on the wrong side of the trim
  // would swallow the two-token test-injection spelling every realProcess test
  // launches through.
  test('the two-token test-injection spelling still splits into command + prefixArgs', () => {
    withBin('node /x/fake.mjs', () => {
      assert.deepEqual(resolveClaudeBin(posixPlatform), { command: 'node', prefixArgs: ['/x/fake.mjs'] });
    });
  });
});

// ── resolveBackendLaunch: THE substitution point ────────────────────────────
describe('resolveBackendLaunch (template-driven launch resolution)', () => {
  test('a blank template runs the resolved claude binary unchanged', () => {
    const claudeBin = { command: '/usr/bin/claude', prefixArgs: ['--extra'] };
    const r = resolveBackendLaunch({ id: 'claude', template: '' }, 'claude-opus-4-7', claudeBin, posixPlatform);
    assert.equal(r.command, '/usr/bin/claude');
    assert.deepEqual(r.prefixArgs, ['--extra']);
    // An absent template behaves identically (defensive: a hand-edited store).
    const r2 = resolveBackendLaunch({ id: 'claude' }, 'claude-opus-4-7', claudeBin, posixPlatform);
    assert.equal(r2.command, '/usr/bin/claude');
    assert.deepEqual(r2.prefixArgs, ['--extra']);
  });

  test('a template becomes command + prefixArgs with {model} substituted', () => {
    const r = resolveBackendLaunch(
      { id: 'ollama', template: 'ollama launch claude --model {model} --yes --' },
      'deepseek-v4-flash:cloud', CLAUDE_BIN, posixPlatform,
    );
    assert.equal(r.command, 'ollama');
    assert.deepEqual(r.prefixArgs, ['launch', 'claude', '--model', 'deepseek-v4-flash:cloud', '--yes', '--']);
  });

  test('{model} substitutes INSIDE a token, so --model={model} works too', () => {
    const r = resolveBackendLaunch(
      { id: 'p', template: 'wrap --model={model} --' }, 'glm-5.2:cloud', CLAUDE_BIN, posixPlatform,
    );
    assert.equal(r.command, 'wrap');
    assert.deepEqual(r.prefixArgs, ['--model=glm-5.2:cloud', '--']);
  });

  // A template need not interpolate `{model}` — a pass-through wrapper forwards the
  // claude args (including `--model`) untouched. It still REQUIRES a model, though:
  // see the next test.
  test('a template with NO {model} tokenizes normally', () => {
    const r = resolveBackendLaunch({ id: 'p', template: 'wrap exec claude --' }, 'mine:v1', CLAUDE_BIN, posixPlatform);
    assert.equal(r.command, 'wrap');
    assert.deepEqual(r.prefixArgs, ['exec', 'claude', '--']);
  });

  // UNCONDITIONAL on the template shape, mirroring _doCreate's create-time guard.
  // The model isn't only a template placeholder: it rides in the forwarded claude
  // args and drives the context-window env, so a model-less substitution launch is
  // never legal — including for a template that omits `{model}`.
  test('a substitution launch refuses without a model, whatever the template shape', () => {
    assert.throws(
      () => resolveBackendLaunch({ id: 'ollama', template: 'ollama launch claude --model {model} --' }, null, CLAUDE_BIN, posixPlatform),
      /requires a model/,
    );
    assert.throws(
      () => resolveBackendLaunch({ id: 'p', template: 'wrap exec claude --' }, null, CLAUDE_BIN, posixPlatform),
      /requires a model/,
    );
    // The identity backend is exempt — a bare `claude` with no model is the
    // account-default spawn.
    assert.doesNotThrow(() => resolveBackendLaunch({ id: 'claude', template: '' }, null, CLAUDE_BIN, posixPlatform));
  });

  test('the backend\'s env rides along on every resolution', () => {
    const backend = { id: 'p', template: 'wrap --', env: [{ key: 'OLLAMA_HOST', value: 'http://x:1' }, { key: 'A', value: '' }] };
    assert.deepEqual(resolveBackendLaunch(backend, 'm', CLAUDE_BIN, posixPlatform).env, { OLLAMA_HOST: 'http://x:1', A: '' });
    // Also on the identity path, and {} when there is no env at all.
    assert.deepEqual(resolveBackendLaunch({ id: 'claude', template: '' }, 'm', CLAUDE_BIN, posixPlatform).env, {});
    assert.deepEqual(backendEnv(undefined), {});
    assert.deepEqual(backendEnv({ env: [{ key: '', value: 'x' }] }), {}); // blank key dropped
  });

  // {model} substitutes into env VALUES (never keys) at the single substitution
  // point, so a custom backend can put `{model}` in an env var and have it filled
  // at spawn. Keys are never templated. Only applies when a model is resolved.
  test('{model} substitutes into env VALUES (not keys) for substitution backends', () => {
    const backend = {
      id: 'p', template: 'wrap --',
      env: [
        { key: 'SOME_MODEL_ID', value: '{model}' },
        { key: 'KEEP', value: 'x-{model}-y' },
        { key: 'NO_SUBST', value: 'plain' },
        { key: '{model}', value: 'no' }, // key is NOT templated
      ],
    };
    assert.deepEqual(resolveBackendLaunch(backend, 'glm-5.2:cloud', CLAUDE_BIN, posixPlatform).env, {
      '{model}': 'no',
      SOME_MODEL_ID: 'glm-5.2:cloud',
      KEEP: 'x-glm-5.2:cloud-y',
      NO_SUBST: 'plain',
    });
    // backendEnv takes the optional model directly; no model ⇒ no substitution.
    assert.deepEqual(backendEnv(backend, 'glm-5.2:cloud'), {
      '{model}': 'no',
      SOME_MODEL_ID: 'glm-5.2:cloud',
      KEEP: 'x-glm-5.2:cloud-y',
      NO_SUBST: 'plain',
    });
    assert.deepEqual(backendEnv(backend), {
      '{model}': 'no',
      SOME_MODEL_ID: '{model}',
      KEEP: 'x-{model}-y',
      NO_SUBST: 'plain',
    });
  });

  // The identity path (blank template) resolves with NO model — env rides along
  // unsubstituted. The only blank-template backend is the managed `claude` row
  // (empty env), so this is defensive; it pins the no-model no-substitution rule.
  test('a blank template leaves env unsubstituted when no model is given', () => {
    const backend = { id: 'x', template: '', env: [{ key: 'M', value: '{model}' }] };
    assert.deepEqual(resolveBackendLaunch(backend, null, CLAUDE_BIN, posixPlatform).env, { M: '{model}' });
    // With a model, the blank-template path still substitutes (single point).
    assert.deepEqual(resolveBackendLaunch(backend, 'glm-5.2:cloud', CLAUDE_BIN, posixPlatform).env, { M: 'glm-5.2:cloud' });
  });
});

// ── registry + custom models + bindings + session backend (fresh store) ─────
describe('backend registry data model', () => {
  let home;
  beforeEach(async () => { ({ home } = await freshProjectsRoot()); });
  afterEach(async () => { await rmrf(home); });

  test('a fresh store already has both managed rows, code-authoritative', () => {
    const rows = getBackends();
    assert.deepEqual(rows.map(b => b.id), ['claude', 'ollama']);
    assert.ok(rows.every(b => b.managed === true));
    assert.equal(getBackend('ollama').template, 'ollama launch claude --model {model} --yes --');
    assert.equal(getBackend('claude').template, '');
    assert.equal(getBackend('ghost'), null);
    assert.equal(isKnownBackend('ollama'), true);
    assert.equal(isKnownBackend('ghost'), false);
    // The identity row never serves custom models, so it isn't offered for them.
    assert.deepEqual(getSubstitutionBackends().map(b => b.id), ['ollama']);
  });

  test('addBackend: validates the id, then the row shows up in the registry', async () => {
    const rec = await addBackend({ id: 'my-proxy', label: 'My Proxy', template: 'proxy run claude --model {model} --' });
    assert.deepEqual(rec, { id: 'my-proxy', label: 'My Proxy', template: 'proxy run claude --model {model} --', env: [], managed: false });
    assert.deepEqual(getBackends().map(b => b.id), ['claude', 'ollama', 'my-proxy']);
    assert.deepEqual(getSubstitutionBackends().map(b => b.id), ['ollama', 'my-proxy']);

    await assert.rejects(() => addBackend({ id: 'Bad Id', label: 'x' }), /id must match/);
    await assert.rejects(() => addBackend({ id: '9lives', label: 'x' }), /id must match/);
    await assert.rejects(() => addBackend({ id: 'a'.repeat(41), label: 'x' }), /id must match/);
    await assert.rejects(() => addBackend({ id: 'ok', label: '' }), /label is required/);
    await assert.rejects(() => addBackend({ id: 'my-proxy', label: 'Dup' }), /already exists/);
    // A managed id can't be shadowed.
    await assert.rejects(() => addBackend({ id: 'ollama', label: 'Mine' }), /already exists/);
    await assert.rejects(() => addBackend({ id: 'claude', label: 'Mine' }), /already exists/);
  });

  // A user row with no template would run the Claude CLI itself while being
  // treated as a separate provider everywhere: unmonitored usage-window domain (no
  // overage protection), no `cost_usd` (⇒ `—` in #costs while real money burns),
  // and a forced CLAUDE_CODE_MAX_CONTEXT_TOKENS on a genuine Claude session. The
  // managed `claude` row already provides identity behaviour, so it's refused.
  test('addBackend/updateBackend REFUSE a blank template on a USER row', async () => {
    await assert.rejects(() => addBackend({ id: 'plain', label: 'Plain' }), /template is required/);
    await assert.rejects(() => addBackend({ id: 'plain', label: 'Plain', template: '   ' }), /template is required/);
    assert.equal(isKnownBackend('plain'), false, 'nothing persisted');

    await addBackend({ id: 'real', label: 'Real', template: 'realctl claude --model {model} --' });
    await assert.rejects(() => updateBackend('real', { template: '' }), /template is required/);
    assert.equal(getBackend('real').template, 'realctl claude --model {model} --', 'unchanged');
  });

  test('the MANAGED claude row keeps its blank template — identity comes from code', async () => {
    assert.equal(getBackend('claude').template, '');
    assert.equal(resolveBackendLaunch(getBackend('claude'), 'm', CLAUDE_BIN, posixPlatform).command, CLAUDE_BIN.command);
    // Env is read-only on a managed row (code-authoritative, empty) — editing it is
    // rejected, and the row never falls through to the user-row template requirement.
    await assert.rejects(() => updateBackend('claude', { env: [{ key: 'ANTHROPIC_LOG', value: 'debug' }] }), /built in/);
    assert.equal(getBackend('claude').template, '');
    assert.deepEqual(getBackend('claude').env, []);
  });

  test('env pairs persist and reject a malformed key', async () => {
    await addBackend({ id: 'p', label: 'P', template: 'p --', env: [{ key: 'FOO', value: 'bar' }] });
    assert.deepEqual(getBackend('p').env, [{ key: 'FOO', value: 'bar' }]);
    await assert.rejects(() => addBackend({ id: 'q', label: 'Q', template: 'q {model}', env: [{ key: 'not-a-key', value: 'x' }] }), /env key/);
    await assert.rejects(() => addBackend({ id: 'q', label: 'Q', template: 'q {model}', env: [{ key: '1BAD', value: 'x' }] }), /env key/);
  });

  test('managed rows: label/template/env immutable, never removable', async () => {
    await assert.rejects(() => updateBackend('ollama', { label: 'Mine' }), /built in/);
    await assert.rejects(() => updateBackend('ollama', { template: 'evil {model}' }), /built in/);
    await assert.rejects(() => updateBackend('ollama', { env: [{ key: 'OLLAMA_HOST', value: 'http://box:11434' }] }), /built in/);
    await assert.rejects(() => updateBackend('claude', { env: [{ key: 'X', value: '1' }] }), /built in/);
    await assert.rejects(() => removeBackend('ollama'), /cannot be removed/);
    await assert.rejects(() => removeBackend('claude'), /cannot be removed/);

    // Managed env is code-authoritative (empty) — never read from the store.
    assert.deepEqual(getBackend('ollama').env, []);
    assert.deepEqual(getBackend('claude').env, []);
    // A no-op PATCH (no fields) returns the read-only row unchanged.
    const noop = await updateBackend('ollama', {});
    assert.equal(noop && noop.id, 'ollama');
    // And the registry still lists both managed rows exactly once.
    assert.deepEqual(getBackends().map(b => b.id), ['claude', 'ollama']);
  });

  // Managed env is code-authoritative: a stored {id, env} override for a managed
  // row is dead data — getBackends() ignores it (env comes from MANAGED_BACKENDS,
  // i.e. empty). Migration 0024 strips such entries; this pins the read side.
  test('managed env is code-authoritative — stored managed env overrides are ignored', async () => {
    const settingsFile = path.join(process.env.PROJECTS_ROOT, '.code-conductor', 'settings.json');
    await fs.mkdir(path.dirname(settingsFile), { recursive: true });
    await fs.writeFile(settingsFile, JSON.stringify({
      models: {
        backends: [
          { id: 'ollama', env: [{ key: 'OLLAMA_HOST', value: 'http://seeded:11434' }] },
          { id: 'claude', env: [{ key: 'X', value: '1' }] },
          { id: 'my-proxy', label: 'My Proxy', template: 'proxy {model} --', env: [] },
        ],
      },
    }, null, 2) + '\n');

    // Managed rows: env is empty from code, NOT the seeded store override.
    assert.deepEqual(getBackend('ollama').env, []);
    assert.deepEqual(getBackend('claude').env, []);
    assert.equal(resolveBackendLaunch(getBackend('ollama'), 'glm-5.2:cloud', CLAUDE_BIN, posixPlatform).env.OLLAMA_HOST, undefined);
    // A user row alongside is still read from the store.
    assert.equal(isKnownBackend('my-proxy'), true);
    assert.equal(getBackend('my-proxy').template, 'proxy {model} --');
  });

  test('updateBackend edits a user row; 404-equivalent null for an unknown id', async () => {
    await addBackend({ id: 'p', label: 'P', template: 'p {model} --' });
    const rec = await updateBackend('p', { label: 'P2', template: 'p2 {model} --', env: [{ key: 'K', value: 'v' }] });
    assert.deepEqual(rec, { id: 'p', label: 'P2', template: 'p2 {model} --', env: [{ key: 'K', value: 'v' }], managed: false });
    assert.equal(await updateBackend('ghost', { label: 'x' }), null);
  });

  test('removeBackend REFUSES (409) while custom models still reference it — never cascades', async () => {
    await addBackend({ id: 'p', label: 'P', template: 'p --model {model} --' });
    await addCustomModel({ label: 'One', model: 'one:v1', backend: 'p', contextWindow: 100_000 });
    await addCustomModel({ label: 'Two', model: 'two:v1', backend: 'p', contextWindow: 100_000 });

    await assert.rejects(
      () => removeBackend('p'),
      (e) => {
        assert.equal(e.statusCode, 409);
        assert.match(e.message, /one:v1/);
        assert.match(e.message, /two:v1/);
        return true;
      },
    );
    // Nothing was deleted: the backend AND both models are still there.
    assert.ok(isKnownBackend('p'));
    assert.equal(getCustomModels().length, 2);

    // Remove the models first, then the backend goes.
    assert.equal(await removeCustomModel('p', 'one:v1'), true);
    await assert.rejects(() => removeBackend('p'), /two:v1/); // still one left
    assert.equal(await removeCustomModel('p', 'two:v1'), true);
    assert.equal(await removeBackend('p'), true);
    assert.equal(isKnownBackend('p'), false);
    assert.equal(await removeBackend('p'), false); // already gone
  });

  test('a tier bound to a removed backend\'s model reverts through the dead-binding path', async () => {
    await addBackend({ id: 'p', label: 'P', template: 'p --model {model} --' });
    await addCustomModel({ label: 'One', model: 'one:v1', backend: 'p', contextWindow: 100_000 });
    await setTierBackend('fast', { backend: 'p', model: 'one:v1' });
    assert.deepEqual(getTierBackend('fast'), { backend: 'p', model: 'one:v1' });

    // Legitimate order: drop the model, then the backend. The tier reverts.
    await removeCustomModel('p', 'one:v1');
    assert.deepEqual(getTierBackend('fast'), DEFAULT_TIER_BACKEND.fast);
    assert.equal(await removeBackend('p'), true);
    assert.deepEqual(getTierBackend('fast'), DEFAULT_TIER_BACKEND.fast);
  });

  test('custom models: add / list / remove keyed by the (backend, model) pair', async () => {
    assert.deepEqual(getCustomModels(), []);
    // A curated preset is bindable with NO "Add" step — the capability the
    // Settings picker is built on. This does NOT share the custom arm below it
    // (that one reads getCustomModels), so it needs its own coverage, and it
    // diverges from the `false` fallback. Asserted per row, so a change to the
    // model list cannot break it; the custom rows below are added only after.
    for (const preset of OLLAMA_CLOUD_MODELS) {
      assert.equal(isKnownBackendModel('ollama', preset.model), true,
        `${preset.model} is bindable on the ollama row with no custom row of its id`);
    }
    const rec = await addCustomModel({ label: 'Local GPT', model: 'gemma4:cloud', backend: 'ollama', contextWindow: 128_000 });
    // midTurnSteering defaults to true (opt-OUT flag) when the caller omits it.
    assert.deepEqual(rec, { label: 'Local GPT', model: 'gemma4:cloud', backend: 'ollama', contextWindow: 128_000, midTurnSteering: true });
    assert.equal(getCustomModels().length, 1);
    assert.equal(isKnownBackendModel('ollama', 'gemma4:cloud'), true);
    assert.equal(isKnownBackendModel('ollama', 'nope:tag'), false);
    // Backend-SCOPED: the same id on a different backend isn't bindable there.
    assert.equal(isKnownBackendModel('claude', 'gemma4:cloud'), false);
    await addBackend({ id: 'p', label: 'P', template: 'p --' });
    assert.equal(isKnownBackendModel('p', 'gemma4:cloud'), false);
    // The curated arm is scoped by its OWN `backend === 'ollama' &&` conjunct, so a
    // curated tag must not be bindable on a user-defined backend either. `p` is
    // REGISTERED at this point and `p` is what the assertion must name: with an
    // unknown id the guard's own isKnownBackend check returns false first, and the
    // assertion would pass for the wrong reason while pinning nothing of the
    // conjunct. Asserted per row, so a change to the model list cannot break it.
    for (const preset of OLLAMA_CLOUD_MODELS) {
      assert.equal(isKnownBackendModel('p', preset.model), false,
        `${preset.model} is not bindable on a user-defined backend`);
    }
    // Re-adding the same pair updates the row (the pair is the identity).
    await addCustomModel({ label: 'Renamed', model: 'gemma4:cloud', backend: 'ollama', contextWindow: 64_000 });
    assert.equal(getCustomModels().length, 1);
    assert.equal(getCustomModels()[0].label, 'Renamed');
    assert.equal(await removeCustomModel('ollama', 'gemma4:cloud'), true);
    assert.equal(await removeCustomModel('ollama', 'gemma4:cloud'), false);
  });

  test('addCustomModel: label/model/backend required, backend must be a substitution row', async () => {
    await assert.rejects(() => addCustomModel({ label: '', model: 'x', backend: 'ollama', contextWindow: 1 }), /required/);
    await assert.rejects(() => addCustomModel({ label: 'L', model: '', backend: 'ollama', contextWindow: 1 }), /required/);
    await assert.rejects(() => addCustomModel({ label: 'L', model: 'x', contextWindow: 1 }), /required/);
    // The identity backend is never a custom-model host.
    await assert.rejects(() => addCustomModel({ label: 'L', model: 'x', backend: 'claude', contextWindow: 1 }), /not a known custom-model backend/);
    await assert.rejects(() => addCustomModel({ label: 'L', model: 'x', backend: 'ghost', contextWindow: 1 }), /not a known custom-model backend/);
  });

  test('custom models: contextWindow is REQUIRED and must be positive (stored rounded)', async () => {
    await assert.rejects(() => addCustomModel({ label: 'B', model: 'b:cloud', backend: 'ollama' }), /contextWindow is required/);
    await assert.rejects(() => addCustomModel({ label: 'Z', model: 'z:cloud', backend: 'ollama', contextWindow: 0 }), /contextWindow is required/);
    await assert.rejects(() => addCustomModel({ label: 'N', model: 'n:cloud', backend: 'ollama', contextWindow: -5 }), /contextWindow is required/);
    await assert.rejects(() => addCustomModel({ label: 'X', model: 'x:cloud', backend: 'ollama', contextWindow: 'abc' }), /contextWindow is required/);
    assert.deepEqual(getCustomModels(), []);

    const big = await addCustomModel({ label: 'Big', model: 'big:cloud', backend: 'ollama', contextWindow: 512000.7 });
    assert.equal(big.contextWindow, 512001);
    assert.equal(getCustomModels().find(m => m.model === 'big:cloud').contextWindow, 512001);
  });

  test('contextWindowForModel: a curated preset resolves its own declared window with no custom row', () => {
    // The catalog arm, reached only while NO custom row carries the id — the
    // precedence test below shadows every row, so without this the arm is
    // unreachable. It diverges from the `null` fallback: dropping it makes every
    // curated session spawn with neither env var set, and the CLI silently assumes
    // 200k. Asserted per row against the row's OWN window, so a change to the
    // model list cannot break it.
    for (const preset of OLLAMA_CLOUD_MODELS) {
      assert.equal(contextWindowForModel('ollama', preset.model), preset.contextWindow,
        `${preset.model}: the catalog row's own window resolves with no custom row of its id`);
    }
  });

  test('contextWindowForModel: a custom row wins over a curated preset, for every row; unknown → null', async () => {
    await addCustomModel({ label: 'Local', model: 'local:cloud', backend: 'ollama', contextWindow: 128_000 });
    assert.equal(contextWindowForModel('ollama', 'local:cloud'), 128_000);
    // A custom override of a preset id takes precedence over the catalog value —
    // asserted for EVERY row the catalog holds, so a change to the model list
    // cannot break this and an emptied catalog makes it vacuous, never red.
    for (const preset of OLLAMA_CLOUD_MODELS) {
      const override = preset.contextWindow + 1_000;
      await addCustomModel({ label: 'Override', model: preset.model, backend: 'ollama', contextWindow: override });
      assert.equal(contextWindowForModel('ollama', preset.model), override,
        `${preset.model}: the custom row's window wins over the catalog value`);
    }
    // Unknown → null (this is the "leave both env vars unset" spawn path).
    assert.equal(contextWindowForModel('ollama', 'ghost:tag'), null);
    assert.equal(contextWindowForModel('ollama', ''), null);
  });

  test('backendModels: the models registered on one backend — curated presets on ollama only, custom rows overriding them', async () => {
    const presets = OLLAMA_CLOUD_MODELS.map(m => ({ model: m.model, label: m.label }));
    assert.deepEqual(backendModels('ollama'), presets, 'with no custom row, ollama lists exactly the curated presets');
    assert.deepEqual(backendModels('claude'), [], 'the identity backend registers no models here');
    assert.deepEqual(backendModels('ghost'), [], 'an unknown backend lists nothing');

    await addCustomModel({ label: 'Local', model: 'local:cloud', backend: 'ollama', contextWindow: 128_000 });
    const preset = OLLAMA_CLOUD_MODELS[0];
    await addCustomModel({ label: 'My Override', model: preset.model, backend: 'ollama', contextWindow: 1_000 });
    const ollama = backendModels('ollama');
    assert.deepEqual(ollama.filter(m => m.model === preset.model), [{ model: preset.model, label: 'My Override' }],
      'a custom row of a preset id is ONE entry, carrying the custom row\'s label');
    assert.deepEqual(ollama.find(m => m.model === 'local:cloud'), { model: 'local:cloud', label: 'Local' });
    assert.equal(ollama.length, OLLAMA_CLOUD_MODELS.length + 1);

    await addBackend({ id: 'p', label: 'P', template: 'p --model {model} --' });
    await addCustomModel({ label: 'Mine', model: 'mine:v1', backend: 'p', contextWindow: 100_000 });
    assert.deepEqual(backendModels('p'), [{ model: 'mine:v1', label: 'Mine' }],
      'a user backend lists only its own rows — no curated preset, no other backend\'s row');

    // isKnownBackendModel is the same set: every listed model is known, and a
    // model listed on one backend only is unknown on the others.
    for (const id of ['ollama', 'p', 'claude']) {
      for (const m of backendModels(id)) assert.equal(isKnownBackendModel(id, m.model), true, `${id}/${m.model}`);
    }
    assert.equal(isKnownBackendModel('p', 'local:cloud'), false);
    assert.equal(isKnownBackendModel('ollama', 'mine:v1'), false);
    // An empty or non-string id is never registered.
    assert.equal(isKnownBackendModel('ollama', ''), false);
    assert.equal(isKnownBackendModel('ollama', null), false);
  });

  test('backendsForModel lists every serving backend in registry order', async () => {
    // Every curated preset belongs to the built-in ollama row, and only to it.
    for (const preset of OLLAMA_CLOUD_MODELS) {
      assert.deepEqual(backendsForModel(preset.model), ['ollama'], `${preset.model} belongs to the ollama row`);
    }
    await addBackend({ id: 'p', label: 'P', template: 'p --model {model} --' });
    await addCustomModel({ label: 'Mine', model: 'mine:v1', backend: 'p', contextWindow: 100_000 });
    assert.deepEqual(backendsForModel('mine:v1'), ['p']);
    // Added on ollama AFTER p, listed first: the order is the registry's, not insertion.
    await addCustomModel({ label: 'Mine', model: 'mine:v1', backend: 'ollama', contextWindow: 100_000 });
    assert.deepEqual(backendsForModel('mine:v1'), ['ollama', 'p']);
    // A user row on ollama overriding a preset is still ONE candidate.
    const preset = OLLAMA_CLOUD_MODELS[0];
    await addCustomModel({ label: 'Override', model: preset.model, backend: 'ollama', contextWindow: 1_000 });
    assert.deepEqual(backendsForModel(preset.model), ['ollama']);
    // The same preset id added on p is on two backends: the curated row still counts.
    await addCustomModel({ label: 'Preset on p', model: preset.model, backend: 'p', contextWindow: 1_000 });
    assert.deepEqual(backendsForModel(preset.model), ['ollama', 'p']);
    assert.deepEqual(backendsForModel('ghost:v9'), []);
    assert.deepEqual(backendsForModel(''), []);
  });

  test('the same model id on two backends is two rows', async () => {
    await addBackend({ id: 'p', label: 'P', template: 'p --model {model} --' });
    await addCustomModel({ label: 'On ollama', model: 'mine:v1', backend: 'ollama', contextWindow: 100_000 });
    await addCustomModel({ label: 'On p', model: 'mine:v1', backend: 'p', contextWindow: 200_000 });
    assert.equal(getCustomModels().length, 2);
    // Re-adding on p replaces only p's row.
    await addCustomModel({ label: 'On p, renamed', model: 'mine:v1', backend: 'p', contextWindow: 200_000 });
    const rows = getCustomModels();
    assert.equal(rows.length, 2);
    assert.equal(rows.find(m => m.backend === 'p').label, 'On p, renamed');
    assert.equal(rows.find(m => m.backend === 'ollama').label, 'On ollama');
    // Both pairs reach disk.
    const settingsFile = path.join(process.env.PROJECTS_ROOT, '.code-conductor', 'settings.json');
    const onDisk = JSON.parse(await fs.readFile(settingsFile, 'utf8')).models.customModels;
    assert.deepEqual(onDisk.map(m => `${m.backend}/${m.model}`).sort(), ['ollama/mine:v1', 'p/mine:v1']);
    // Removal is by pair: the other backend's row survives.
    assert.equal(await removeCustomModel('p', 'mine:v1'), true);
    assert.deepEqual(getCustomModels().map(m => m.backend), ['ollama']);
    assert.equal(await removeCustomModel('p', 'mine:v1'), false);
  });

  test('capacity and steering resolve per (backend, model) pair', async () => {
    await addBackend({ id: 'p', label: 'P', template: 'p --model {model} --' });
    await addCustomModel({ label: 'O', model: 'mine:v1', backend: 'ollama', contextWindow: 100_000 });
    await addCustomModel({ label: 'P', model: 'mine:v1', backend: 'p', contextWindow: 200_000, midTurnSteering: false });
    assert.equal(contextWindowForModel('ollama', 'mine:v1'), 100_000);
    assert.equal(contextWindowForModel('p', 'mine:v1'), 200_000);
    assert.equal(resolveMidTurnSteering({ backend: 'ollama', model: 'mine:v1' }), true);
    assert.equal(resolveMidTurnSteering({ backend: 'p', model: 'mine:v1' }), false);
    // A row on p that shares a preset's id leaves the preset's own values on ollama.
    const preset = OLLAMA_CLOUD_MODELS[0];
    await addCustomModel({ label: 'Shadow', model: preset.model, backend: 'p', contextWindow: preset.contextWindow + 1_000,
      midTurnSteering: preset.midTurnSteering === false });
    assert.equal(contextWindowForModel('ollama', preset.model), preset.contextWindow);
    assert.equal(resolveMidTurnSteering({ backend: 'ollama', model: preset.model }), preset.midTurnSteering !== false);
    assert.equal(contextWindowForModel('p', preset.model), preset.contextWindow + 1_000);
    assert.equal(resolveMidTurnSteering({ backend: 'p', model: preset.model }), preset.midTurnSteering === false);
  });

  test('tier binding: {backend,model}, no silent revert, dead binding falls back', async () => {
    await setTierBackend('powerful', { backend: 'claude', model: 'claude-opus-4-7' });
    assert.deepEqual(getTierBackend('powerful'), { backend: 'claude', model: 'claude-opus-4-7' });

    // A binding to a known custom model — verbatim (the no-silent-revert case).
    await addCustomModel({ label: 'Local', model: 'gemma4:cloud', backend: 'ollama', contextWindow: 128_000 });
    await setTierBackend('fast', { backend: 'ollama', model: 'gemma4:cloud' });
    assert.deepEqual(getTierBackend('fast'), { backend: 'ollama', model: 'gemma4:cloud' });

    // Removing the model makes the binding dead → falls back to the tier default.
    await removeCustomModel('ollama', 'gemma4:cloud');
    assert.deepEqual(getTierBackend('fast'), DEFAULT_TIER_BACKEND.fast);
  });

  test('setTierBackend rejects invalid bindings', async () => {
    await assert.rejects(() => setTierBackend('fast', { backend: 'claude', model: 'not-a-version' }), /known backend/);
    await assert.rejects(() => setTierBackend('fast', { backend: 'ollama', model: 'unadded:tag' }), /known backend/);
    await assert.rejects(() => setTierBackend('fast', { backend: 'ghost', model: 'x' }), /known backend/);
    await assert.rejects(() => setTierBackend('bogus', { backend: 'claude', model: 'claude-opus-4-8' }), /known backend/);
  });

  test('role binding: default is a tier binding; tier vs concrete, no silent revert', async () => {
    assert.deepEqual(getRoleBinding('conductor'), DEFAULT_ROLE_BINDING.conductor);
    assert.equal(DEFAULT_ROLE_BINDING.conductor.kind, 'tier');

    // A tier REFERENCE still uses `kind:'tier'` — it names no backend.
    await setRoleBinding('conductor', { kind: 'tier', tier: 'fast' });
    assert.deepEqual(getRoleBinding('conductor'), { kind: 'tier', tier: 'fast' });

    await setRoleBinding('reviewer', { backend: 'claude', model: 'claude-opus-4-7' });
    assert.deepEqual(getRoleBinding('reviewer'), { backend: 'claude', model: 'claude-opus-4-7' });

    await addCustomModel({ label: 'Local', model: 'gemma4:cloud', backend: 'ollama', contextWindow: 128_000 });
    await setRoleBinding('reviewer', { backend: 'ollama', model: 'gemma4:cloud' });
    assert.deepEqual(getRoleBinding('reviewer'), { backend: 'ollama', model: 'gemma4:cloud' });
    await removeCustomModel('ollama', 'gemma4:cloud');
    assert.deepEqual(getRoleBinding('reviewer'), DEFAULT_ROLE_BINDING.reviewer);
  });

  test('resolveRoleBackend: tier binding follows the tier (incl. dead-custom revert)', async () => {
    assert.deepEqual(resolveRoleBackend('reviewer'), getTierBackend('fast'));
    await setRoleBinding('reviewer', { backend: 'claude', model: 'claude-opus-4-7' });
    assert.deepEqual(resolveRoleBackend('reviewer'), { backend: 'claude', model: 'claude-opus-4-7' });

    await setTierBackend('powerful', { backend: 'claude', model: 'claude-opus-4-7' });
    await setRoleBinding('conductor', { kind: 'tier', tier: 'powerful' });
    assert.deepEqual(resolveRoleBackend('conductor'), { backend: 'claude', model: 'claude-opus-4-7' });

    // role → tier → dead binding: the tier layer reverts, and the role resolver
    // reflects that (delegation intact).
    await addCustomModel({ label: 'Local', model: 'gemma4:cloud', backend: 'ollama', contextWindow: 128_000 });
    await setTierBackend('powerful', { backend: 'ollama', model: 'gemma4:cloud' });
    assert.deepEqual(resolveRoleBackend('conductor'), { backend: 'ollama', model: 'gemma4:cloud' });
    await removeCustomModel('ollama', 'gemma4:cloud');
    assert.deepEqual(resolveRoleBackend('conductor'), DEFAULT_TIER_BACKEND.powerful);
  });

  test('setRoleBinding rejects invalid bindings', async () => {
    await assert.rejects(() => setRoleBinding('conductor', { kind: 'tier', tier: 'bogus' }), /known/);
    await assert.rejects(() => setRoleBinding('conductor', { backend: 'claude', model: 'not-a-version' }), /known/);
    await assert.rejects(() => setRoleBinding('conductor', { backend: 'ollama', model: 'bogus-not-a-tag' }), /known/);
    await assert.rejects(() => setRoleBinding('conductor', { kind: 'tier' }), /known/); // missing tier
    await assert.rejects(() => setRoleBinding('conductor', null), /known/);
    await assert.rejects(() => setRoleBinding('conductor', undefined), /known/);
    await assert.rejects(() => setRoleBinding('bogus', { kind: 'tier', tier: 'fast' }), /known/);
  });

  test('a session backend is a {backend,model,contextWindowTokens} field on its sessions.json record: set / get / upsert', async () => {
    assert.equal(await getSessionBackend('sid-1'), null, 'never recorded');

    await setSessionBackend('sid-1', 'ollama', 'gemma4:cloud', 200_000);
    assert.deepEqual(await getSessionBackend('sid-1'),
      { backend: 'ollama', model: 'gemma4:cloud', contextWindowTokens: 200_000 });

    await setSessionBackend('sid-1', 'ollama', 'gemma4:cloud', 200_000); // idempotent
    const doc = JSON.parse(await fs.readFile(sessionsFile(), 'utf8'));
    assert.deepEqual(Object.keys(doc.sessions), ['sid-1'], 'one record, keyed by the session id');
    assert.deepEqual(doc.sessions['sid-1'].backend,
      { backend: 'ollama', model: 'gemma4:cloud', contextWindowTokens: 200_000 });

    // Re-set with a different model upserts (the self-heal path).
    await setSessionBackend('sid-1', 'ollama', 'deepseek-v4-flash:cloud', 1_000_000);
    assert.deepEqual(await getSessionBackend('sid-1'),
      { backend: 'ollama', model: 'deepseek-v4-flash:cloud', contextWindowTokens: 1_000_000 });

    // A set with no model stores null (backend known, model unknown); an
    // unknown capacity stores null too rather than a guessed default.
    await setSessionBackend('sid-2', 'ollama');
    assert.deepEqual(await getSessionBackend('sid-2'),
      { backend: 'ollama', model: null, contextWindowTokens: null });
    // …and re-setting it WITH a model self-heals the entry.
    await setSessionBackend('sid-2', 'ollama', 'qwen3.5:cloud', 256_000);
    assert.deepEqual(await getSessionBackend('sid-2'),
      { backend: 'ollama', model: 'qwen3.5:cloud', contextWindowTokens: 256_000 });

    // A user-defined backend id round-trips just the same.
    await setSessionBackend('sid-3', 'my-proxy', 'mine:v1', 42_000);
    assert.deepEqual(await getSessionBackend('sid-3'),
      { backend: 'my-proxy', model: 'mine:v1', contextWindowTokens: 42_000 });

    // `claude` is recorded like any other backend, and a substitution record
    // flips to it (and back) by upsert — the record mirrors the running pair.
    await setSessionBackend('sid-5', 'claude', 'claude-sonnet-4-6[1m]', 1_000_000);
    assert.deepEqual(await getSessionBackend('sid-5'),
      { backend: 'claude', model: 'claude-sonnet-4-6[1m]', contextWindowTokens: 1_000_000 });
    await setSessionBackend('sid-3', 'claude', 'claude-opus-4-8', 200_000);
    assert.deepEqual(await getSessionBackend('sid-3'),
      { backend: 'claude', model: 'claude-opus-4-8', contextWindowTokens: 200_000 });

    // A set with no backend is refused, and an id never recorded reads null —
    // which reads as `claude`.
    assert.equal(await setSessionBackend('sid-4', null, 'x'), false);
    assert.equal(await getSessionBackend('sid-4'), null);
    const after = JSON.parse(await fs.readFile(sessionsFile(), 'utf8'));
    assert.ok(!('sid-4' in after.sessions), 'a refused set writes no record');
  });
});

// ── HTTP routes ─────────────────────────────────────────────────────────────
describe('models + backends settings routes', () => {
  let ctx, baseUrl, home;
  before(async () => { ctx = await bootServer(); baseUrl = ctx.baseUrl; });
  after(async () => { await ctx.close(); });
  beforeEach(async () => { ({ home } = await freshProjectsRoot()); });
  afterEach(async () => { await ctx.instances.shutdown(); await rmrf(home); });

  test('GET ships the registry, claudeFamilies, {backend,model} tierBackend, customModels', async () => {
    await addCustomModel({ label: 'Local', model: 'gemma4:cloud', backend: 'ollama', contextWindow: 128_000 });
    const r = await api(baseUrl, 'GET', '/api/settings/models');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.backends.map(b => b.id), ['claude', 'ollama']);
    assert.ok(r.body.claudeFamilies.some(f => f.family === 'sonnet'));
    assert.equal(r.body.tierBackend.powerful.backend, 'claude');
    assert.deepEqual(r.body.customModels, [{ label: 'Local', model: 'gemma4:cloud', backend: 'ollama', contextWindow: 128_000, midTurnSteering: true }]);
    // Every substitution backend's registered models, keyed by backend id; the
    // identity backend has no entry.
    assert.deepEqual(Object.keys(r.body.backendModels), ['ollama']);
    assert.deepEqual(r.body.backendModels.ollama.find(m => m.model === 'gemma4:cloud'), { model: 'gemma4:cloud', label: 'Local' });
    assert.equal(r.body.backendModels.ollama.length, OLLAMA_CLOUD_MODELS.length + 1);
    // Renamed away — the old key names must be gone, not aliased.
    assert.equal(r.body.providers, undefined);
    assert.equal(r.body.customBackends, undefined);
    assert.equal(r.body.activeVersions, undefined);
  });

  test('backend CRUD routes: add, patch, and the 409/400/404 delete contract', async () => {
    const add = await api(baseUrl, 'POST', '/api/settings/models/backends',
      { id: 'my-proxy', label: 'My Proxy', template: 'proxy run claude --model {model} --', env: [{ key: 'TOKEN', value: 't' }] });
    assert.equal(add.status, 201, JSON.stringify(add.body));
    assert.deepEqual(add.body.added, { id: 'my-proxy', label: 'My Proxy', template: 'proxy run claude --model {model} --', env: [{ key: 'TOKEN', value: 't' }], managed: false });
    assert.deepEqual(add.body.backends.map(b => b.id), ['claude', 'ollama', 'my-proxy']);

    const dup = await api(baseUrl, 'POST', '/api/settings/models/backends', { id: 'my-proxy', label: 'X', template: 'x {model}' });
    assert.equal(dup.status, 409);
    const badId = await api(baseUrl, 'POST', '/api/settings/models/backends', { id: 'Nope!', label: 'X', template: 'x {model}' });
    assert.equal(badId.status, 400);
    const noTemplate = await api(baseUrl, 'POST', '/api/settings/models/backends', { id: 'plain', label: 'Plain' });
    assert.equal(noTemplate.status, 400);
    assert.match(noTemplate.body.error, /template is required/);

    const patch = await api(baseUrl, 'PATCH', '/api/settings/models/backends/my-proxy', { label: 'Renamed' });
    assert.equal(patch.status, 200);
    assert.equal(patch.body.updated.label, 'Renamed');
    // A managed row rejects label/template AND env edits (read-only); a no-op
    // PATCH (no fields) returns 200 with the unchanged row.
    const patchManaged = await api(baseUrl, 'PATCH', '/api/settings/models/backends/ollama', { template: 'evil {model}' });
    assert.equal(patchManaged.status, 400);
    const patchEnv = await api(baseUrl, 'PATCH', '/api/settings/models/backends/ollama', { env: [{ key: 'OLLAMA_HOST', value: 'http://box:11434' }] });
    assert.equal(patchEnv.status, 400);
    assert.match(patchEnv.body.error, /built in/);
    const patchNoop = await api(baseUrl, 'PATCH', '/api/settings/models/backends/ollama', {});
    assert.equal(patchNoop.status, 200);
    assert.deepEqual(patchNoop.body.updated.env, []);
    const patchGhost = await api(baseUrl, 'PATCH', '/api/settings/models/backends/ghost', { label: 'x' });
    assert.equal(patchGhost.status, 404);

    // 409 while a custom model still references it, naming the model.
    await addCustomModel({ label: 'Mine', model: 'mine:v1', backend: 'my-proxy', contextWindow: 100_000 });
    const refused = await api(baseUrl, 'DELETE', '/api/settings/models/backends/my-proxy');
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /mine:v1/);
    assert.ok(isKnownBackend('my-proxy'), 'nothing deleted on refusal');
    assert.equal(getCustomModels().length, 1, 'the model row survives the refusal');

    // 400 for a managed row, 404 for an unknown id, 200 once unreferenced.
    const managed = await api(baseUrl, 'DELETE', '/api/settings/models/backends/claude');
    assert.equal(managed.status, 400);
    const ghost = await api(baseUrl, 'DELETE', '/api/settings/models/backends/ghost');
    assert.equal(ghost.status, 404);
    await api(baseUrl, 'DELETE', `/api/settings/models/custom/my-proxy/${encodeURIComponent('mine:v1')}`);
    const gone = await api(baseUrl, 'DELETE', '/api/settings/models/backends/my-proxy');
    assert.equal(gone.status, 200);
    assert.deepEqual(gone.body.backends.map(b => b.id), ['claude', 'ollama']);
  });

  test('prefs route binds a tier to {backend,model} and rejects invalid', async () => {
    await addCustomModel({ label: 'Local', model: 'gemma4:cloud', backend: 'ollama', contextWindow: 128_000 });
    const ok = await api(baseUrl, 'POST', '/api/settings/models/prefs', { tierBackend: { tier: 'balanced', backend: { backend: 'ollama', model: 'gemma4:cloud' } } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.tierBackend.balanced, { backend: 'ollama', model: 'gemma4:cloud' });
    const bad = await api(baseUrl, 'POST', '/api/settings/models/prefs', { tierBackend: { tier: 'balanced', backend: { backend: 'ollama', model: 'ghost:tag' } } });
    assert.equal(bad.status, 400);
  });

  test('GET ships roles + roleBackend; prefs binds a role and rejects invalid', async () => {
    const g = await api(baseUrl, 'GET', '/api/settings/models');
    assert.equal(g.status, 200);
    assert.ok(g.body.roles.some(r => r.role === 'conductor'));
    assert.equal(g.body.roleBackend.conductor.kind, 'tier'); // default tier binding

    const ok = await api(baseUrl, 'POST', '/api/settings/models/prefs', { roleBackend: { role: 'conductor', backend: { backend: 'claude', model: 'claude-opus-4-7' } } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.roleBackend.conductor, { backend: 'claude', model: 'claude-opus-4-7' });

    const okTier = await api(baseUrl, 'POST', '/api/settings/models/prefs', { roleBackend: { role: 'reviewer', backend: { kind: 'tier', tier: 'fast' } } });
    assert.equal(okTier.status, 200);
    assert.deepEqual(okTier.body.roleBackend.reviewer, { kind: 'tier', tier: 'fast' });

    const badRole = await api(baseUrl, 'POST', '/api/settings/models/prefs', { roleBackend: { role: 'ghost', backend: { kind: 'tier', tier: 'fast' } } });
    assert.equal(badRole.status, 400);
    const badTier = await api(baseUrl, 'POST', '/api/settings/models/prefs', { roleBackend: { role: 'conductor', backend: { kind: 'tier', tier: 'ghost' } } });
    assert.equal(badTier.status, 400);
    const badModel = await api(baseUrl, 'POST', '/api/settings/models/prefs', { roleBackend: { role: 'conductor', backend: { backend: 'claude' } } });
    assert.equal(badModel.status, 400);
    const nullBackend = await api(baseUrl, 'POST', '/api/settings/models/prefs', { roleBackend: { role: 'conductor', backend: null } });
    assert.equal(nullBackend.status, 400);
  });

  test('the removed POST /settings/models version route is gone (404)', async () => {
    const r = await api(baseUrl, 'POST', '/api/settings/models', { backend: 'opus', version: 'claude-opus-4-8' });
    assert.equal(r.status, 404);
  });

  test('plugin role: /prefs stores an override (beats manifest); GET reflects the effective binding', async () => {
    // A controlled model on the built-in ollama row, registered first so the
    // override below does not depend on a curated preset existing.
    const overrideModel = 'cc-test-role-override:cloud';
    await addCustomModel({ label: 'Override target (test)', model: overrideModel, backend: 'ollama', contextWindow: 256_000 });
    setPluginRolesProvider(() => [{ role: 'p/cap', label: 'Cap', binding: { kind: 'tier', tier: 'fast' }, plugin: 'p' }]);
    try {
      const g0 = await api(baseUrl, 'GET', '/api/settings/models');
      const r0 = g0.body.roles.find(r => r.role === 'p/cap');
      assert.ok(r0 && r0.plugin === 'p', 'plugin role present in list');
      assert.deepEqual(g0.body.roleBackend['p/cap'], { kind: 'tier', tier: 'fast' }); // manifest

      const ok = await api(baseUrl, 'POST', '/api/settings/models/prefs', { roleBackend: { role: 'p/cap', backend: { kind: 'tier', tier: 'powerful' } } });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.deepEqual(ok.body.roleBackend['p/cap'], { kind: 'tier', tier: 'powerful' });
      assert.deepEqual(resolveRoleBackend('p/cap'), getTierBackend('powerful')); // override beats manifest

      // A non-Claude override round-trips too: other backends are user-local so a
      // MANIFEST may not name one, but a user override may.
      const custom = await api(baseUrl, 'POST', '/api/settings/models/prefs', { roleBackend: { role: 'p/cap', backend: { backend: 'ollama', model: overrideModel } } });
      assert.equal(custom.status, 200, JSON.stringify(custom.body));
      assert.deepEqual(custom.body.roleBackend['p/cap'], { backend: 'ollama', model: overrideModel });
      assert.deepEqual(resolveRoleBackend('p/cap'), { backend: 'ollama', model: overrideModel });

      // Reverting is done by re-selecting the manifest tier in the picker.
      const revert = await api(baseUrl, 'POST', '/api/settings/models/prefs', { roleBackend: { role: 'p/cap', backend: { kind: 'tier', tier: 'fast' } } });
      assert.equal(revert.status, 200);
      assert.deepEqual(revert.body.roleBackend['p/cap'], { kind: 'tier', tier: 'fast' });
      assert.deepEqual(resolveRoleBackend('p/cap'), getTierBackend('fast'));
    } finally {
      setPluginRolesProvider(null);
    }
  });

  test('POST /settings/models/custom requires backend + positive contextWindow (no preflight)', async () => {
    const noBackend = await api(baseUrl, 'POST', '/api/settings/models/custom', { label: 'B', model: 'b:cloud', contextWindow: 1000 });
    assert.equal(noBackend.status, 400);
    assert.match(noBackend.body.error, /required/);

    const noCtx = await api(baseUrl, 'POST', '/api/settings/models/custom', { label: 'B', model: 'b:cloud', backend: 'ollama' });
    assert.equal(noCtx.status, 400);
    assert.match(noCtx.body.error, /contextWindow/);
    const zero = await api(baseUrl, 'POST', '/api/settings/models/custom', { label: 'Z', model: 'z:cloud', backend: 'ollama', contextWindow: 0 });
    assert.equal(zero.status, 400);
    const nan = await api(baseUrl, 'POST', '/api/settings/models/custom', { label: 'X', model: 'x:cloud', backend: 'ollama', contextWindow: 'huge' });
    assert.equal(nan.status, 400);
    assert.equal(getCustomModels().length, 0);

    // No reachability preflight any more: a model on an unreachable backend adds
    // fine and only fails at spawn.
    const ok = await api(baseUrl, 'POST', '/api/settings/models/custom', { label: 'Fine', model: 'fine:cloud', backend: 'ollama', contextWindow: 256_000 });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.added, { label: 'Fine', model: 'fine:cloud', backend: 'ollama', contextWindow: 256_000, midTurnSteering: true });
  });

  test('DELETE /settings/models/custom/:backend/:model removes only that pair (404 when absent)', async () => {
    await addBackend({ id: 'p', label: 'P', template: 'p --model {model} --' });
    await addCustomModel({ label: 'Local', model: 'gemma4:cloud', backend: 'ollama', contextWindow: 128_000 });
    await addCustomModel({ label: 'On p', model: 'gemma4:cloud', backend: 'p', contextWindow: 64_000 });
    const del = await api(baseUrl, 'DELETE', `/api/settings/models/custom/p/${encodeURIComponent('gemma4:cloud')}`);
    assert.equal(del.status, 200);
    assert.deepEqual(del.body.customModels.map(m => `${m.backend}/${m.model}`), ['ollama/gemma4:cloud']);
    const again = await api(baseUrl, 'DELETE', `/api/settings/models/custom/p/${encodeURIComponent('gemma4:cloud')}`);
    assert.equal(again.status, 404);
    const ghost = await api(baseUrl, 'DELETE', `/api/settings/models/custom/ollama/${encodeURIComponent('ghost:tag')}`);
    assert.equal(ghost.status, 404);
    assert.equal(getCustomModels().length, 1, 'a missed pair deletes nothing');
  });

  const customUrl = (backend, model) => `/api/settings/models/custom/${encodeURIComponent(backend)}/${encodeURIComponent(model)}`;

  test('PATCH /settings/models/custom/:backend/:model edits label/contextWindow/midTurnSteering in place, keeping list position', async () => {
    await addBackend({ id: 'p', label: 'P', template: 'p --model {model} --' });
    await addCustomModel({ label: 'First', model: 'first:v1', backend: 'ollama', contextWindow: 100_000 });
    await addCustomModel({ label: 'Mid', model: 'gemma4:cloud', backend: 'ollama', contextWindow: 128_000 });
    await addCustomModel({ label: 'Same id elsewhere', model: 'gemma4:cloud', backend: 'p', contextWindow: 64_000 });
    const r = await api(baseUrl, 'PATCH', customUrl('ollama', 'gemma4:cloud'), { label: ' Renamed ', contextWindow: 131_072.4, midTurnSteering: false });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.updated, { label: 'Renamed', model: 'gemma4:cloud', backend: 'ollama', contextWindow: 131_072, midTurnSteering: false });
    assert.deepEqual(r.body.customModels.map(m => `${m.backend}/${m.model}`), ['ollama/first:v1', 'ollama/gemma4:cloud', 'p/gemma4:cloud'], 'the row keeps its position');
    assert.deepEqual(r.body.customModels[1], r.body.updated);
    assert.deepEqual(r.body.customModels[2], { label: 'Same id elsewhere', model: 'gemma4:cloud', backend: 'p', contextWindow: 64_000, midTurnSteering: true }, 'the same id on another backend is untouched');
  });

  test('PATCH omitting a field keeps the addressed row\'s own stored values — matched on backend AND model, ids with "/" included', async () => {
    await addBackend({ id: 'p', label: 'P', template: 'p --model {model} --' });
    const slashId = 'meta-llama/Llama-3.1-8B';
    // Both look-alikes precede the target, so a lookup on the model alone lands on
    // 'Same id' and one on the backend alone lands on 'Same backend'.
    await addCustomModel({ label: 'Same id', model: slashId, backend: 'p', contextWindow: 300_000, midTurnSteering: true });
    await addCustomModel({ label: 'Same backend', model: 'other:v1', backend: 'ollama', contextWindow: 200_000, midTurnSteering: true });
    await addCustomModel({ label: 'Target', model: slashId, backend: 'ollama', contextWindow: 100_000, midTurnSteering: false });
    const before = getCustomModels();
    const r = await api(baseUrl, 'PATCH', customUrl('ollama', slashId), { label: 'Target 2' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.updated, { label: 'Target 2', model: slashId, backend: 'ollama', contextWindow: 100_000, midTurnSteering: false },
      "defaults come from the row matching both backend and model, not a row sharing only one");
    assert.deepEqual(r.body.customModels, [before[0], before[1], r.body.updated], 'the other rows are untouched');
  });

  test('PATCH without a label keeps the stored label', async () => {
    await addCustomModel({ label: 'Stays', model: 'stays:v1', backend: 'ollama', contextWindow: 100_000 });
    const r = await api(baseUrl, 'PATCH', customUrl('ollama', 'stays:v1'), { contextWindow: 150_000 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.updated, { label: 'Stays', model: 'stays:v1', backend: 'ollama', contextWindow: 150_000, midTurnSteering: true });
  });

  test('PATCH validates like POST and refuses an identity change', async () => {
    await addCustomModel({ label: 'Keep', model: 'keep:v1', backend: 'ollama', contextWindow: 100_000 });
    const before = JSON.stringify(getCustomModels());
    const url = customUrl('ollama', 'keep:v1');
    for (const body of [{ contextWindow: 0 }, { contextWindow: 'huge' }, { label: '' }, { label: '   ' }, { model: 'other:v1' }, { backend: 'claude' }, { backend: 'ollama', model: 'keep:v1' }]) {
      const r = await api(baseUrl, 'PATCH', url, body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal(JSON.stringify(getCustomModels()), before, 'a refused edit stores nothing');
  });

  test('PATCH on an absent pair is 404 and creates nothing — curated presets and Claude ids are not editable', async () => {
    const preset = OLLAMA_CLOUD_MODELS[0].model;
    for (const [backend, model] of [['ollama', preset], ['claude', DEFAULT_VERSIONS.sonnet], ['ghost', 'x:v1']]) {
      const r = await api(baseUrl, 'PATCH', customUrl(backend, model), { label: 'Hijack', contextWindow: 1000 });
      assert.equal(r.status, 404, `${backend}/${model}`);
    }
    assert.deepEqual(getCustomModels(), [], 'an edit never creates a row');
  });

  test('an edited custom model keeps its tier binding and is what spawn resolution reads', async () => {
    await addCustomModel({ label: 'Bound', model: 'bound:v1', backend: 'ollama', contextWindow: 100_000 });
    await setTierBackend('fast', { backend: 'ollama', model: 'bound:v1' });
    const r = await api(baseUrl, 'PATCH', customUrl('ollama', 'bound:v1'), { contextWindow: 262_144, midTurnSteering: false });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(getTierBackend('fast'), { backend: 'ollama', model: 'bound:v1' }, 'the binding survives the edit verbatim');
    assert.equal(resolveContextWindowTokens({ backend: 'ollama', model: 'bound:v1' }), 262_144);
    assert.equal(resolveMidTurnSteering({ backend: 'ollama', model: 'bound:v1' }), false);
  });
});
