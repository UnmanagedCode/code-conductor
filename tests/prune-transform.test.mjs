// Unit coverage of the Prune transform (src/sessionPrune.ts).
//
// The invariants asserted here are load-bearing, not stylistic — several were
// derived by probing the real CLI's transcript-replay behaviour and would be
// invisible to a reviewer reading only this repo. See the header comment in
// src/sessionPrune.ts and docs/components/sessions.md → Prune.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { mkdtemp } from './tmpRegistry.mjs';
import { localPlace } from '../src/projects.ts';

const CWD = '/tmp/prune-fixture-project';

async function withStore(fn) {
  const root = await mkdtemp('prune-store-');
  const prev = process.env.CLAUDE_PROJECTS_ROOT;
  process.env.CLAUDE_PROJECTS_ROOT = root;
  try { return await fn(root); }
  finally {
    if (prev === undefined) delete process.env.CLAUDE_PROJECTS_ROOT;
    else process.env.CLAUDE_PROJECTS_ROOT = prev;
  }
}

async function seed(lines, { subAgents = null } = {}) {
  const { encodeCwd, claudeProjectsRoot } = await import('../src/projects.ts');
  const dir = path.join(claudeProjectsRoot(), encodeCwd(CWD));
  await fs.mkdir(dir, { recursive: true });
  const sid = '11111111-2222-3333-4444-555555555555';
  await fs.writeFile(path.join(dir, `${sid}.jsonl`), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  if (subAgents) {
    const sub = path.join(dir, sid, 'subagents');
    await fs.mkdir(sub, { recursive: true });
    await fs.writeFile(path.join(sub, 'agent-a1.jsonl'), subAgents);
  }
  return { dir, sid };
}

const bigText = 'x'.repeat(4000);

// A representative session: a user turn that Reads a file and Bashes, a second
// user turn, thinking blocks, and a sidechain line that must survive untouched.
function scenario() {
  return [
    { type: 'user', uuid: 'u1', sessionId: 'old', message: { role: 'user', content: [{ type: 'text', text: 'first' }] } },
    { type: 'assistant', uuid: 'a1', sessionId: 'old', message: { id: 'm1', role: 'assistant', content: [
      { type: 'thinking', thinking: bigText, signature: 'sig-1' },
    ] } },
    { type: 'assistant', uuid: 'a2', sessionId: 'old', message: { id: 'm1', role: 'assistant', content: [
      { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/tmp/prune-fixture-project/foo.ts' } },
    ] } },
    { type: 'user', uuid: 'u2', sessionId: 'old',
      toolUseResult: { type: 'text', file: { filePath: '/tmp/prune-fixture-project/foo.ts', content: bigText } },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: bigText }] } },
    { type: 'assistant', uuid: 'a3', sessionId: 'old', message: { id: 'm2', role: 'assistant', content: [
      { type: 'tool_use', id: 't2', name: 'Bash', input: { command: `echo ${bigText}`, description: 'echo' } },
    ] } },
    { type: 'user', uuid: 'u3', sessionId: 'old', toolUseResult: 'ok',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: bigText }] } },
    // A sidechain line — never pruned, never counted.
    { type: 'assistant', uuid: 's1', sessionId: 'old', isSidechain: true, message: { id: 'ms', role: 'assistant', content: [
      { type: 'thinking', thinking: bigText, signature: 'sig-sc' },
      { type: 'text', text: bigText },
    ] } },
    { type: 'user', uuid: 'u4', sessionId: 'old', message: { role: 'user', content: [{ type: 'text', text: 'second' }] } },
    { type: 'assistant', uuid: 'a4', sessionId: 'old', message: { id: 'm3', role: 'assistant', content: [
      { type: 'text', text: 'done' },
    ] } },
  ];
}

async function readOut(dir, sid) {
  const text = await fs.readFile(path.join(dir, `${sid}.jsonl`), 'utf8');
  return text.split('\n').filter(Boolean).map(l => JSON.parse(l));
}

test('prune stubs the pruned region and leaves the newest turn verbatim', async () => {
  await withStore(async () => {
    const { pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const lines = scenario();
    const { dir, sid } = await seed(lines);
    const originalBytes = await fs.readFile(path.join(dir, `${sid}.jsonl`));

    const { newSessionId, saved } = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, pruneThinking: true, inputMode: 'truncate', mode: 'bypassPermissions',
    });
    const out = await readOut(dir, newSessionId);

    // The original is never mutated.
    assert.deepEqual(await fs.readFile(path.join(dir, `${sid}.jsonl`)), originalBytes);
    // Never delete an entry — this is what keeps the parentUuid chain and the
    // tool_use/tool_result pairing invariant safe without any relinking. The two
    // trailing lines are the resume-picker metadata writeSessionMetadata appends,
    // exactly as fork does.
    const core = out.filter(o => o.uuid !== undefined);
    assert.deepEqual(out.slice(core.length).map(o => o.type), ['last-prompt', 'permission-mode']);
    // The marker carries a VALUE, not just a type: prune passes the session's
    // own mode to writeSessionMetadata, and that is what the marker carries.
    assert.equal(out.at(-1).permissionMode, 'bypassPermissions');
    assert.equal(core.length, lines.length);
    assert.deepEqual(core.map(o => o.uuid), lines.map(o => o.uuid));
    assert.deepEqual(core.map(o => o.parentUuid), lines.map(o => o.parentUuid));

    const byUuid = Object.fromEntries(out.map(o => [o.uuid, o]));
    // Tool output stubbed…
    assert.match(byUuid.u2.message.content[0].content[0].text, /^\[pruned: 3\.9 KB\]$/);
    // …and the Bash output too (string stub — not a Read/Write result).
    assert.match(byUuid.u3.message.content[0].content, /^\[pruned: 3\.9 KB\]$/);
    // Tool input truncated but the key set is intact.
    assert.deepEqual(Object.keys(byUuid.a3.message.content[0].input), ['command', 'description']);
    assert.match(byUuid.a3.message.content[0].input.command, /chars pruned\]$/);
    assert.equal(byUuid.a3.message.content[0].input.description, 'echo');
    // Thinking stubbed, signature retained.
    assert.equal(byUuid.a1.message.content[0].thinking, '[pruned: thinking]');
    assert.equal(byUuid.a1.message.content[0].signature, 'sig-1');
    // Newest turn verbatim.
    assert.equal(byUuid.a4.message.content[0].text, 'done');
    assert.ok(saved.toolOutputs > 0 && saved.thinking > 0 && saved.toolInputs > 0);
  });
});

test('a Read tool_use keeps file_path, and its result becomes a block array', async () => {
  // The two halves of the read-before-edit contract. Dropping `file_path` makes
  // every later Edit fail; keeping the result a STRING would leave the harness
  // asserting the file is in context when only a size marker is.
  await withStore(async () => {
    const { pruneSessionToNewId, PRUNE_STUB_AS_BLOCKS } = await import('../src/sessionPrune.ts');
    assert.equal(PRUNE_STUB_AS_BLOCKS, true);
    const { dir, sid } = await seed(scenario());
    for (const inputMode of ['truncate', 'minimal']) {
      const { newSessionId } = await pruneSessionToNewId({
        place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, pruneThinking: false, inputMode, mode: 'bypassPermissions',
      });
      const out = await readOut(dir, newSessionId);
      const byUuid = Object.fromEntries(out.map(o => [o.uuid, o]));
      assert.equal(
        byUuid.a2.message.content[0].input.file_path,
        '/tmp/prune-fixture-project/foo.ts',
        `file_path must survive ${inputMode} mode`,
      );
      assert.ok(Array.isArray(byUuid.u2.message.content[0].content),
        'a pruned Read result must be a block array so readFileState re-arms');
      assert.ok(!Array.isArray(byUuid.u3.message.content[0].content),
        'a non-seeding tool (Bash) keeps the cheaper string stub');
    }
  });
});

test('toolUseResult, timestamps, is_error and sidechain lines are never touched', async () => {
  await withStore(async () => {
    const { pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const lines = scenario();
    lines[3].timestamp = '2026-01-01T00:00:00.000Z';
    lines[5].message.content[0].is_error = true;
    const { dir, sid } = await seed(lines);
    const { newSessionId } = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, pruneThinking: true, inputMode: 'minimal', mode: 'bypassPermissions',
    });
    const out = await readOut(dir, newSessionId);
    const byUuid = Object.fromEntries(out.map(o => [o.uuid, o]));

    // toolUseResult is a disk-only sidecar AND the CLI's "is this a human turn"
    // discriminator — pruning it saves no context and corrupts turn counting.
    assert.deepEqual(byUuid.u2.toolUseResult, lines[3].toolUseResult);
    assert.equal(byUuid.u3.toolUseResult, 'ok');
    assert.equal(byUuid.u2.timestamp, '2026-01-01T00:00:00.000Z');
    assert.equal(byUuid.u3.message.content[0].is_error, true);
    // Sidechain content is byte-identical.
    assert.deepEqual(byUuid.s1.message.content, lines[6].message.content);
    // sessionId is rewritten everywhere for self-consistency.
    assert.ok(out.every(o => o.sessionId === newSessionId));
  });
});

// DO NOT DELETE AS "redundant with the full-cut exemption test below". This is a
// PARTIAL cut with unresolved thinking in a KEPT turn — the only configuration
// that discriminates a cut-INDEPENDENT exemption from a cut-gated one, and so the
// only test that kills a mutation gating the exemption on `inCut`. Its full-cut
// sibling cannot: at cut === turnCount every turn is in the cut, which makes the
// two behaviours identical.
test('thinking in an entry with an unresolved tool_use is exempt', async () => {
  await withStore(async () => {
    const { pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const { dir, sid } = await seed([
      { type: 'user', uuid: 'u1', sessionId: 'old', message: { role: 'user', content: [{ type: 'text', text: 'go' }] } },
      { type: 'assistant', uuid: 'a1', sessionId: 'old', message: { id: 'm1', role: 'assistant', content: [
        { type: 'thinking', thinking: bigText, signature: 's' },
      ] } },
      { type: 'user', uuid: 'u2', sessionId: 'old', message: { role: 'user', content: [{ type: 'text', text: 'again' }] } },
      // Same message.id as the dangling tool_use below — the CLI splits one
      // logical assistant message across lines, so the exemption is by id.
      { type: 'assistant', uuid: 'a2', sessionId: 'old', message: { id: 'm2', role: 'assistant', content: [
        { type: 'thinking', thinking: bigText, signature: 's2' },
      ] } },
      { type: 'assistant', uuid: 'a3', sessionId: 'old', message: { id: 'm2', role: 'assistant', content: [
        { type: 'tool_use', id: 'dangling', name: 'Read', input: { file_path: '/x' } },
      ] } },
    ]);
    const { newSessionId } = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, pruneThinking: true, inputMode: 'truncate', mode: 'bypassPermissions',
    });
    const byUuid = Object.fromEntries((await readOut(dir, newSessionId)).map(o => [o.uuid, o]));
    assert.equal(byUuid.a1.message.content[0].thinking, '[pruned: thinking]');
    assert.equal(byUuid.a2.message.content[0].thinking, bigText, 'unresolved tool_use exempts its thinking');
  });
});

test('a stub that would be larger than the original is skipped', async () => {
  await withStore(async () => {
    const { pruneSessionToNewId, analyzeSessionForPrune } = await import('../src/sessionPrune.ts');
    const { dir, sid } = await seed([
      { type: 'user', uuid: 'u1', sessionId: 'old', message: { role: 'user', content: [{ type: 'text', text: 'go' }] } },
      { type: 'assistant', uuid: 'a1', sessionId: 'old', message: { id: 'm1', role: 'assistant', content: [
        { type: 'thinking', thinking: '', signature: 's' },
        { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
      ] } },
      { type: 'user', uuid: 'u2', sessionId: 'old', toolUseResult: 'x',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      { type: 'user', uuid: 'u3', sessionId: 'old', message: { role: 'user', content: [{ type: 'text', text: 'next' }] } },
    ]);
    const analysis = await analyzeSessionForPrune({ place: localPlace(CWD), sessionId: sid });
    for (const t of analysis.turns) {
      assert.ok(t.thinking >= 0 && t.toolOutput >= 0 && t.toolInputTruncatable >= 0 && t.toolInputMinimal >= 0,
        'savings are never negative — pruning must not inflate the context');
    }
    const { newSessionId, saved } = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, pruneThinking: true, inputMode: 'minimal', mode: 'bypassPermissions',
    });
    assert.deepEqual(saved, { thinking: 0, toolInputs: 0, toolOutputs: 0 });
    const byUuid = Object.fromEntries((await readOut(dir, newSessionId)).map(o => [o.uuid, o]));
    assert.equal(byUuid.a1.message.content[0].thinking, '', 'empty thinking left alone');
    assert.equal(byUuid.u2.message.content[0].content, 'ok', 'tiny output left alone');
  });
});

test('analysis excludes sidechain entries and toolUseResult bytes', async () => {
  await withStore(async () => {
    const { analyzeSessionForPrune } = await import('../src/sessionPrune.ts');
    const { sid } = await seed(scenario());
    const a = await analyzeSessionForPrune({ place: localPlace(CWD), sessionId: sid });
    assert.equal(a.turnCount, 2);
    assert.equal(a.turns[1].total, 3, 'the newest turn is just "second" + "done"');
    // Each 4000-char output alone is under 1600 tokens, so only both clear this.
    assert.ok(a.turns[0].toolOutput > 3000, 'both tool outputs land in turn 0');
    assert.ok(a.turns[0].toolInputMinimal > a.turns[0].toolInputTruncatable,
      'minimal mode must save more than truncate mode');
  });
});

test('a sidechain contributes to no savings, exempt or encrypted-thinking figure', async () => {
  // A sub-agent's transcript is not in the parent's context — only the Task
  // tool_result carrying its report is. Counting it would report a saving while
  // the model's real context barely moves.
  await withStore(async () => {
    const { analyzeSessionForPrune } = await import('../src/sessionPrune.ts');
    const withoutSidechains = scenario().filter(o => !o.isSidechain);
    await seed(withoutSidechains);
    const bare = await analyzeSessionForPrune({ place: localPlace(CWD), sessionId: '11111111-2222-3333-4444-555555555555' });
    const lines = scenario();
    lines.splice(lines.findIndex(o => o.isSidechain) + 1, 0,
      { type: 'assistant', uuid: 's2', sessionId: 'old', isSidechain: true, message: { id: 'ms2', role: 'assistant', content: [
        { type: 'thinking', thinking: '', signature: 'S'.repeat(3000) },
        { type: 'tool_use', id: 'tsc', name: 'mcp__code-conductor__spawn_instance', input: { prompt: bigText } },
      ] } },
      { type: 'user', uuid: 's3', sessionId: 'old', isSidechain: true, toolUseResult: 'ok',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tsc', content: bigText }] } });
    const { sid } = await seed(lines);
    const a = await analyzeSessionForPrune({ place: localPlace(CWD), sessionId: sid });
    assert.deepEqual(a, bare, 'the sidechain lines moved the analysis');
  });
});

test('sub-agent transcripts follow the session to its new id', async () => {
  await withStore(async () => {
    const { pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const { dir, sid } = await seed(scenario(), { subAgents: '{"type":"assistant"}\n' });
    const { newSessionId } = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, pruneThinking: false, inputMode: 'truncate', mode: 'bypassPermissions',
    });
    // Without this copy every sidechain silently vanishes from the pruned
    // session's transcript view (loadSubAgentTranscript keys off the sessionId).
    assert.equal(
      await fs.readFile(path.join(dir, newSessionId, 'subagents', 'agent-a1.jsonl'), 'utf8'),
      '{"type":"assistant"}\n',
    );
  });
});

test('truncate mode never splits a surrogate pair', async () => {
  // The default mode slices on code UNITS. A pair straddling the cut would leave
  // a lone high surrogate — no valid UTF-8 encoding — written into a jsonl whose
  // entire contract is that it resumes cleanly. Astral-plane characters turn up
  // in exactly the values this truncates.
  await withStore(async () => {
    const { pruneSessionToNewId, PRUNE_INPUT_MAX } = await import('../src/sessionPrune.ts');
    // '😀' is a surrogate pair, so at PRUNE_INPUT_MAX-1 it straddles the cut.
    const straddling = 'a'.repeat(PRUNE_INPUT_MAX - 1) + '😀' + 'b'.repeat(50);
    // …and one where the pair sits wholly inside the kept prefix.
    const aligned = 'a'.repeat(PRUNE_INPUT_MAX - 2) + '😀' + 'b'.repeat(50);
    const { dir, sid } = await seed([
      { type: 'user', uuid: 'u1', sessionId: 'old', message: { role: 'user', content: [{ type: 'text', text: 'go' }] } },
      { type: 'assistant', uuid: 'a1', sessionId: 'old', message: { id: 'm1', role: 'assistant', content: [
        { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/x', old_string: straddling, new_string: aligned } },
      ] } },
      { type: 'user', uuid: 'r1', sessionId: 'old', toolUseResult: 'ok',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      { type: 'user', uuid: 'u2', sessionId: 'old', message: { role: 'user', content: [{ type: 'text', text: 'next' }] } },
    ]);
    const { newSessionId } = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, pruneThinking: false, inputMode: 'truncate', mode: 'bypassPermissions',
    });

    // `JSON.stringify` writes a well-formed astral character as literal UTF-8
    // bytes but escapes a LONE surrogate as `\ud83d`. So the presence of any
    // surrogate-range \u escape in the file is itself the bug signature — no
    // intact pair can produce one.
    const raw = await fs.readFile(path.join(dir, `${newSessionId}.jsonl`), 'utf8');
    assert.doesNotMatch(raw, /\\ud[89ab][0-9a-f]{2}/i,
      'a lone surrogate was escaped into the pruned jsonl');

    const byUuid = Object.fromEntries((await readOut(dir, newSessionId)).map(o => [o.uuid, o]));
    const { old_string: cutOld, new_string: cutNew } = byUuid.a1.message.content[0].input;
    for (const [label, s] of [['old_string', cutOld], ['new_string', cutNew]]) {
      assert.match(s, /chars pruned\]$/, `${label} should have been truncated`);
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = s.charCodeAt(i + 1);
          assert.ok(next >= 0xdc00 && next <= 0xdfff, `${label}: lone high surrogate at ${i}`);
          i++;
        } else {
          assert.ok(!(c >= 0xdc00 && c <= 0xdfff), `${label}: lone low surrogate at ${i}`);
        }
      }
      assert.equal(s, Buffer.from(s, 'utf8').toString('utf8'), `${label} is not UTF-8 round-trippable`);
    }
    // The straddling pair is dropped whole (one unit shorter); the aligned one is kept.
    assert.ok(!cutOld.includes('😀'), 'a straddling pair is dropped rather than split');
    assert.ok(cutNew.includes('😀'), 'a pair inside the kept prefix survives intact');
    // The reported count must reflect what was actually kept.
    assert.match(cutOld, new RegExp(`\\[\\+${straddling.length - (PRUNE_INPUT_MAX - 1)} chars pruned\\]$`));
  });
});

// Every (cut, inputMode, pruneThinking) combination: the dialog's client-side
// prefix sum over the analysis, scaled by its calibration factor and rounded,
// must equal what the transform reports saving. The image part of a tool-output
// saving (`toolOutputImage`) is a real cost already, so it is added unscaled.
// Returns the factor used.
async function assertPreviewMatchesTransform(lines) {
  const { analyzeSessionForPrune, pruneSessionToNewId } = await import('../src/sessionPrune.ts');
  const { sid } = await seed(lines);
  const analysis = await analyzeSessionForPrune({ place: localPlace(CWD), sessionId: sid });
  const { factor } = analysis.calibration;

  for (const inputMode of ['truncate', 'minimal']) {
    for (const pruneThinking of [true, false]) {
      // Up to and INCLUDING turnCount: the dialog's client-side prefix sum has
      // to equal the transform at the full cut too, which is the one cut where
      // the prefix covers every turn.
      for (let cut = 0; cut <= analysis.turnCount; cut++) {
        const { saved } = await pruneSessionToNewId({
          place: localPlace(CWD), sessionId: sid, cutTurnIndex: cut, pruneThinking, inputMode, mode: 'bypassPermissions',
        });
        // Same arithmetic the dialog does: sum the selected prefix per
        // category, with thinking summed over ALL turns (it is global), then
        // scale by the calibration factor and round.
        const prefix = analysis.turns.slice(0, cut);
        const expected = {
          thinking: pruneThinking ? Math.round(analysis.turns.reduce((a, t) => a + t.thinking, 0) * factor) : 0,
          toolInputs: Math.round(prefix.reduce((a, t) => a + (inputMode === 'minimal' ? t.toolInputMinimal : t.toolInputTruncatable), 0) * factor),
          toolOutputs: Math.round(prefix.reduce((a, t) => a + t.toolOutput - t.toolOutputImage, 0) * factor)
            + prefix.reduce((a, t) => a + t.toolOutputImage, 0),
        };
        assert.deepEqual(saved, expected,
          `preview drifted from the transform (cut=${cut}, ${inputMode}, thinking=${pruneThinking}, factor=${factor})`);
      }
    }
  }
  return factor;
}

test('the savings preview equals what the transform actually saves', async () => {
  // Invariant 10 holds by construction (both passes call pruneBlock), but
  // "by construction" is exactly the kind of guarantee that quietly stops being
  // true. The other assertions in this file are one-sided lower bounds and would
  // not notice an analysis pass that reported 10x the real figure.
  //
  // The plain scenario runs twice: with no usage (factor 1), and with
  // usage-bearing assistant lines so the factor is live and the rounding is
  // exercised too.
  await withStore(async () => {
    assert.equal(await assertPreviewMatchesTransform(scenario()), 1);
  });
  await withStore(async () => {
    const lines = scenario();
    const promptByMessage = { m1: 10000, m2: 14000, m3: 18000 };
    for (const o of lines) {
      if (o.type === 'assistant' && !o.isSidechain) {
        o.message.model = 'claude-opus-5';
        o.message.usage = { input_tokens: promptByMessage[o.message.id], cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0, output_tokens: 20 };
      }
    }
    assert.notEqual(await assertPreviewMatchesTransform(lines), 1, 'the seeded usage must make the factor live');
  });
  await withStore(async () => {
    await assertPreviewMatchesTransform(await imageScenario());
  });
  // Every image step is left out of calibration, so a live factor needs clean,
  // usage-bearing steps of its own after the image turns.
  await withStore(async () => {
    const lines = await imageScenario();
    lines.push({ type: 'user', uuid: 'u3', sessionId: 'old', message: { role: 'user', content: [{ type: 'text', text: 'more' }] } });
    for (let i = 0; i <= 4; i++) {
      lines.push({ type: 'assistant', uuid: `c${i}`, sessionId: 'old', message: {
        id: `mc${i}`, role: 'assistant', model: 'claude-opus-5',
        usage: { input_tokens: 30000 + 2400 * i, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 20 },
        content: [{ type: 'tool_use', id: `tc${i}`, name: 'Bash', input: { command: `echo ${i}` } }],
      } });
      if (i < 4) lines.push(toolResult(`rc${i}`, `tc${i}`, 'o'.repeat(4000)));
    }
    const factor = await assertPreviewMatchesTransform(lines);
    assert.notEqual(factor, 1, 'the clean steps must make the factor live');
    const { analyzeSessionForPrune } = await import('../src/sessionPrune.ts');
    const a = await analyzeSessionForPrune({ place: localPlace(CWD), sessionId: '11111111-2222-3333-4444-555555555555' });
    assert.ok(a.turns.some(t => t.toolOutputImage > 0), 'the image part must be non-zero for the split to be exercised');
  });
});

test('the cut is capped at turnCount — one past a full prune is refused', async () => {
  // The cap is at turnCount, NOT turnCount-1: a full prune (newest turn included)
  // is expressible. This pins that the bound moved by exactly one rather than
  // being removed — turnCount+1 must still 400, and the message must name the
  // real ceiling so a caller can correct itself.
  await withStore(async () => {
    const { pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const { sid } = await seed(scenario());
    await assert.rejects(
      () => pruneSessionToNewId({ place: localPlace(CWD), sessionId: sid, cutTurnIndex: 3 }),
      /cutTurnIndex must be an integer in 0…2/,
    );
    await assert.rejects(
      () => pruneSessionToNewId({ place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, inputMode: 'nope' }),
      /inputMode must be/,
    );
  });
});

// ── the full cut (cutTurnIndex === turnCount) ───────────────────────────────

// scenario(), plus a thinking block, a tool_use and its tool_result INSIDE the
// newest turn — the only region a full cut reaches that the old cap could not.
function newestTurnPayloadScenario() {
  const lines = scenario();
  const at = lines.findIndex(l => l.uuid === 'u4') + 1;
  lines.splice(at, 0,
    { type: 'assistant', uuid: 'a5', sessionId: 'old', message: { id: 'm4', role: 'assistant', content: [
      { type: 'thinking', thinking: bigText, signature: 'sig-2' },
    ] } },
    { type: 'assistant', uuid: 'a6', sessionId: 'old', message: { id: 'm5', role: 'assistant', content: [
      { type: 'tool_use', id: 't3', name: 'Bash', input: { command: `echo ${bigText}` } },
    ] } },
    { type: 'user', uuid: 'u5', sessionId: 'old', toolUseResult: 'ok', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 't3', content: bigText },
    ] } },
  );
  return lines;
}

test('a full cut reaches the newest turn, which a capped cut leaves verbatim', async () => {
  // A1. The SAME fixture is pruned at turnCount-1 and at turnCount: the newest
  // turn's payloads must be verbatim in the first and stubbed in the second.
  //
  // What each half proves. The FULL-cut assertions kill a reverted
  // `> turnCount - 1` bound (which 400s before reaching them). They do NOT
  // discriminate `<` from `<=` in `inCut` — at cut === turnCount no turn index
  // equals the cut, so the two operators agree. That flip is killed by the
  // CAPPED-cut half's verbatim assertions here, and by the savings-preview
  // equivalence test above.
  await withStore(async () => {
    const { pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const { dir, sid } = await seed(newestTurnPayloadScenario());

    const capped = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, pruneThinking: false, mode: 'bypassPermissions',
    });
    const cappedOut = Object.fromEntries((await readOut(dir, capped.newSessionId)).map(o => [o.uuid, o]));
    assert.equal(cappedOut.a6.message.content[0].input.command, `echo ${bigText}`,
      'the newest turn is untouched below the cap');
    assert.equal(cappedOut.u5.message.content[0].content, bigText);

    const full = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 2, pruneThinking: false, mode: 'bypassPermissions',
    });
    assert.equal(full.turnCount, 2);
    assert.equal(full.cutTurnIndex, 2, 'the resolved cut is reported back');
    const fullOut = Object.fromEntries((await readOut(dir, full.newSessionId)).map(o => [o.uuid, o]));
    assert.match(fullOut.a6.message.content[0].input.command, /chars pruned\]$/,
      'a full cut squeezes the newest turn\'s tool input');
    assert.match(fullOut.u5.message.content[0].content, /^\[pruned: 3\.9 KB\]$/,
      'and stubs the newest turn\'s tool output');
    // The full cut must save strictly more than the capped one — a bound that
    // moved but an `inCut` that did not would leave these equal.
    assert.ok(full.saved.toolOutputs > capped.saved.toolOutputs);
    assert.ok(full.saved.toolInputs > capped.saved.toolInputs);
  });
});

test('a full cut never eats the conversation\'s own prose', async () => {
  // A3. User prompt text and assistant `text` blocks are byte-identical after a
  // cut that covers every turn — the property the whole feature rests on.
  await withStore(async () => {
    const { pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const lines = newestTurnPayloadScenario();
    const { dir, sid } = await seed(lines);
    const { newSessionId } = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 2, pruneThinking: true,
      inputMode: 'minimal', mode: 'bypassPermissions',
    });
    const out = Object.fromEntries((await readOut(dir, newSessionId)).map(o => [o.uuid, o]));
    for (const line of lines) {
      const content = line.message?.content;
      if (!Array.isArray(content)) continue;
      const before = content.filter(b => b.type === 'text');
      if (!before.length) continue;
      const after = out[line.uuid].message.content.filter(b => b.type === 'text');
      assert.deepEqual(after, before, `${line.uuid}: text blocks must be byte-identical`);
    }
    // Named explicitly so the loop above can't pass by finding nothing.
    assert.equal(out.u4.message.content[0].text, 'second');
    assert.equal(out.a4.message.content[0].text, 'done');
  });
});

test('a full cut keeps the thinking of an UNRESOLVED tool_use in the newest turn', async () => {
  // A4. An interrupted NEWEST turn is a configuration only the raised cap can
  // reach, and stubbing its thinking would ship a signature the API rejects on
  // the very next request. What this pins is that the exemption still applies at
  // the new maximum — NOT that it is cut-independent: at cut === turnCount every
  // turn is in the cut, so a cut-gated exemption would behave identically here.
  // The cut-independence guard is the partial-cut test above, which must not be
  // deleted as redundant with this one.
  await withStore(async () => {
    const { pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const lines = newestTurnPayloadScenario();
    // Drop the tool_result answering t3: the newest turn now ends mid-tool-loop,
    // and a5/a6 share no message.id, so the exemption must key off a6's own.
    const answered = lines.findIndex(l => l.uuid === 'u5');
    lines[answered].message.content[0].tool_use_id = 't-orphan';
    lines.splice(lines.findIndex(l => l.uuid === 'a5'), 1);
    lines.find(l => l.uuid === 'a6').message.content.unshift(
      { type: 'thinking', thinking: bigText, signature: 'sig-2' });

    const { dir, sid } = await seed(lines);
    const { newSessionId } = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 2, pruneThinking: true, mode: 'bypassPermissions',
    });
    const out = Object.fromEntries((await readOut(dir, newSessionId)).map(o => [o.uuid, o]));
    assert.equal(out.a6.message.content[0].thinking, bigText,
      'unresolved-tool_use thinking survives a full cut');
    assert.equal(out.a6.message.content[0].signature, 'sig-2');
    // Its INPUT is still squeezed — the exemption covers thinking only. Pins that
    // the assertion above is not just "the whole line was skipped".
    assert.match(out.a6.message.content[1].input.command, /chars pruned\]$/);
    // …while a resolved turn-0 thinking block in the same run IS stubbed.
    assert.equal(out.a1.message.content[0].thinking, '[pruned: thinking]');
  });
});

// ── keepLatestTurns: the relative spelling of the same cut ──────────────────

// Prune the same fixture twice and assert the two calls are indistinguishable —
// same savings, same output lines (modulo the minted sessionId, which differs by
// construction).
async function assertSameCut(dir, sid, a, b, label) {
  const { pruneSessionToNewId } = await import('../src/sessionPrune.ts');
  const ra = await pruneSessionToNewId({ place: localPlace(CWD), sessionId: sid, mode: 'bypassPermissions', ...a });
  const rb = await pruneSessionToNewId({ place: localPlace(CWD), sessionId: sid, mode: 'bypassPermissions', ...b });
  assert.deepEqual(rb.saved, ra.saved, `${label}: savings differ`);
  assert.equal(rb.cutTurnIndex, ra.cutTurnIndex, `${label}: resolved cut differs`);
  const strip = (lines, newSid) =>
    lines.map(o => JSON.stringify(o).split(newSid).join('<SID>'));
  assert.deepEqual(
    strip(await readOut(dir, rb.newSessionId), rb.newSessionId),
    strip(await readOut(dir, ra.newSessionId), ra.newSessionId),
    `${label}: pruned transcripts differ`);
  return ra.cutTurnIndex;
}

test('keepLatestTurns resolves to the equivalent absolute cut', async () => {
  // B1/B2/B3. The mapping is turnCount - keepLatestTurns, clamped at 0 — pinned
  // by equivalence to the absolute arg rather than by restating the arithmetic.
  await withStore(async () => {
    const { dir, sid } = await seed(newestTurnPayloadScenario());
    assert.equal(
      await assertSameCut(dir, sid, { cutTurnIndex: 1 }, { keepLatestTurns: 1 }, 'default'), 1);
    assert.equal(
      await assertSameCut(dir, sid, { cutTurnIndex: 2 }, { keepLatestTurns: 0 }, 'full cut'), 2);
    // Keeping at least as many turns as exist SUCCEEDS with a resolved cut of 0.
    // Asserting the resolved 0 (not merely "no throw") is what kills a dropped
    // Math.max, which would otherwise surface as a negative-cut 400.
    assert.equal(
      await assertSameCut(dir, sid, { cutTurnIndex: 0 }, { keepLatestTurns: 2 }, 'exact'), 0);
    assert.equal(
      await assertSameCut(dir, sid, { cutTurnIndex: 0 }, { keepLatestTurns: 7 }, 'clamped'), 0);
  });
});

test('cutTurnIndex and keepLatestTurns are exclusive, and one is required', async () => {
  // B4. Two cut specifications that disagree is a caller bug; honouring either
  // one silently prunes the wrong amount of context. Fail loudly, both ways.
  await withStore(async () => {
    const { pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const { sid } = await seed(scenario());
    const base = { place: localPlace(CWD), sessionId: sid, mode: 'bypassPermissions' };
    await assert.rejects(
      () => pruneSessionToNewId({ ...base, cutTurnIndex: 1, keepLatestTurns: 1 }),
      /exactly one of cutTurnIndex or keepLatestTurns/);
    await assert.rejects(
      () => pruneSessionToNewId({ ...base }),
      /exactly one of cutTurnIndex or keepLatestTurns/);
    await assert.rejects(
      () => pruneSessionToNewId({ ...base, keepLatestTurns: -1 }),
      /keepLatestTurns must be a non-negative integer/);
  });
});

// ── invariant 6: exempt tools ───────────────────────────────────────────────
//
// AskUserQuestion and the CORE conductor MCP namespace are copied verbatim; the
// two bulk-output carve-outs, plugin-namespaced tools and foreign MCP servers
// stay prunable. Every payload below is `bigText`-sized so a "prunable"
// assertion can never pass because the never-inflate skip fired.

const LONG_Q = 'Which approach should I take? ' + 'q'.repeat(4000);
const LONG_DESC = 'd'.repeat(4000);

// One assistant tool_use + the user tool_result answering it.
function callPair(tag, name, input) {
  return [
    { type: 'assistant', uuid: `a_${tag}`, sessionId: 'old', message: { id: `m_${tag}`, role: 'assistant', content: [
      { type: 'tool_use', id: `t_${tag}`, name, input },
    ] } },
    { type: 'user', uuid: `r_${tag}`, sessionId: 'old', toolUseResult: 'ok', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: `t_${tag}`, content: bigText },
    ] } },
  ];
}

// Turn 0 holds one call pair per tool class; turn 1 is the verbatim newest turn.
function exemptScenario() {
  return [
    { type: 'user', uuid: 'u1', sessionId: 'old', message: { role: 'user', content: [{ type: 'text', text: 'first' }] } },
    ...callPair('uq', 'AskUserQuestion', { questions: [
      { question: LONG_Q, header: 'Approach', multiSelect: false,
        options: [{ label: 'Rewrite', description: LONG_DESC }, { label: 'Patch', description: LONG_DESC }] },
    ] }),
    ...callPair('core', 'mcp__code-conductor__spawn_instance', { prompt: bigText, project: 'demo' }),
    // A HYPOTHETICAL core tool, named to share its tail with the real plugin
    // tool below — a prefix-only match cannot tell these two apart, so they are
    // asserted against each other in ONE prune run.
    ...callPair('tail', 'mcp__code-conductor__file_task', { description: bigText }),
    ...callPair('plug', 'mcp__code-conductor__code-kanban__file_task', { description: bigText }),
    // A plugin id that does NOT start with `code-`. Every first-party plugin
    // does, so a fixture of only those cannot tell the `__` discriminator apart
    // from a `code-` one — and a third-party plugin would then be exempted, its
    // bulk output copied verbatim into every pruned session.
    ...callPair('thirdparty', 'mcp__code-conductor__acme-tools__run', { script: bigText }),
    ...callPair('read', 'mcp__code-conductor__project_read', { path: 'src/a.js', pattern: bigText }),
    ...callPair('bash', 'mcp__code-conductor__project_bash', { command: bigText }),
    ...callPair('sysbash', 'mcp__code-conductor__system_bash', { command: bigText }),
    ...callPair('other', 'mcp__otherserver__do_thing', { payload: bigText }),
    { type: 'user', uuid: 'u2', sessionId: 'old', message: { role: 'user', content: [{ type: 'text', text: 'second' }] } },
    { type: 'assistant', uuid: 'a_done', sessionId: 'old', message: { id: 'm_done', role: 'assistant', content: [
      { type: 'text', text: 'done' },
    ] } },
  ];
}

const STUBBED_RESULT = '[pruned: 3.9 KB]';

// Assert a tool input value was genuinely REPLACED BY A STUB — not merely
// "different from the original". Each mode has one exact shape.
function assertStubbedInput(value, inputMode, label) {
  if (inputMode === 'minimal') {
    assert.equal(value, STUBBED_RESULT, `${label}: expected a minimal-mode size marker`);
  } else {
    assert.match(value, /^x{500}… \[\+3500 chars pruned\]$/, `${label}: expected a truncate-mode cut`);
  }
}

async function pruneExemptFixture(inputMode) {
  const { pruneSessionToNewId } = await import('../src/sessionPrune.ts');
  const { dir, sid } = await seed(exemptScenario());
  const { newSessionId, saved } = await pruneSessionToNewId({
    place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, pruneThinking: true, inputMode, mode: 'bypassPermissions',
  });
  const byUuid = Object.fromEntries((await readOut(dir, newSessionId)).map(o => [o.uuid, o]));
  const use = (tag) => byUuid[`a_${tag}`].message.content[0];
  const result = (tag) => byUuid[`r_${tag}`].message.content[0].content;
  // The fixture must never be vacuously all-exempt: something real is pruned in
  // every run, on both axes.
  assert.ok(saved.toolInputs > 0 && saved.toolOutputs > 0,
    `nothing was pruned at all (${inputMode}) — the fixture proves nothing: ${JSON.stringify(saved)}`);
  return { use, result, saved };
}

test('prune copies an AskUserQuestion tool_use verbatim', async () => {
  // The question card is rebuilt from input.questions on replay, and the answer
  // is recovered by string-matching the question text + option labels against the
  // following user echo. Squeeze either and the human is left with an unreadable
  // question and no answer on the card.
  for (const inputMode of ['truncate', 'minimal']) {
    await withStore(async () => {
      const { use } = await pruneExemptFixture(inputMode);
      const q = use('uq').input.questions[0];
      assert.equal(q.question, LONG_Q, `question text was squeezed (${inputMode})`);
      assert.equal(q.header, 'Approach');
      assert.equal(q.options[0].label, 'Rewrite');
      assert.equal(q.options[0].description, LONG_DESC, `option description was squeezed (${inputMode})`);
      assert.equal(q.options[1].description, LONG_DESC);
    });
  }
});

test('prune copies an AskUserQuestion tool_result verbatim', async () => {
  // Reached via the tool_use_id → name map, so this fails independently of the
  // tool_use guard above.
  for (const inputMode of ['truncate', 'minimal']) {
    await withStore(async () => {
      const { result } = await pruneExemptFixture(inputMode);
      assert.equal(result('uq'), bigText, `AskUserQuestion result was stubbed (${inputMode})`);
    });
  }
});

test('prune copies core conductor MCP calls verbatim', async () => {
  // The orchestration record. Exempt as a NAMESPACE, so `spawn_instance` — whose
  // own name contains an underscore — must not be mistaken for a plugin call.
  for (const inputMode of ['truncate', 'minimal']) {
    await withStore(async () => {
      const { use, result } = await pruneExemptFixture(inputMode);
      assert.equal(use('core').input.prompt, bigText, `core tool_use squeezed (${inputMode})`);
      assert.equal(use('core').input.project, 'demo');
      assert.equal(result('core'), bigText, `core tool_result stubbed (${inputMode})`);
    });
  }
});

test('prune stubs a plugin-namespaced call while the same-tail core call survives', async () => {
  // THE naive-startsWith catcher. `mcp__code-conductor__code-kanban__file_task`
  // and `mcp__code-conductor__file_task` share a prefix AND a tail; only the
  // segment count separates them, and both are pruned in the SAME run.
  for (const inputMode of ['truncate', 'minimal']) {
    await withStore(async () => {
      const { use, result } = await pruneExemptFixture(inputMode);
      assertStubbedInput(use('plug').input.description, inputMode, `plugin tool_use (${inputMode})`);
      assert.equal(result('plug'), STUBBED_RESULT, `plugin tool_result survived (${inputMode})`);
      assert.equal(use('tail').input.description, bigText, `core tool_use squeezed (${inputMode})`);
      assert.equal(result('tail'), bigText, `core tool_result stubbed (${inputMode})`);
      // A third-party plugin id — no `code-` in it. Pins the discriminator as
      // the `__` segment itself, not the first-party `code-*` naming habit.
      assertStubbedInput(use('thirdparty').input.script, inputMode, `third-party plugin tool_use (${inputMode})`);
      assert.equal(result('thirdparty'), STUBBED_RESULT, `third-party plugin tool_result survived (${inputMode})`);
    });
  }
});

// Invariant: pruning a plugin call takes its chat widget with it, so the call shows as an ordinary tool card.
test('a pruned plugin call loses its widget block', async () => {
  await withStore(async () => {
    const { pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const { formatWidgetBlock, splitWidgetResult } = await import('../shared/widget.ts');
    const name = 'mcp__code-conductor__acme-tools__ask';
    const lines = exemptScenario();
    const [call, answer] = callPair('widget', name, { question: 'Deploy?' });
    answer.message.content[0].content = [
      { type: 'text', text: bigText },
      { type: 'text', text: formatWidgetBlock({ version: 1, path: '/ask', title: 'Deploy?', width: 480, height: 120, fit: 'fixed' }) },
    ];
    assert.ok(splitWidgetResult(name, answer.message.content[0].content, false), 'precondition: the unpruned result shows a widget');
    lines.splice(1, 0, call, answer);
    const { dir, sid } = await seed(lines);
    const { newSessionId } = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, pruneThinking: true, inputMode: 'truncate', mode: 'bypassPermissions',
    });
    const { content } = (await readOut(dir, newSessionId)).find(o => o.uuid === 'r_widget').message.content[0];
    assert.equal(splitWidgetResult(name, content, false), null);
    assert.doesNotMatch(JSON.stringify(content), /cc:widget/);
  });
});

test('prune stubs the bulk-output core tools despite the core namespace', async () => {
  // The deliberate carve-outs: bulk file / command output is exactly what Prune
  // exists to shed. Fails the moment PRUNABLE_CONDUCTOR_MCP_TOOLS stops applying.
  for (const inputMode of ['truncate', 'minimal']) {
    await withStore(async () => {
      const { use, result } = await pruneExemptFixture(inputMode);
      assertStubbedInput(use('read').input.pattern, inputMode, `project_read input (${inputMode})`);
      assert.equal(use('read').input.path, 'src/a.js', 'short scalars still pass through');
      assert.equal(result('read'), STUBBED_RESULT, `project_read result survived (${inputMode})`);
      assertStubbedInput(use('bash').input.command, inputMode, `project_bash input (${inputMode})`);
      assert.equal(result('bash'), STUBBED_RESULT, `project_bash result survived (${inputMode})`);
      assertStubbedInput(use('sysbash').input.command, inputMode, `system_bash input (${inputMode})`);
      assert.equal(result('sysbash'), STUBBED_RESULT, `system_bash result survived (${inputMode})`);
    });
  }
});

test('prune stubs a foreign MCP server unchanged', async () => {
  // The exemption is anchored to `mcp__code-conductor__`, not to `mcp__`.
  for (const inputMode of ['truncate', 'minimal']) {
    await withStore(async () => {
      const { use, result } = await pruneExemptFixture(inputMode);
      assertStubbedInput(use('other').input.payload, inputMode, `foreign tool_use (${inputMode})`);
      assert.equal(result('other'), STUBBED_RESULT, `foreign tool_result survived (${inputMode})`);
    });
  }
});

test('the savings preview accounts for the exemption too', async () => {
  // The exemption must live in the shared pruneBlock, not in the transform loop:
  // bolted onto one side, the dialog would promise savings the rewrite never
  // delivers. Exempt blocks still count toward the per-turn `total` — they
  // remain in the model's context.
  await withStore(async () => {
    const { analyzeSessionForPrune, pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const { sid } = await seed(exemptScenario());
    const analysis = await analyzeSessionForPrune({ place: localPlace(CWD), sessionId: sid });

    for (const inputMode of ['truncate', 'minimal']) {
      for (let cut = 0; cut <= analysis.turnCount - 1; cut++) {
        const { saved } = await pruneSessionToNewId({
          place: localPlace(CWD), sessionId: sid, cutTurnIndex: cut, pruneThinking: false, inputMode, mode: 'bypassPermissions',
        });
        const prefix = analysis.turns.slice(0, cut);
        assert.deepEqual(saved, {
          thinking: 0,
          toolInputs: prefix.reduce((a, t) => a + (inputMode === 'minimal' ? t.toolInputMinimal : t.toolInputTruncatable), 0),
          toolOutputs: prefix.reduce((a, t) => a + t.toolOutput, 0),
        }, `preview drifted from the transform (cut=${cut}, ${inputMode})`);
      }
    }
    const t0 = analysis.turns[0];
    assert.ok(t0.total > t0.toolOutput + t0.toolInputMinimal,
      'exempt blocks must stay in the per-turn total — they are still in context');
  });
});

test('isPruneExemptTool draws the line at the segment boundary', async () => {
  const { isPruneExemptTool, PRUNABLE_CONDUCTOR_MCP_TOOLS } = await import('../src/sessionPrune.ts');
  for (const name of [
    'AskUserQuestion',
    'mcp__code-conductor__spawn_instance',
    'mcp__code-conductor__merge_worktree',
    'mcp__code-conductor__some_future_tool',
  ]) assert.equal(isPruneExemptTool(name), true, `${name} should be exempt`);
  for (const name of [
    'mcp__code-conductor__project_read',
    'mcp__code-conductor__project_bash',
    'mcp__code-conductor__system_bash',
    'mcp__code-conductor__code-kanban__file_task',
    'mcp__code-conductor__code-hub__start_app',
    // Third-party plugin ids: no `code-` prefix, so these pin the `__` segment
    // as the discriminator rather than the first-party naming convention.
    'mcp__code-conductor__acme-tools__run',
    'mcp__code-conductor__zzz__go',
    'mcp__code-conductor__',
    'mcp__otherserver__do_thing',
    'Read', 'Bash', '', undefined, null,
  ]) assert.equal(isPruneExemptTool(name), false, `${name} should be prunable`);
  assert.deepEqual([...PRUNABLE_CONDUCTOR_MCP_TOOLS].sort(), [
    'mcp__code-conductor__project_bash',
    'mcp__code-conductor__project_read',
    'mcp__code-conductor__system_bash',
  ], 'the denylist is exactly the bulk-output tools — a core tool added later is exempt by default');
});

// ── images ──────────────────────────────────────────────────────────────────
//
// Real image bytes from tests/fixtures/prune-images. The two large PNGs are
// blocky noise so their base64/4 sits far ABOVE their visual cost — a fixture
// whose base64 happened to cost about what the image does could not tell a
// dimension-driven estimate from a chars/4 one.

const IMAGE_FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'prune-images');

async function imageBlock(name, mediaType) {
  const data = (await fs.readFile(path.join(IMAGE_FIXTURES, name))).toString('base64');
  return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
}
const screenshot = () => imageBlock('screenshot-1280x800.png', 'image/png');
const largePng = () => imageBlock('large-3840x2160.png', 'image/png');
const iconPng = () => imageBlock('icon-16x16.png', 'image/png');
const smallJpeg = () => imageBlock('baseline-210x140.jpg', 'image/jpeg');

const userText = (uuid, text) => ({ type: 'user', uuid, sessionId: 'old', message: { role: 'user', content: [{ type: 'text', text }] } });
const toolUse = (uuid, id, name, input) => ({ type: 'assistant', uuid, sessionId: 'old', message: { id: `m_${uuid}`, role: 'assistant', content: [
  { type: 'tool_use', id, name, input },
] } });
const toolResult = (uuid, id, content) => ({ type: 'user', uuid, sessionId: 'old', toolUseResult: 'ok', message: { role: 'user', content: [
  { type: 'tool_result', tool_use_id: id, content },
] } });

const SCREENSHOT_TOKENS = 1334;   // 46 × 29 patches
const LARGE_TOKENS = 4784;        // the per-image budget, after the resize

// Every image path at once: a Read of a PNG, a mixed text+image screenshot, a
// user-pasted image, an icon too small to stub, and a pasted image in the kept
// newest turn.
async function imageScenario() {
  return [
    { type: 'user', uuid: 'u1', sessionId: 'old', message: { role: 'user', content: [await screenshot(), { type: 'text', text: 'look at this' }] } },
    toolUse('a1', 't1', 'Read', { file_path: '/tmp/prune-fixture-project/shot.png' }),
    toolResult('r1', 't1', [await largePng()]),
    toolUse('a2', 't2', 'mcp__playwright__browser_take_screenshot', {}),
    toolResult('r2', 't2', [{ type: 'text', text: 'Took the screenshot' }, await smallJpeg()]),
    toolUse('a3', 't3', 'Read', { file_path: '/tmp/prune-fixture-project/icon.png' }),
    toolResult('r3', 't3', [await iconPng()]),
    { type: 'user', uuid: 'u2', sessionId: 'old', message: { role: 'user', content: [await screenshot(), { type: 'text', text: 'and this' }] } },
    { type: 'assistant', uuid: 'a4', sessionId: 'old', message: { id: 'm4', role: 'assistant', content: [{ type: 'text', text: 'seen' }] } },
  ];
}

test('an image tool_result is costed by its dimensions, not its base64 length', async () => {
  await withStore(async () => {
    const { analyzeSessionForPrune } = await import('../src/sessionPrune.ts');
    const shot = await screenshot();
    const large = await largePng();
    const { sid } = await seed([
      userText('u1', 'first'),
      toolUse('a1', 't1', 'Read', { file_path: '/tmp/prune-fixture-project/shot.png' }),
      toolResult('r1', 't1', [shot]),
      toolUse('a2', 't2', 'Bash', { command: 'screenshot' }),
      toolResult('r2', 't2', [large]),
      userText('u2', 'second'),
    ]);
    const a = await analyzeSessionForPrune({ place: localPlace(CWD), sessionId: sid });
    // The saving is the visual cost minus the stubs' own few tokens.
    const images = SCREENSHOT_TOKENS + LARGE_TOKENS;
    assert.ok(a.turns[0].toolOutput <= images && a.turns[0].toolOutput > images - 40,
      `toolOutput ${a.turns[0].toolOutput} is not the dimension-driven cost of ${images}`);
    const base64Estimate = (shot.source.data.length + large.source.data.length) / 4;
    assert.ok(a.turns[0].toolOutput * 5 < base64Estimate,
      `toolOutput ${a.turns[0].toolOutput} tracks the base64 (${base64Estimate}), not the image`);
  });
});

test('a pruned image tool_result names media type and dimensions, and no image survives', async () => {
  await withStore(async () => {
    const { pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const textPart = { type: 'text', text: 'Took the screenshot' };
    const { dir, sid } = await seed([
      userText('u1', 'first'),
      toolUse('a1', 't1', 'Read', { file_path: '/tmp/prune-fixture-project/shot.png' }),
      toolResult('r1', 't1', [await screenshot()]),
      toolUse('a2', 't2', 'mcp__playwright__browser_take_screenshot', {}),
      toolResult('r2', 't2', [textPart, await smallJpeg()]),
      userText('u2', 'second'),
    ]);
    const { newSessionId } = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, inputMode: 'truncate', mode: 'bypassPermissions',
    });
    const out = await readOut(dir, newSessionId);
    const byUuid = Object.fromEntries(out.map(o => [o.uuid, o]));
    // Read keeps the block-array stub shape (PRUNE_STUB_AS_BLOCKS).
    assert.deepEqual(byUuid.r1.message.content[0].content,
      [{ type: 'text', text: '[pruned: image/png 1280×800 (51.2 KB)]' }]);
    // A non-seeding tool gets a string stub naming the text part AND the image.
    const textBytes = Buffer.byteLength(JSON.stringify([textPart]), 'utf8');
    assert.equal(byUuid.r2.message.content[0].content,
      `[pruned: ${textBytes} B; image/jpeg 210×140 (652 B)]`);
    for (const o of out.filter(o => ['u1', 'a1', 'r1', 'a2', 'r2'].includes(o.uuid))) {
      assert.ok(!JSON.stringify(o).includes('"type":"image"'), `an image survived in ${o.uuid}`);
    }
  });
});

test('a user-pasted image in a pruned turn becomes a text stub; a kept turn\'s image is untouched', async () => {
  await withStore(async () => {
    const { analyzeSessionForPrune, pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const lines = [
      { type: 'user', uuid: 'u1', sessionId: 'old', message: { role: 'user', content: [await screenshot(), { type: 'text', text: 'look' }] } },
      { type: 'assistant', uuid: 'a1', sessionId: 'old', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'seen' }] } },
      { type: 'user', uuid: 'u2', sessionId: 'old', message: { role: 'user', content: [await screenshot(), { type: 'text', text: 'again' }] } },
    ];
    const { dir, sid } = await seed(lines);
    const analysis = await analyzeSessionForPrune({ place: localPlace(CWD), sessionId: sid });
    const { newSessionId, saved } = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, inputMode: 'truncate', mode: 'bypassPermissions',
    });
    const byUuid = Object.fromEntries((await readOut(dir, newSessionId)).map(o => [o.uuid, o]));
    const pruned = byUuid.u1.message.content;
    assert.equal(pruned.length, 2, 'a block was removed rather than replaced');
    assert.deepEqual(pruned[0], { type: 'text', text: '[pruned: image/png 1280×800 (51.2 KB)]' });
    assert.deepEqual(pruned[1], { type: 'text', text: 'look' });
    assert.deepEqual(byUuid.u2.message.content, lines[2].message.content);
    // Folded into the tool-output category, preview and apply alike.
    assert.ok(saved.toolOutputs > 0, `pasted image saved nothing: ${JSON.stringify(saved)}`);
    assert.equal(analysis.turns[0].toolOutput, saved.toolOutputs);
  });
});

test('an icon whose stub would inflate the context is kept verbatim', async () => {
  await withStore(async () => {
    const { analyzeSessionForPrune, pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const icon = [await iconPng()];
    const { dir, sid } = await seed([
      userText('u1', 'first'),
      toolUse('a1', 't1', 'Read', { file_path: '/tmp/prune-fixture-project/icon.png' }),
      toolResult('r1', 't1', icon),
      userText('u2', 'second'),
    ]);
    const analysis = await analyzeSessionForPrune({ place: localPlace(CWD), sessionId: sid });
    assert.equal(analysis.turns[0].toolOutput, 0);
    const { newSessionId } = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, inputMode: 'truncate', mode: 'bypassPermissions',
    });
    const byUuid = Object.fromEntries((await readOut(dir, newSessionId)).map(o => [o.uuid, o]));
    assert.deepEqual(byUuid.r1.message.content[0].content, icon);
  });
});

test('an image with no base64 source is costed at the per-image cap and names its source kind', async () => {
  await withStore(async () => {
    const { analyzeSessionForPrune, pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const { IMAGE_MAX_TOKENS } = await import('../src/imageCost.ts');
    const { dir, sid } = await seed([
      { type: 'user', uuid: 'u1', sessionId: 'old', message: { role: 'user', content: [
        { type: 'image', source: { type: 'url', url: 'https://example.com/shot.png' } },
        { type: 'text', text: 'look' },
      ] } },
      userText('u2', 'second'),
    ]);
    const analysis = await analyzeSessionForPrune({ place: localPlace(CWD), sessionId: sid });
    // The saving is the cap minus the stub's own few tokens.
    assert.ok(analysis.turns[0].toolOutput < IMAGE_MAX_TOKENS && analysis.turns[0].toolOutput > IMAGE_MAX_TOKENS - 20,
      `toolOutput ${analysis.turns[0].toolOutput} is not the per-image cap`);
    const { newSessionId } = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, inputMode: 'truncate', mode: 'bypassPermissions',
    });
    const byUuid = Object.fromEntries((await readOut(dir, newSessionId)).map(o => [o.uuid, o]));
    assert.deepEqual(byUuid.u1.message.content[0], { type: 'text', text: '[pruned: image (url)]' });
  });
});

test('an image whose header cannot be read is costed at the cap, so even a tiny one is stubbed', async () => {
  await withStore(async () => {
    const { analyzeSessionForPrune, pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const { IMAGE_MAX_TOKENS } = await import('../src/imageCost.ts');
    // The icon's first 20 bytes: a PNG signature with IHDR cut short. Its real
    // cost would be one patch, below its stub — the cap is what stubs it.
    const truncated = (await fs.readFile(path.join(IMAGE_FIXTURES, 'icon-16x16.png'))).subarray(0, 20);
    const { dir, sid } = await seed([
      userText('u1', 'first'),
      toolUse('a1', 't1', 'Read', { file_path: '/tmp/prune-fixture-project/icon.png' }),
      toolResult('r1', 't1', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: truncated.toString('base64') } }]),
      userText('u2', 'second'),
    ]);
    const analysis = await analyzeSessionForPrune({ place: localPlace(CWD), sessionId: sid });
    assert.ok(analysis.turns[0].toolOutput < IMAGE_MAX_TOKENS && analysis.turns[0].toolOutput > IMAGE_MAX_TOKENS - 40,
      `toolOutput ${analysis.turns[0].toolOutput} is not the per-image cap`);
    const { newSessionId } = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, inputMode: 'truncate', mode: 'bypassPermissions',
    });
    const byUuid = Object.fromEntries((await readOut(dir, newSessionId)).map(o => [o.uuid, o]));
    assert.deepEqual(byUuid.r1.message.content[0].content, [{ type: 'text', text: '[pruned: image/png (20 B)]' }]);
  });
});

test('a pasted image below the cap is costed by its dimensions', async () => {
  await withStore(async () => {
    const { pruneSessionToNewId } = await import('../src/sessionPrune.ts');
    const lines = [
      { type: 'user', uuid: 'u1', sessionId: 'old', message: { role: 'user', content: [await screenshot(), { type: 'text', text: 'look' }] } },
      userText('u2', 'second'),
    ];
    const { sid } = await seed(lines);
    // The saving is 1334 minus the stub's own ~10 tokens.
    const { saved } = await pruneSessionToNewId({
      place: localPlace(CWD), sessionId: sid, cutTurnIndex: 1, inputMode: 'truncate', mode: 'bypassPermissions',
    });
    assert.ok(saved.toolOutputs < SCREENSHOT_TOKENS && saved.toolOutputs > SCREENSHOT_TOKENS - 20,
      `saved.toolOutputs ${saved.toolOutputs} is not the screenshot's 1334 less its stub`);
  });
});

test('the text half of a mixed text+image tool_result is costed too', async () => {
  await withStore(async () => {
    const { analyzeSessionForPrune } = await import('../src/sessionPrune.ts');
    const textPart = { type: 'text', text: bigText };
    const { sid } = await seed([
      userText('u1', 'first'),
      toolUse('a1', 't1', 'mcp__playwright__browser_take_screenshot', {}),
      toolResult('r1', 't1', [textPart, await smallJpeg()]),
      userText('u2', 'second'),
      toolUse('a2', 't2', 'mcp__playwright__browser_take_screenshot', {}),
      toolResult('r2', 't2', [textPart]),
      userText('u3', 'third'),
    ]);
    const a = await analyzeSessionForPrune({ place: localPlace(CWD), sessionId: sid });
    // Measured against a text-only twin, so the band holds whatever the text
    // estimator's chars-per-token. The mixed result saves the twin's text
    // saving plus the 210×140 JPEG's 8 × 5 = 40 patches, less the ~7 tokens its
    // longer stub (`; image/jpeg 210×140 (652 B)`) adds. Dropping the text term
    // leaves ~28, far below the twin; dropping the image term leaves the twin
    // minus ~7.
    const JPEG_TOKENS = 40;
    const [mixed, textOnly] = [a.turns[0].toolOutput, a.turns[1].toolOutput];
    assert.ok(textOnly > 500, `the twin's text saving ${textOnly} is too small to discriminate`);
    assert.ok(mixed > textOnly + JPEG_TOKENS - 20 && mixed < textOnly + JPEG_TOKENS,
      `mixed toolOutput ${mixed} is not the text twin's ${textOnly} + the image's ${JPEG_TOKENS}, less the stub`);
  });
});
