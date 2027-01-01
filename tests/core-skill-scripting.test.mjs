// The core skill code-conductor:scripting (claude-plugin/skills/scripting/
// SKILL.md) teaches agents to script cc through run_code. Its two samples are
// run, unchanged, as a live session's run_code body against a server on a fresh
// store. The digest must report every fixture project's dirty state, and a
// project_status refusal as a digest line rather than a crash. The fan-out, a
// background program whose workers' CLIs the test plays, must bring one report
// with every project in `done` or `failed`.
import './shortSettle.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { api, registerLocalProject, waitFor } from './helpers.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { bootWithSession, runCodeRest } from './codeModeClient.mjs';
import { boot, answer, apiError, submit, write } from './runAgentCase.mjs';
import * as projects from '../src/projects.ts';

const SKILL = path.join(import.meta.dirname, '..', 'claude-plugin', 'skills', 'scripting', 'SKILL.md');

function samples() {
  return [...readFileSync(SKILL, 'utf8').matchAll(/```js\n([\s\S]*?)\n```/g)].map(m => m[1]);
}

// createProject commits its scaffold, so a fresh project is a clean repo.
async function gitProject(srv, name) {
  const created = await api(srv.baseUrl, 'POST', '/api/projects', { name });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.gitSkipped, undefined);
  return path.join(srv.projectsRoot, name);
}

test('SKILL.md carries the digest sample and the fan-out sample', () => {
  assert.equal(samples().length, 2);
});

test('the scripting skill sample reports each project\'s dirty state through run_code', async () => {
  const [digestSample] = samples();
  const { srv, sid } = await bootWithSession({ project: 'host' });
  const plainDir = await mkdtemp('cc-skill-plain-');
  try {
    await gitProject(srv, 'clean');
    const dirty = await gitProject(srv, 'dirty');
    await fs.writeFile(path.join(dirty, 'extra.txt'), 'x\n');
    await registerLocalProject('plain', plainDir);
    // A record on a system the registry does not know: project_status refuses.
    await projects.registerProject('gone', { kind: 'remote', system: 'no-such-system', remoteId: null, path: '/srv/gone' });

    const { body } = await runCodeRest(srv, sid, digestSample);
    assert.equal(body.error, undefined, JSON.stringify(body));
    const names = new Set(['clean', 'dirty', 'gone', 'plain']);
    const digest = JSON.parse(body.result).filter(l => names.has(l.split(':')[0]));
    assert.deepEqual(digest, ['clean: clean', 'dirty: 1 dirty', 'gone: refused SYSTEM_NOT_REGISTERED', 'plain: not a git repo']);
  } finally {
    await srv.close();
  }
});

test("the skill's fan-out sample brings one report with every project's outcome", async (t) => {
  const r = await boot(t);
  for (const name of ['q', 'r']) await api(r.baseUrl, 'POST', '/api/projects', { name });
  await r.run(samples()[1]);
  const at = (project, stage) => {
    const label = `${stage} ${project}`;
    return waitFor(() => r.agents().find((i) => i.status === 'turn' && i.summary().title === label), { label });
  };
  const [p, q, broken] = await Promise.all(['p', 'q', 'r'].map((name) => at(name, 'check')));
  const deliver = async (agent, value) => {
    await submit(r, agent, value);
    answer(agent, 'Checked.');
  };
  await deliver(p, { problems: ['step 1 is gone', 'step 2 is gone'] });
  await deliver(q, { problems: [] });
  write(broken, 'README.md names no setup steps');
  apiError(broken, 429, 'quota exhausted');
  await deliver(await at('p', 'verify'), { problems: ['step 2 is gone'] });
  const { value, left } = await r.report();
  assert.deepEqual(value.done, [{ project: 'p', problems: ['step 2 is gone'] }, { project: 'q', problems: [] }]);
  assert.deepEqual(value.failed.map(({ project, code, output }) => [project, code, output]), [['r', 'AGENT_TURN_ERROR', 'README.md names no setup steps']]);
  assert.match(value.failed[0].message, /quota exhausted/);
  assert.deepEqual(left, []);
});
