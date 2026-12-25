// Unit tests for src/planFile.ts's pure parts. planPathFromInput is the
// ONE reader of an ExitPlanMode input's self-declared path, shared
// by the live parser and jsonl replay — so its exact skip semantics are a
// contract, not an implementation detail: a field present but not a usable
// string must fall through to the next candidate, not abort the lookup.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planPathFromInput, planFileFromToolUse, PlanFileTracker } from '../src/planFile.ts';

test('planPathFromInput prefers planFilePath, falls back to planPath', () => {
  assert.equal(planPathFromInput({ planFilePath: '/a.md' }), '/a.md');
  assert.equal(planPathFromInput({ planPath: '/b.md' }), '/b.md');
  assert.equal(planPathFromInput({ planFilePath: '/a.md', planPath: '/b.md' }), '/a.md');
});

test('planPathFromInput falls THROUGH a present-but-unusable planFilePath', () => {
  // Empty string and non-strings are not paths. `??` would stop at them and
  // return null, silently dropping a perfectly good planPath beside them.
  assert.equal(planPathFromInput({ planFilePath: '', planPath: '/b.md' }), '/b.md');
  assert.equal(planPathFromInput({ planFilePath: 123, planPath: '/b.md' }), '/b.md');
  assert.equal(planPathFromInput({ planFilePath: false, planPath: '/b.md' }), '/b.md');
});

test('planPathFromInput yields null when nothing usable is named', () => {
  assert.equal(planPathFromInput({}), null);
  assert.equal(planPathFromInput(null), null);
  assert.equal(planPathFromInput(undefined), null);
  assert.equal(planPathFromInput({ planFilePath: '', planPath: '' }), null);
  assert.equal(planPathFromInput({ plan: 'Step 1' }), null);
});

test('planFileFromToolUse recognises only a Write under ~/.claude/plans/*.md', () => {
  assert.equal(planFileFromToolUse('Write', { file_path: '/home/u/.claude/plans/p.md' }), '/home/u/.claude/plans/p.md');
  assert.equal(planFileFromToolUse('Edit', { file_path: '/home/u/.claude/plans/p.md' }), null);
  assert.equal(planFileFromToolUse('Write', { file_path: '/home/u/.claude/plans/p.txt' }), null);
  assert.equal(planFileFromToolUse('Write', { file_path: '/home/u/notes/p.md' }), null);
  assert.equal(planFileFromToolUse('Write', { file_path: 42 }), null);
  assert.equal(planFileFromToolUse('Write', null), null);
});

const PLAN = '/home/u/.claude/plans/p.md';
const write = (t, content, msgId, file = PLAN) => t.noteToolUse('Write', { file_path: file, content }, msgId);
const edit = (t, input, msgId, file = PLAN) => t.noteToolUse('Edit', { file_path: file, ...input }, msgId);
// The plan_request the tracker makes of an ExitPlanMode in message `msgId`.
function submit(t, { plan = null, planPath = null } = {}, msgId = 'm-exit') {
  const ev = { kind: 'plan_request', plan, planPath };
  t.enrich(ev, msgId);
  return { plan: ev.plan, planPath: ev.planPath };
}

test('an empty input takes the last Write\'s text and path, across turns', () => {
  const t = new PlanFileTracker();
  write(t, 'v1', 'm1');
  t.noteTurnBoundary();
  assert.deepEqual(submit(t), { plan: 'v1', planPath: PLAN });
});

test('Edits on the plan file apply to the text the Write stored', () => {
  const t = new PlanFileTracker();
  write(t, 'a green shed, a green fence', 'm1');
  edit(t, { old_string: 'green shed', new_string: 'blue $& shed' }, 'm2');
  assert.equal(submit(t).plan, 'a blue $& shed, a green fence', 'the replacement is literal');
  edit(t, { old_string: 'a ', new_string: 'one ', replace_all: true }, 'm3');
  assert.equal(submit(t).plan, 'one blue $& shed, one green fence');
});

test('an Edit the CLI would refuse, or on another file, changes nothing', () => {
  const t = new PlanFileTracker();
  write(t, 'green green', 'm1');
  edit(t, { old_string: 'red', new_string: 'blue' }, 'm2');
  edit(t, { old_string: 'green', new_string: 'blue' }, 'm2');
  edit(t, { old_string: '', new_string: 'blue' }, 'm2');
  edit(t, { old_string: 'green', new_string: 'blue', replace_all: true }, 'm2', '/home/u/.claude/plans/other.md');
  assert.deepEqual(submit(t), { plan: 'green green', planPath: PLAN });
  // Nor does it count as a change made in that message.
  assert.equal(submit(t, { plan: 'recorded', planPath: PLAN }, 'm2').plan, 'recorded');
});

test('a Write or Edit in the ExitPlanMode\'s own message beats the plan the CLI recorded for that file', () => {
  const t = new PlanFileTracker();
  write(t, 'v2', 'm1');
  assert.equal(submit(t, { plan: 'v1', planPath: PLAN }, 'm1').plan, 'v2');
  edit(t, { old_string: 'v2', new_string: 'v3' }, 'm2');
  assert.equal(submit(t, { plan: 'v2', planPath: PLAN }, 'm2').plan, 'v3');
});

test('a plan recorded in a later message beats the tracked text', () => {
  const t = new PlanFileTracker();
  write(t, 'v1', 'm1');
  assert.equal(submit(t, { plan: 'v1 as changed by a shell command', planPath: PLAN }, 'm2').plan, 'v1 as changed by a shell command');
});

test('messages without an id are never the same message', () => {
  const t = new PlanFileTracker();
  write(t, 'v2', null);
  assert.equal(submit(t, { plan: 'v1', planPath: PLAN }, null).plan, 'v1');
});

test('a plan the model wrote inline wins over a Write in the same message, and takes its path', () => {
  const t = new PlanFileTracker();
  write(t, 'the file', 'm1');
  assert.deepEqual(submit(t, { plan: 'inline' }, 'm1'), { plan: 'inline', planPath: PLAN });
});

test('an inline plan takes no path from an earlier turn', () => {
  const t = new PlanFileTracker();
  write(t, 'v1', 'm1');
  t.noteTurnBoundary();
  assert.deepEqual(submit(t, { plan: 'inline' }), { plan: 'inline', planPath: null });
});

test('an input naming another file keeps its path and gets no tracked text', () => {
  const t = new PlanFileTracker();
  write(t, 'v1', 'm1');
  assert.deepEqual(submit(t, { planPath: '/other.md' }, 'm1'), { plan: null, planPath: '/other.md' });
});

test('a submitted plan becomes the stored text, so later Edits apply to it', async (t) => {
  await t.test('as the recorded input carried it', () => {
    const tracker = new PlanFileTracker();
    write(tracker, 'v1', 'm1');
    submit(tracker, { plan: 'v1 plus shell text', planPath: PLAN }, 'm2');
    edit(tracker, { old_string: 'shell text', new_string: 'an edit' }, 'm3');
    assert.equal(submit(tracker).plan, 'v1 plus an edit');
  });
  await t.test('as the CLI\'s request carried it', () => {
    const tracker = new PlanFileTracker();
    write(tracker, 'v1', 'm1');
    tracker.noteSubmitted(PLAN, 'v1 plus shell text');
    edit(tracker, { old_string: 'shell text', new_string: 'an edit' }, 'm3');
    assert.equal(submit(tracker).plan, 'v1 plus an edit');
  });
});

test('seed restores path and text to an empty tracker', () => {
  const from = new PlanFileTracker();
  write(from, 'seeded', 'm1');
  const t = new PlanFileTracker();
  t.seed(from.latest);
  assert.deepEqual(submit(t), { plan: 'seeded', planPath: PLAN });
});

test('seed never overrides a live Write noted before it', () => {
  const t = new PlanFileTracker();
  write(t, 'live', 'm1');
  t.seed({ path: '/home/u/.claude/plans/old.md', text: 'old' });
  assert.deepEqual(t.latest, { path: PLAN, text: 'live' });
});

test('a seeded path does not bind an inline plan', () => {
  const t = new PlanFileTracker();
  t.seed({ path: PLAN, text: 'seeded' });
  assert.deepEqual(submit(t, { plan: 'x' }), { plan: 'x', planPath: null });
});

test('planFileFromToolUse accepts a Windows or mixed-separator plans path unchanged', () => {
  const win = 'C:\\Users\\u\\.claude\\plans\\p.md';
  const mixed = 'C:/Users/u/.claude\\plans\\p.md';
  assert.equal(planFileFromToolUse('Write', { file_path: win }), win);
  assert.equal(planFileFromToolUse('Write', { file_path: mixed }), mixed);
  assert.equal(planFileFromToolUse('Write', { file_path: 'C:\\Users\\u\\notes\\p.md' }), null);
  assert.equal(planFileFromToolUse('Write', { file_path: 'C:\\Users\\u\\.claude\\plans\\p.txt' }), null);
  assert.equal(planFileFromToolUse('Edit', { file_path: win }), null);
});

test('a Windows-style Write binds to an empty-input plan_request', () => {
  const win = 'C:\\Users\\u\\.claude\\plans\\absent.md';
  const t = new PlanFileTracker();
  write(t, 'v1', 'm1', win);
  assert.deepEqual(submit(t), { plan: 'v1', planPath: win });
});
