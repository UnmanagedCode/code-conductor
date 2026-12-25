// jsonl replay must re-derive an ExitPlanMode's plan-file path from the same
// session's Write line. A path-based handover that evaporates after ring
// eviction / reload looks like it works, which is worse than not having it —
// so the live tracker (src/planFile.ts) is threaded through the replay loop,
// same-turn guard included.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { loadPersistedTranscript } from '../src/transcript.ts';
import { encodeCwd, localPlace} from '../src/projects.ts';
import { mkdtemp } from './tmpRegistry.mjs';

const SID = 'aaaaaaaa-1111-2222-3333-555555555555';

// Seed a session jsonl in a fresh temp claude-projects root and replay it.
// Returns the replayed plan_request events.
async function replay(lines, planFileContent) {
  const tmp = await mkdtemp('tplan-');
  const prevRoot = process.env.CLAUDE_PROJECTS_ROOT;
  process.env.CLAUDE_PROJECTS_ROOT = path.join(tmp, 'claude-projects');
  const planFile = path.join(tmp, '.claude', 'plans', 'the-plan.md');
  try {
    await fs.mkdir(path.dirname(planFile), { recursive: true });
    if (planFileContent !== null) await fs.writeFile(planFile, planFileContent);
    const cwd = path.join(tmp, 'proj');
    const sessionDir = path.join(process.env.CLAUDE_PROJECTS_ROOT, encodeCwd(cwd));
    await fs.mkdir(sessionDir, { recursive: true });
    await fs.writeFile(
      path.join(sessionDir, `${SID}.jsonl`),
      lines(planFile).map(l => JSON.stringify(l)).join('\n') + '\n',
    );
    const result = await loadPersistedTranscript({ place: localPlace(cwd), sessionId: SID });
    assert.ok(result, 'transcript loaded');
    const events = result.lines.flatMap(l => l.events);
    return { planRequests: events.filter(e => e.kind === 'plan_request'), planFile };
  } finally {
    if (prevRoot === undefined) delete process.env.CLAUDE_PROJECTS_ROOT;
    else process.env.CLAUDE_PROJECTS_ROOT = prevRoot;
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

const writeLine = (planFile) => ({
  type: 'assistant', uuid: 'a0',
  message: { id: 'm_w', role: 'assistant', content: [
    { type: 'tool_use', id: 'tu_w', name: 'Write', input: { file_path: planFile, content: '# Plan\n- Make X\n' } },
  ] },
});

// The line the CLI writes immediately after the Write — array content, but
// mid-turn. Every real jsonl has one between the plan-file Write and the
// ExitPlanMode, so every replay fixture here carries it.
const writeResultLine = {
  type: 'user', uuid: 'ur', message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'tu_w', content: 'File written', is_error: false },
  ] },
};

test('replay derives planPath from the session\'s plan-file Write', async () => {
  const { planRequests, planFile } = await replay(
    (pf) => [
      { type: 'user', uuid: 'u0', message: { role: 'user', content: 'plan this' } },
      writeLine(pf),
      writeResultLine,
      { type: 'assistant', uuid: 'a1', message: { id: 'm_p', role: 'assistant', content: [
        { type: 'tool_use', id: 'tu_exit', name: 'ExitPlanMode', input: {} },
      ] } },
    ],
    '# Plan\n- Make X\n',
  );
  assert.equal(planRequests.length, 1);
  assert.equal(planRequests[0].planPath, planFile, 'the Write earlier in this jsonl is found on replay');
  assert.equal(planRequests[0].plan, '# Plan\n- Make X\n', 'the Write\'s content is the plan text');
});

test('replay binds a same-turn plan-file Write to an INLINE plan across the tool_result line', async () => {
  // The tool_result the CLI writes after the Write is array-content but
  // mid-turn: if it counted as a turn boundary, branch 1's same-turn flag
  // would be cleared before the ExitPlanMode and the path would exist live
  // but vanish the moment the ring evicted the event.
  const { planRequests, planFile } = await replay(
    (pf) => [
      { type: 'user', uuid: 'u0', message: { role: 'user', content: 'plan this' } },
      writeLine(pf),
      writeResultLine,
      { type: 'assistant', uuid: 'a1', message: { id: 'm_p', role: 'assistant', content: [
        { type: 'tool_use', id: 'tu_exit', name: 'ExitPlanMode', input: { plan: 'Step 1\nStep 2' } },
      ] } },
    ],
    '# Plan\n- Make X\n',
  );
  assert.equal(planRequests.length, 1);
  assert.equal(planRequests[0].planPath, planFile, 'a mid-turn tool_result must not unbind the write');
  assert.equal(planRequests[0].plan, 'Step 1\nStep 2', 'the model\'s own text stays the plan');
});

test('replay does not attach a path to an inline plan from a later turn', async () => {
  const { planRequests } = await replay(
    (pf) => [
      { type: 'user', uuid: 'u0', message: { role: 'user', content: 'plan this' } },
      writeLine(pf),
      writeResultLine,
      { type: 'assistant', uuid: 'a1', message: { id: 'm_p1', role: 'assistant', content: [
        { type: 'tool_use', id: 'tu_exit1', name: 'ExitPlanMode', input: {} },
      ] } },
      // A genuine user prompt — and in the STRING-content shape, which is what
      // the CLI persists for a plain typed prompt. This line, not the
      // tool_result above, is what unbinds the write.
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'revise it' } },
      { type: 'assistant', uuid: 'a2', message: { id: 'm_p2', role: 'assistant', content: [
        { type: 'tool_use', id: 'tu_exit2', name: 'ExitPlanMode', input: { plan: 'Step 1\nStep 2' } },
      ] } },
    ],
    '# Plan\n- Make X\n',
  );
  assert.equal(planRequests.length, 2);
  assert.ok(planRequests[0].planPath, 'turn 1\'s empty-input plan still gets the path');
  assert.equal(planRequests[1].plan, 'Step 1\nStep 2');
  assert.equal(planRequests[1].planPath, null, 'a stale path would silently name another task\'s plan');
});

test('replay derives planPath from a backslash plan-file Write', async () => {
  const win = 'C:\\Users\\u\\.claude\\plans\\the-plan.md';
  const { planRequests } = await replay(
    () => [
      { type: 'user', uuid: 'u0', message: { role: 'user', content: 'plan this' } },
      writeLine(win),
      writeResultLine,
      { type: 'assistant', uuid: 'a1', message: { id: 'm_p', role: 'assistant', content: [
        { type: 'tool_use', id: 'tu_exit', name: 'ExitPlanMode', input: { plan: 'Step 1' } },
      ] } },
    ],
    null,
  );
  assert.equal(planRequests.length, 1);
  assert.equal(planRequests[0].planPath, win, 'the backslash Write is latched and bound');
});

const exitLine = (msgId, id, input) => ({ type: 'assistant', uuid: `a-${id}`, message: { id: msgId, role: 'assistant', content: [
  { type: 'tool_use', id, name: 'ExitPlanMode', input },
] } });
const toolLine = (msgId, id, name, input) => ({ type: 'assistant', uuid: `a-${id}`, message: { id: msgId, role: 'assistant', content: [
  { type: 'tool_use', id, name, input },
] } });
const prompt = (uuid, content) => ({ type: 'user', uuid, message: { role: 'user', content } });

// The file on disk holds a LATER plan throughout: a replayed card shows what
// was submitted, not what the file holds now.
test('replay of a Write and ExitPlanMode in one message shows the plan that was submitted', async () => {
  const { planRequests, planFile } = await replay(
    (pf) => [
      prompt('u0', 'plan this'),
      toolLine('m1', 'w1', 'Write', { file_path: pf, content: 'v1' }),
      exitLine('m1', 'x1', {}),
      prompt('u1', 'revise it'),
      // The CLI recorded the plan file as it stood BEFORE this message's Write.
      toolLine('m2', 'w2', 'Write', { file_path: pf, content: 'v2' }),
      exitLine('m2', 'x2', { plan: 'v1', planFilePath: pf }),
      prompt('u2', 'revise it again'),
      toolLine('m3', 'e3', 'Edit', { file_path: pf, old_string: 'v2', new_string: 'v3' }),
      exitLine('m3', 'x3', { plan: 'v2', planFilePath: pf }),
    ],
    'a later plan',
  );
  assert.deepEqual(planRequests.map(p => [p.plan, p.planPath]), [['v1', planFile], ['v2', planFile], ['v3', planFile]]);
});

test('replay shows the recorded plan when the change to the file was made in an earlier message', async () => {
  const { planRequests } = await replay(
    (pf) => [
      prompt('u0', 'plan this'),
      toolLine('m1', 'w1', 'Write', { file_path: pf, content: 'v1' }),
      exitLine('m2', 'x1', { plan: 'v1 changed by a shell command', planFilePath: pf }),
    ],
    'a later plan',
  );
  assert.deepEqual(planRequests.map(p => p.plan), ['v1 changed by a shell command']);
});

const resultLine = (id, is_error) => ({ type: 'user', uuid: `r-${id}`, message: { role: 'user', content: [
  { type: 'tool_result', tool_use_id: id, content: is_error ? 'refused' : 'ok', is_error },
] } });

test('replay ignores a plan-file Write or Edit whose result is an error', async (t) => {
  const failed = {
    Write: (pf) => ({ file_path: pf, content: 'never on disk' }),
    Edit: (pf) => ({ file_path: pf, old_string: 'v1', new_string: 'never on disk' }),
  };
  for (const [name, input] of Object.entries(failed)) {
    await t.test(name, async () => {
      const { planRequests } = await replay(
        (pf) => [
          prompt('u0', 'plan this'),
          toolLine('m1', 'w1', 'Write', { file_path: pf, content: 'v1' }),
          resultLine('w1', false),
          toolLine('m2', 'c2', name, input(pf)),
          exitLine('m2', 'x2', { plan: 'v1 as recorded', planFilePath: pf }),
          resultLine('c2', true),
          resultLine('x2', true),
          prompt('u1', 'again'),
          exitLine('m3', 'x3', {}),
        ],
        null,
      );
      assert.deepEqual(planRequests.map(p => p.plan), ['v1 as recorded', 'v1 as recorded']);
    });
  }
  await t.test('and does not bind its path to an inline plan', async () => {
    const { planRequests } = await replay(
      (pf) => [
        prompt('u0', 'plan this'),
        toolLine('m1', 'w1', 'Write', { file_path: pf, content: 'never on disk' }),
        resultLine('w1', true),
        exitLine('m2', 'x1', { plan: 'inline' }),
      ],
      null,
    );
    assert.deepEqual(planRequests.map(p => [p.plan, p.planPath]), [['inline', null]]);
  });
});
