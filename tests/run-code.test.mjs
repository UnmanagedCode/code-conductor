// run_code end to end (src/codeMode/): a program runs in a child process as the
// calling session and its calls go through the same gate as direct ones.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { api, waitFor } from './helpers.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { bootWithSession, spawnIdle, runCodeRest, runCodeText, pidAlive } from './codeModeClient.mjs';
import { RUN_RESULT_CAP, RUN_LOGS_CAP } from '../src/codeMode/limits.ts';
import { LocalSystem } from '../src/systems/localSystem.ts';
import { localSystem } from '../src/systems/registry.ts';

let srv, inst, sid, planSid;

before(async () => {
  ({ srv, inst, sid } = await bootWithSession());
  planSid = (await spawnIdle(srv, 'rc-proj', 'plan')).sessionId;
});
after(async () => { await srv?.close(); });

const run = (code, extra) => runCodeRest(srv, sid, code, extra);

test('a program returns the same count a direct call does, in one call', async () => {
  const direct = await (await fetch(`${srv.baseUrl}/mcp/${sid}/tools/list_projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
  const { status, body } = await run('return (await cc.list_projects()).projects.length');
  assert.equal(status, 200);
  assert.equal(body.error, undefined);
  assert.equal(body.exitCode, 0);
  assert.equal(body.result, String(direct.projects.length));
});

test('the working directory is the session\'s, and logs stay apart from the result', async () => {
  const { body } = await run("console.log('hello'); console.error('oops'); return process.cwd()");
  assert.equal(body.result, await fs.realpath(inst.cwd));
  assert.match(body.logs, /hello/);
  assert.match(body.logs, /oops/);
  assert.doesNotMatch(body.result, /hello/);
});

test('a program that returns nothing has a null result', async () => {
  const { body } = await run('await cc.list_projects();');
  assert.equal(body.result, null);
  assert.equal(body.error, undefined);
  assert.equal(body.exitCode, 0);
});

test('a tool refusal throws a ConductorError (status 200) and the tool call itself is not an error', async () => {
  const { status, body } = await run("await cc.describe_playbook({ id: 'no-such-playbook' });");
  assert.equal(status, 200);
  assert.notEqual(body.ok, false, 'run_code itself answered');
  assert.notEqual(body.exitCode, 0);
  assert.equal(body.error.name, 'ConductorError');
  assert.equal(body.error.code, 'PLAYBOOK_UNKNOWN');
  assert.equal(body.error.status, 200);
  assert.equal(body.result, null);
});

test('a refusal a program catches does not fail the run', async () => {
  const { body } = await run(`try { await cc.describe_playbook({ id: 'nope' }); } catch (e) { return [e.code, e.status]; }`);
  assert.deepEqual(JSON.parse(body.result), ['PLAYBOOK_UNKNOWN', 200]);
  assert.equal(body.exitCode, 0);
});

test('a malformed call is a fault (status 400) the program can catch', async () => {
  const { body } = await run(`try { await cc.call('list_projects', { bogus: 1 }); } catch (e) { return [e.code, e.status]; }`);
  assert.deepEqual(JSON.parse(body.result), ['ARGS_INVALID', 400]);
});

test('a non-serializable return is the run\'s TypeError, not a crash', async () => {
  const { body } = await run('return 1n;');
  assert.equal(body.error.name, 'TypeError');
  assert.equal(body.result, null);
});

test('a SyntaxError in the program is reported as the run\'s error', async () => {
  const { body } = await run('return (;');
  assert.equal(body.error.name, 'SyntaxError');
  assert.notEqual(body.exitCode, 0);
});

test('an uncaught rejection after the function returned still reports one result', async () => {
  const { body } = await run('Promise.reject(new Error("late")); await new Promise(r => setTimeout(r, 50)); return 1;');
  assert.equal(body.error.name, 'Error', 'the rejection is the delivered outcome, not NoResult');
  assert.equal(body.error.message, 'late');
  assert.equal(body.result, null);
  assert.equal(body.exitCode, 1, 'the exit code follows the delivered rejection');
});

// Invariant: a promise a program passes where a function belongs costs it the
// TypeError and nothing more, however many there are and wherever they stand.
test('a promise refused by cc.parallel or cc.pipeline does not end the program when it rejects later', async () => {
  const { body } = await run(`
    const rejects = [];
    const late = () => new Promise((_, reject) => { rejects.push(() => reject(new Error('late ' + rejects.length))); });
    const fn = () => 1;
    const calls = [
      () => cc.parallel([fn, late(), late()]),
      () => cc.parallel(late()),
      () => cc.pipeline([1], fn, late(), late()),
      () => cc.pipeline([1], [late()]),
      () => cc.pipeline([late(), late()]),
    ];
    const caught = [];
    for (const call of calls) { try { await call(); } catch (e) { caught.push(e.name); } }
    for (const reject of rejects) {
      reject();
      await new Promise((r) => setImmediate(r));
    }
    return [caught, rejects.length];
  `);
  assert.equal(body.error, undefined, JSON.stringify(body.error));
  assert.deepEqual(JSON.parse(body.result), [Array(5).fill('TypeError'), 8]);
});

test('a rejection whose result is still being sent when the function returns is the one result', async () => {
  const { body } = await run(`
    const realFetch = globalThis.fetch;
    let sending;
    const sendStarted = new Promise(r => { sending = r; });
    globalThis.fetch = async (u, init) => {
      if (String(u).endsWith('/run-result')) { console.log('held'); sending(); await new Promise(r => setTimeout(r, 200)); }
      return realFetch(u, init);
    };
    Promise.reject(new Error('late'));
    await sendStarted;
    return 1;
  `);
  assert.equal(body.error?.name, 'Error', JSON.stringify(body));
  assert.equal(body.error.message, 'late');
  assert.equal(body.result, null);
  assert.equal(body.exitCode, 1, 'the exit code follows the delivered rejection');
  assert.equal((body.logs.match(/held/g) ?? []).length, 1, 'exactly one send, and it went through the hold');
});

test('a rejection while the returned value is being sent does not cut the send off', async () => {
  const { body } = await run(`
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (u, init) => {
      if (String(u).endsWith('/run-result')) {
        console.log('held');
        Promise.reject(new Error('after return'));
        await new Promise(r => setTimeout(r, 200));
      }
      return realFetch(u, init);
    };
    return 'kept';
  `);
  assert.equal(body.error, undefined, JSON.stringify(body));
  assert.equal(body.result, 'kept');
  assert.equal(body.exitCode, 0, 'the exit code follows the delivered value');
  assert.equal((body.logs.match(/held/g) ?? []).length, 1, 'exactly one send, and it went through the hold');
});

test('an oversize return is cut with a marker, truncated, and its full length', async () => {
  const { body } = await run(`return 'x'.repeat(${RUN_RESULT_CAP * 2})`);
  assert.equal(body.truncated, true);
  assert.equal(body.resultChars, RUN_RESULT_CAP * 2);
  assert.match(body.result, /… \[result cut at \d+ of \d+ chars — return less\]$/);
  assert.equal(body.exitCode, 0);
});

test('oversize logs are head-capped and flagged, and the result survives them', async () => {
  const { body } = await run(`console.log('y'.repeat(${RUN_LOGS_CAP * 3})); return 'kept'`);
  assert.equal(body.logsTruncated, true);
  assert.ok(Buffer.byteLength(body.logs) <= RUN_LOGS_CAP);
  assert.equal(body.result, 'kept');
});

test('the text view is a metadata block, then the result raw, then the logs raw', async () => {
  const result = await runCodeText(srv, sid, "console.log('L'); return { a: 'b' }");
  const [meta, res, logs] = result.content.map(c => c.text);
  const m = JSON.parse(meta);
  assert.equal(m.exitCode, 0);
  assert.equal(m.timedOut, false);
  assert.equal(m.resultKind, 'json');
  assert.equal(m.result, undefined);
  assert.equal(m.logs, undefined);
  assert.equal(res, '{"a":"b"}');
  assert.equal(logs.trim(), 'L');
});

// Pins: the agent view and the JSON view both carry the raw string.
test('a returned string is content[1] verbatim, and resultKind says text', async () => {
  const s = 'a "b"\nc\\d — é 😀';
  const code = `return ${JSON.stringify(s)}`;
  const result = await runCodeText(srv, sid, code);
  const [meta, res] = result.content.map(c => c.text);
  const m = JSON.parse(meta);
  assert.equal(res, s);
  assert.equal(m.resultKind, 'text');
  assert.equal(m.resultChars, undefined);
  const { body } = await run(code);
  assert.equal(body.result, s);
  assert.equal(body.resultKind, 'text');
});

// Pins: an empty-string return and no return differ only in resultKind.
test('an empty-string return differs from no return only in resultKind', async () => {
  const empty = await runCodeText(srv, sid, "return ''");
  assert.equal(empty.content[1].text, '');
  assert.equal(JSON.parse(empty.content[0].text).resultKind, 'text');
  const none = await runCodeText(srv, sid, 'await cc.list_projects();');
  assert.equal(none.content[1].text, '');
  assert.ok(!('resultKind' in JSON.parse(none.content[0].text)));
});

// Pins: the cap and resultChars measure the raw text shown.
test('a raw-text result over the cap is cut on its raw length', async () => {
  const result = await runCodeText(srv, sid, `return 'é'.repeat(${RUN_RESULT_CAP * 2})`);
  const [meta, res] = result.content.map(c => c.text);
  const m = JSON.parse(meta);
  assert.equal(m.truncated, true);
  assert.equal(m.resultChars, RUN_RESULT_CAP * 2);
  assert.equal(m.resultKind, 'text');
  assert.ok(res.startsWith('éé'));
  assert.ok(res.length <= RUN_RESULT_CAP + 120);
  assert.match(res, /… \[result cut at \d+ of \d+ chars — return less\]$/);
});

test('an unknown literal tool refuses the whole program and nothing ran', async () => {
  const before = (await api(srv.baseUrl, 'GET', '/api/workspaces')).body;
  const { status, body } = await run("await cc.create_workspace({ name: 'side' }); await cc.nope();");
  assert.equal(status, 200);
  assert.equal(body.ok, false);
  assert.equal(body.code, 'TOOL_UNKNOWN');
  assert.equal(body.unknown[0].path, 'cc.nope');
  assert.deepEqual((await api(srv.baseUrl, 'GET', '/api/workspaces')).body, before, 'the workspace was not created');
});

test('a near-miss tool name carries a suggestion', async () => {
  const { body } = await run('await cc.list_projcts();');
  assert.equal(body.code, 'TOOL_UNKNOWN');
  assert.deepEqual(body.unknown[0].suggestions, ['cc.list_projects']);
});

test('a computed unknown name falls through to the runtime TOOL_UNKNOWN (404)', async () => {
  const { body } = await run(`const n = 'nope_' + 1; try { await cc.call(n); } catch (e) { return [e.code, e.status]; }`);
  assert.deepEqual(JSON.parse(body.result), ['TOOL_UNKNOWN', 404]);
});

test('timeout kills the whole process group, reports timedOut with a null exit code, and cc stays responsive', async (t) => {
  const { body } = await run(`
    const { spawn } = await import('node:child_process');
    const c = spawn('sleep', ['30'], { stdio: 'ignore' });
    console.log(JSON.stringify({ pid: process.pid, child: c.pid }));
    while (true) {}
  `, { timeoutMs: 2000 });
  assert.equal(body.timedOut, true);
  assert.equal(body.exitCode, null);
  assert.equal(body.error, undefined, 'a timeout is not NoResult');
  assert.ok('result' in body);
  assert.equal(body.result, null);
  const { pid, child } = JSON.parse(body.logs.trim().split('\n')[0]);
  t.after(() => { try { process.kill(child, 'SIGKILL'); } catch { /* gone */ } });
  await waitFor(() => !pidAlive(pid));
  // A provider without `processGroupSignal` reaches the direct child only
  // (docs/systems-protocol.md §2), so there the grandchild surviving is the contract.
  const sys = localSystem();
  if (sys instanceof LocalSystem || sys.capabilities.processGroupSignal) await waitFor(() => !pidAlive(child));
  else assert.ok(pidAlive(child), 'without group reach the grandchild outlives the timeout');
  const health = await fetch(`${srv.baseUrl}/api/health`);
  assert.equal(health.status, 200);
});

test('the run token is revoked once the run ends', async () => {
  const { body } = await run('return [process.env.CC_RUN_URL, process.env.CC_RUN_TOKEN]');
  const [url, token] = JSON.parse(body.result);
  const res = await fetch(`${url}/tools/list_projects`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cc-run-token': token }, body: '{}' });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, 'RUN_TOKEN_INVALID');
});

test('a description is accepted and does not change the run', async () => {
  const { status, body } = await run('return 6 * 7', { description: 'Multiply six by seven' });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.error, undefined);
  assert.equal(body.result, '42');
});

test('a non-string description is refused ARGS_INVALID as a type error', async () => {
  const { status, body } = await run('return 1', { description: 42 });
  assert.equal(status, 400);
  assert.equal(body.code, 'ARGS_INVALID');
  assert.match(body.reason, /type|string/i);
  assert.doesNotMatch(body.reason, /unexpected argument/);
});

test('run_code inside a program is refused SCRIPT_NESTED', async () => {
  const { body } = await run("await cc.run_code({ code: 'return 1' });");
  assert.equal(body.error.code, 'SCRIPT_NESTED');
  const viaCall = await run("await cc.call('run_code', { code: 'return 1' });");
  assert.equal(viaCall.body.error.code, 'SCRIPT_NESTED');
});

test('a run result delivered twice is refused, and one without a token is refused', async () => {
  const { body } = await run(`
    const post = () => fetch(process.env.CC_RUN_URL + '/run-result', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cc-run-token': process.env.CC_RUN_TOKEN },
      body: JSON.stringify({ result: 'early', resultKind: 'text', resultChars: 5, truncated: false }) });
    const first = await post();
    const second = await post();
    const anon = await fetch(process.env.CC_RUN_URL + '/run-result', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: '{}' });
    console.log(JSON.stringify([first.status, second.status, (await second.json()).code, anon.status]));
    return 'late';
  `);
  assert.equal(body.exitCode, 0, JSON.stringify(body));
  assert.deepEqual(JSON.parse(body.logs.trim().split('\n')[0]), [204, 409, 'RUN_RESULT_DELIVERED', 403]);
  assert.equal(body.result, 'early', 'the first delivery is the result, not the later return');
});

test('a run-result body that is not the outcome shape is refused 400', async () => {
  const { body } = await run(`
    const bodies = [
      { result: 5 },
      { result: 'x', resultChars: 1, truncated: false },
      { result: null, resultKind: 'text', resultChars: 0, truncated: false },
      { result: 'x', resultKind: 'raw', resultChars: 1, truncated: false },
    ];
    const statuses = [];
    for (const b of bodies) {
      const res = await fetch(process.env.CC_RUN_URL + '/run-result', { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-cc-run-token': process.env.CC_RUN_TOKEN },
        body: JSON.stringify(b) });
      statuses.push(res.status);
    }
    return statuses;
  `);
  assert.deepEqual(JSON.parse(body.result), [400, 400, 400, 400]);
});

test('an anonymous caller is refused: run_code runs as a session', async () => {
  const { body } = await runCodeRest(srv, null, 'return 1');
  assert.equal(body.ok, false);
  assert.match(body.reason, /caller identity missing/);
});

test('plan mode: the child can read and call cc but cannot write files or start processes', async () => {
  const dir = await mkdtemp('cc-rc-plan-');
  const target = path.join(dir, 'x.txt');
  const code = `
    const fs = await import('node:fs');
    const out = {};
    try { fs.writeFileSync(${JSON.stringify(target)}, 'no'); out.write = 'allowed'; } catch (e) { out.write = e.code; }
    try { (await import('node:child_process')).execSync('true'); out.exec = 'allowed'; } catch (e) { out.exec = e.code; }
    out.read = fs.readFileSync('/etc/hostname', 'utf8').length > 0 || 'empty';
    out.cc = (await cc.list_projects()).projects.length > 0;
    return out;
  `;
  const { body } = await runCodeRest(srv, planSid, code);
  assert.equal(body.error, undefined, JSON.stringify(body));
  assert.deepEqual(JSON.parse(body.result), { write: 'ERR_ACCESS_DENIED', exec: 'ERR_ACCESS_DENIED', read: true, cc: true });
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
});

test('control: the same write from a bypassPermissions session succeeds', async () => {
  const dir = await mkdtemp('cc-rc-bypass-');
  const target = path.join(dir, 'x.txt');
  const { body } = await run(`(await import('node:fs')).writeFileSync(${JSON.stringify(target)}, 'yes'); return 1`);
  assert.equal(body.error, undefined);
  assert.equal(await fs.readFile(target, 'utf8'), 'yes');
});

test('a program whose event loop empties before it returns is reported NoResult', async () => {
  const { body } = await run('await new Promise(() => {});');
  assert.equal(body.error.name, 'NoResult');
  assert.notEqual(body.exitCode, 0);
  assert.equal(body.timedOut, false);
});

test('a program\'s own oversize outcome posted with the token is re-capped at cc', async () => {
  const { body } = await run(`
    await fetch(process.env.CC_RUN_URL + '/run-result', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cc-run-token': process.env.CC_RUN_TOKEN },
      body: JSON.stringify({ result: 'x'.repeat(100000), resultKind: 'text', resultChars: 1, truncated: false,
        error: { name: 'N'.repeat(5000), message: 'm', code: 'C'.repeat(5000) } }) });
  `);
  assert.equal(body.truncated, true);
  assert.ok(body.result.length <= RUN_RESULT_CAP + 120);
  assert.ok(body.error.name.length <= 200 && body.error.code.length <= 200);
});

test('a run-result body past what the caps allow is refused 413 before it is parsed', async () => {
  const { body } = await run(`
    const res = await fetch(process.env.CC_RUN_URL + '/run-result', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cc-run-token': process.env.CC_RUN_TOKEN },
      body: JSON.stringify({ result: 'x'.repeat(2_000_000), resultKind: 'text', resultChars: 1, truncated: false }) });
    console.log(res.status);
    return 'fallback';
  `);
  assert.equal(body.logs.trim().split('\n')[0], '413');
  assert.equal(body.result, 'fallback', 'the refused body delivered nothing, so the later one is the result');
});

test('a detached grandchild holding the pipes does not hold the call or its token past the run', async (t) => {
  if (!(localSystem() instanceof LocalSystem)) {
    t.skip('a provider reports a command\'s end only when its output streams close, so the grandchild holds the call; '
      + 'run_code is refused for a session on another system, so its program always runs on the in-process runner');
    return;
  }
  const t0 = Date.now();
  const { body } = await run(`
    const { spawn } = await import('node:child_process');
    const c = spawn('sleep', ['30'], { detached: true, stdio: 'inherit' });
    console.log(JSON.stringify({ child: c.pid, url: process.env.CC_RUN_URL, token: process.env.CC_RUN_TOKEN }));
    return 'done';
  `);
  const info = JSON.parse(body.logs.trim().split('\n')[0]);
  t.after(() => { try { process.kill(info.child, 'SIGKILL'); } catch { /* gone */ } });
  assert.ok(Date.now() - t0 < 10_000, 'returned long before the grandchild ended');
  assert.equal(body.result, 'done');
  const res = await fetch(`${info.url}/tools/list_projects`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cc-run-token': info.token }, body: '{}' });
  assert.equal(res.status, 403, 'the token was revoked with the run');
});

test('a timeout bounds the call even when a detached grandchild holds the pipes', async (t) => {
  const t0 = Date.now();
  const { body } = await run(`
    const { spawn } = await import('node:child_process');
    const c = spawn('sleep', ['30'], { detached: true, stdio: 'inherit' });
    console.log(c.pid);
    while (true) {}
  `, { timeoutMs: 1500 });
  t.after(() => { try { process.kill(Number(body.logs.trim().split('\n')[0]), 'SIGKILL'); } catch { /* gone */ } });
  assert.equal(body.timedOut, true);
  assert.ok(Date.now() - t0 < 10_000);
});
