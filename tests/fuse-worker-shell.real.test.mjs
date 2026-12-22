// ══ THE REAL CLI'S BASH TOOL IN A REMOTE-BACKED WORKER ════════════════════
//
// The CLI looks for a bash or zsh on the filesystem it sees — the union — before
// it runs any Bash call, then starts that path on cc's host. A fake CLI never
// looks, so nothing else in the suite can say that a remote worker's Bash works
// at all: this file runs the installed `claude` against a local stand-in for the
// Messages API that asks for exactly one Bash call.
//
// Skipped unless BOTH gates are open. No tokens, no account, no outside network:
//
//   TEST_CONCURRENCY=1 RUN_FUSE_LIFECYCLE=1 RUN_REAL_CLAUDE=1 \
//     node tests/run.mjs tests/fuse-worker-shell.real.test.mjs
//
// Each arm asserts the tool result the CLI sent back (the command's own output,
// not an error) AND the provider's exec log, so an answer from the wrong
// machine's shell cannot pass.
//
// The dependency preflight, the server, the mirror source and the residue check
// live in ./fuseGateCase.mjs. The two systems here are this file's own: the
// harness's wide project has no tree on the host, and this provider runs
// commands on the host, so a command could not start there.

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { mkdtemp } from './tmpRegistry.mjs';
import { seedRepo } from './remoteSystem.mjs';
import { adoptProject } from '../src/projects.ts';
import { addSystem } from '../src/appSettings.ts';
import { ENABLED, HERE, setupFuseGate, spawnWorker, snapshot, assertNoResidue } from './fuseGateCase.mjs';

const RUN = ENABLED && process.env.RUN_REAL_CLAUDE === '1';
const FIXTURE = path.join(HERE, 'fixtures', 'mirrorFixtureProvider.mjs');

// The arithmetic is the shell's to do: a result carrying the sum was produced by
// a shell that ran the command, never by an echo of the command text.
const COMMAND = 'echo "cc-shell-$((40+2))"';
const OUTPUT = 'cc-shell-42';

// A path the CLI looks for a zsh at, and this host has none.
const ZSH = ['/bin/zsh', '/usr/bin/zsh', '/usr/local/bin/zsh', '/opt/homebrew/bin/zsh'].find(p => !existsSync(p));

let instances, box, runRoot, fakeRemote, apiServer;
const execLogs = {};
const toolResults = [];

// ── the environment the CLI inherits ─────────────────────────────────────────
//
// Scrubbed as well as set: an operator's SHELL steers the CLI's search, and a
// session running this suite exports its own CLAUDE_CODE_* identity.
const savedEnv = new Map();
const setEnv = (k, v) => {
  if (!savedEnv.has(k)) savedEnv.set(k, process.env[k]);
  if (v === undefined) delete process.env[k]; else process.env[k] = v;
};

// ── the Messages API stand-in ────────────────────────────────────────────────

function answer(body) {
  const blocks = (body.messages ?? []).flatMap(m => (Array.isArray(m.content) ? m.content : []));
  const results = blocks.filter(b => b.type === 'tool_result');
  if (results.length > 0) { toolResults.push(...results); return { type: 'text', text: 'done' }; }
  if ((body.tools ?? []).some(tool => tool.name === 'Bash'))
    return { type: 'tool_use', id: 'toolu_ccshell', name: 'Bash', input: { command: COMMAND, description: 'probe' } };
  return { type: 'text', text: 'ok' };
}

function streamMessage(res, model, block) {
  const tool = block.type === 'tool_use';
  const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const events = [
    { type: 'message_start', message: { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model,
      content: [], stop_reason: null, stop_sequence: null, usage } },
    { type: 'content_block_start', index: 0, content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: tool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
      : { type: 'text_delta', text: block.text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
}

async function startApi() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'POST' && new URL(req.url, 'http://x').pathname === '/v1/messages') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        streamMessage(res, body.model, answer(body));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not served here' } }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return server;
}

// ── fixtures ─────────────────────────────────────────────────────────────────

// A project on its own system, whose tree is on the host (where the provider
// runs commands) and in the mirror source (where the CLI's files come from).
async function seedProject(name, ...flags) {
  const tree = path.join(box, name);
  await seedRepo(tree);
  await seedRepo(path.join(fakeRemote, tree));
  execLogs[name] = path.join(box, `${name}.execs.log`);
  await addSystem({ id: name, label: name, launch: ['node', FIXTURE, '--exec-log', execLogs[name], ...flags] });
  assert.equal((await adoptProject(name, tree, { system: name })).ok, true);
}

// The remote's own shells, present for one arm. Executable, and not a shell: if
// anything ever ran one, the arm would fail rather than pass by luck.
async function withRemoteShells(fn) {
  const files = ['/bin/bash', '/usr/bin/bash', ZSH].map(p => path.join(fakeRemote, p));
  for (const f of files) {
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, '#!/bin/false\n', { mode: 0o755 });
  }
  try { return await fn(); } finally { for (const f of files) await fs.rm(f, { force: true }); }
}

// One worker, one turn, one Bash call. `label` names the arm in the residue line.
async function assertBashReachesSystem(project, label) {
  const before = snapshot(runRoot);
  toolResults.length = 0;
  let inst;
  try {
    inst = await spawnWorker('chroot', project);
    assert.ok(toolResults.length > 0, 'the CLI never answered the Bash call, so the arm measured nothing');
    const text = JSON.stringify(toolResults[0].content);
    assert.ok(text.includes(OUTPUT), `the Bash call did not run the command: ${text}`);
    assert.notEqual(toolResults[0].is_error, true, text);
    const execs = (await fs.readFile(execLogs[project], 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.ok(execs.some(argv => argv.length === 1 && argv[0].includes(COMMAND)),
      `the command never reached the system: ${JSON.stringify(execs)}`);
  } finally {
    if (inst) await instances.remove(inst.id);
    await fs.rm(execLogs[project], { force: true });
  }
  assertNoResidue(before, runRoot, null, label);
}

describe('the real claude CLI runs Bash in a remote-backed worker', { skip: !RUN }, () => {
  setupFuseGate('worker-shell', async (c) => {
    ({ instances, box, runRoot, fakeRemote } = c);
    assert.ok(ZSH, 'this host has a zsh everywhere the CLI looks, so arms C and D cannot be built');
    for (const p of ['/bin/bash', '/usr/bin/bash', ZSH])
      assert.equal(existsSync(path.join(fakeRemote, p)), false, `the mirror source already has ${p}, so arm B is vacuous`);

    apiServer = await startApi();
    for (const k of Object.keys(process.env))
      if (/^(CLAUDE_CODE_|ANTHROPIC_|CLAUDECODE$|SHELL$)/.test(k)) setEnv(k, undefined);
    const home = await fs.realpath(await mkdtemp('cc-shell-home-'));
    setEnv('HOME', home);
    setEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'));
    await fs.mkdir(process.env.CLAUDE_CONFIG_DIR);
    setEnv('ANTHROPIC_BASE_URL', `http://127.0.0.1:${apiServer.address().port}`);
    setEnv('ANTHROPIC_API_KEY', 'sk-probe-dummy');
    for (const k of ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_TELEMETRY', 'DISABLE_AUTOUPDATER', 'DISABLE_ERROR_REPORTING'])
      setEnv(k, '1');
    // The harness boots on the fake CLI; the variable is read at each spawn, and
    // the harness's own close restores it.
    delete process.env.CLAUDE_BIN;

    await seedProject('narrow');
    await seedProject('wide', '--advertise-mirror', '/');
  });

  after(async () => {
    for (const [k, v] of savedEnv) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    if (apiServer) { apiServer.closeAllConnections(); await new Promise(r => apiServer.close(r)); }
  });

  // INVARIANT: with no mirror advertised, /bin and /usr/bin are nobody's but the
  // pins', and the CLI still finds a shell.
  test('A — no mirror advertised', async () => {
    await assertBashReachesSystem('narrow', 'shell-A');
  });

  // INVARIANT: a wide mirror of a remote that has no shell does not take the
  // host's away.
  test('B — mirror /, and the remote has no shell', async () => {
    await assertBashReachesSystem('wide', 'shell-B');
  });

  // INVARIANT: the remote's shells are never the ones chosen. The CLI prefers a
  // zsh it can see, and starting this one's path on a host without it fails
  // every command with no explanation.
  test('C — mirror /, and the remote has a zsh the host lacks', async () => {
    await withRemoteShells(() => assertBashReachesSystem('wide', 'shell-C'));
  });

  // INVARIANT: cc's choice outranks the user's own CLAUDE_CODE_SHELL, from cc's
  // environment and from the project's settings alike.
  test('D — C, with CLAUDE_CODE_SHELL naming that zsh in cc’s env and in the project’s settings', async () => {
    const trees = [path.join(box, 'wide'), path.join(fakeRemote, box, 'wide')];
    const prev = process.env.CLAUDE_CODE_SHELL;
    process.env.CLAUDE_CODE_SHELL = ZSH;
    try {
      for (const tree of trees) {
        await fs.mkdir(path.join(tree, '.claude'), { recursive: true });
        await fs.writeFile(path.join(tree, '.claude', 'settings.local.json'),
          JSON.stringify({ env: { CLAUDE_CODE_SHELL: ZSH } }));
      }
      await withRemoteShells(() => assertBashReachesSystem('wide', 'shell-D'));
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_SHELL; else process.env.CLAUDE_CODE_SHELL = prev;
      for (const tree of trees) await fs.rm(path.join(tree, '.claude'), { recursive: true, force: true });
    }
  });
});
