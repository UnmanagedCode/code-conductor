// `agentName` on the live rows of list_sessions / describe_session, against real
// processes and a temp CLI config dir.

import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, api, waitFor, instForSession, seedSessionJsonl } from './helpers.mjs';
import { rpc } from './mcpClient.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { procStatSync } from '../src/systems/fuse/driver.ts';
import { localPlace } from '../src/projects.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO = path.join(__dirname, 'fixtures', 'scenario-renew.json');
const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.mjs');
// The session_id the `/clear` turn emits in scenario-renew.json.
const NEW_SID = 'c0000000-0000-4000-8000-000000000001';

describe('agentName on live rows', { skip: !procStatSync(process.pid) && 'no /proc/<pid>/stat' }, () => {
  let ctx, configDir, registryDir, prevConfigDir;
  before(() => { prevConfigDir = process.env.CLAUDE_CONFIG_DIR; });
  beforeEach(async () => {
    configDir = await mkdtemp('cli-cfg-');
    registryDir = path.join(configDir, 'sessions');
    await fsp.mkdir(registryDir);
    process.env.CLAUDE_CONFIG_DIR = configDir;
    ctx = await bootServer({ scenarioPath: SCENARIO, realProcess: true });
    await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'p' });
  });
  afterEach(async () => { await ctx.close(); });
  after(() => {
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
  });

  async function call(name, args, { format = 'json', caller = null } = {}) {
    const { body } = await rpc(ctx.baseUrl, 'tools/call', { name, arguments: args }, { format, caller });
    assert.ok(body?.result && !body.result.isError, `${name} failed: ${JSON.stringify(body)}`);
    return format === 'json' ? body.result.structuredContent : body.result.content[0].text;
  }
  async function spawn() {
    const res = await api(ctx.baseUrl, 'POST', '/api/instances', { project: 'p', mode: 'bypassPermissions' });
    assert.equal(res.status, 201);
    await waitFor(() => instForSession(ctx.instances, res.body.sessionId)?.status === 'idle');
    return instForSession(ctx.instances, res.body.sessionId);
  }
  async function writeEntry(pid, sessionId, name) {
    await fsp.writeFile(path.join(registryDir, `${pid}.json`), JSON.stringify({
      pid, procStart: procStatSync(pid).starttime, sessionId, name, messagingSocketPath: `/s/${pid}.sock`,
    }));
  }
  const liveRows = async () => (await call('list_sessions', {})).groups.flatMap(g => g.live);
  const listedName = async (sid) => (await liveRows()).find(r => r.sessionId === sid).agentName;
  const describedName = async (sid) => (await call('describe_session', { sessionId: sid })).live.agentName;
  const bothTexts = async (sid) => [
    await call('list_sessions', {}, { format: 'text' }),
    await call('describe_session', { sessionId: sid }, { format: 'text' }),
  ];

  test('both tools report the same name, in JSON and in text', async () => {
    const inst = await spawn();
    await writeEntry(inst.pid, inst.backingSessionId, 'conduct-06');
    assert.equal(await listedName(inst.sessionId), 'conduct-06');
    assert.equal(await describedName(inst.sessionId), 'conduct-06');
    for (const out of await bothTexts(inst.sessionId)) assert.match(out, /^\s*agentName conduct-06$/m);
  });

  test('a rotated session is matched on its new backing id, under the same handle', async () => {
    const inst = await spawn();
    const sid = inst.sessionId;
    const firstBacking = inst.backingSessionId;
    await call('renew_session', { summary: 'rotate' }, { caller: sid });
    await call('send_prompt', { sessionId: sid, text: 'go' });
    await waitFor(() => inst.backingSessionId === NEW_SID && inst.status === 'idle');
    assert.equal(inst.sessionId, sid);

    await writeEntry(inst.pid, firstBacking, 'conduct-old');
    assert.equal(await listedName(sid), null);
    assert.equal(await describedName(sid), null);
    await writeEntry(inst.pid, NEW_SID, 'conduct-new');
    assert.equal(await listedName(sid), 'conduct-new');
    assert.equal(await describedName(sid), 'conduct-new');

    for (const out of await bothTexts(sid)) {
      assert.ok(!out.includes(NEW_SID) && !out.includes(firstBacking), `a backing id leaked:\n${out}`);
    }
  });

  test('a wrapped CLI is found from the wrapper child\'s file', async () => {
    const dir = await mkdtemp('cli-wrap-');
    const script = path.join(dir, 'wrapper.mjs');
    const pidFile = path.join(dir, 'child.pid');
    await fsp.writeFile(script, `
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      const child = spawn(process.execPath, [${JSON.stringify(FAKE_CLAUDE)}, ...process.argv.slice(2)], { stdio: 'inherit' });
      writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      process.on('SIGTERM', () => child.kill('SIGTERM'));
      child.on('exit', (code) => process.exit(code ?? 1));
    `);
    process.env.CLAUDE_BIN = `${process.execPath} ${script}`;
    const inst = await spawn();
    const childPid = await waitFor(async () => Number(await fsp.readFile(pidFile, 'utf8').catch(() => 0)));
    assert.notEqual(childPid, inst.pid, 'premise: the CLI is not cc\'s direct child');
    await writeEntry(childPid, inst.backingSessionId, 'conduct-wrapped');
    assert.equal(await listedName(inst.sessionId), 'conduct-wrapped');
    assert.equal(await describedName(inst.sessionId), 'conduct-wrapped');
  });

  test('list_sessions lists the registry directory once for all its rows', async (t) => {
    const a = await spawn();
    const b = await spawn();
    await writeEntry(a.pid, a.backingSessionId, 'conduct-a');
    await writeEntry(b.pid, b.backingSessionId, 'conduct-b');
    const list = fsp.readdir;
    const listed = [];
    t.mock.method(fsp, 'readdir', (p, ...args) => { listed.push(String(p)); return list(p, ...args); });
    const rows = await liveRows();
    assert.deepEqual(rows.map(r => r.agentName).sort(), ['conduct-a', 'conduct-b']);
    assert.equal(listed.filter(p => p === registryDir).length, 1);
  });

  test('a corrupt file or a missing directory gives null and a successful result', async () => {
    const inst = await spawn();
    await fsp.writeFile(path.join(registryDir, `${inst.pid}.json`), '{');
    assert.equal(await listedName(inst.sessionId), null);
    assert.equal(await describedName(inst.sessionId), null);
    await fsp.rm(registryDir, { recursive: true });
    assert.equal(await listedName(inst.sessionId), null);
    assert.equal(await describedName(inst.sessionId), null);
  });

  test('no other row carries the key: spawn_instance, REST, a retired describe', async () => {
    const inst = await spawn();
    const { sessionId, backingSessionId, cwd, pid } = inst;
    await writeEntry(pid, backingSessionId, 'conduct-06');

    const spawned = await call('spawn_instance', { project: 'p' });
    assert.ok(spawned.sessionId, 'premise: a worker was spawned');
    assert.ok(!JSON.stringify(spawned).includes('agentName'));

    const rest = await api(ctx.baseUrl, 'GET', '/api/instances');
    const row = rest.body.find(r => r.sessionId === sessionId);
    assert.ok(row, 'premise: the REST row exists');
    assert.ok(!('agentName' in row));

    await seedSessionJsonl(localPlace(cwd), backingSessionId);
    await call('kill_instance', { sessionId });
    await waitFor(() => !instForSession(ctx.instances, sessionId));
    const view = await call('describe_session', { sessionId });
    assert.ok(view.retired, 'premise: the session is retired');
    assert.ok(!('agentName' in view.retired) && !('live' in view));
  });
});
