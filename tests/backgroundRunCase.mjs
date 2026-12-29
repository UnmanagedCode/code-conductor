// Shared by the background run_code tests: starting a run whose program waits
// for the test, one with no program behind it, and reading the wakes that report one.

import assert from 'node:assert/strict';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { mkdtemp } from './tmpRegistry.mjs';
import { runCodeRest } from './codeModeClient.mjs';
import { waitFor } from './poll.mjs';
import { WAKE_CALLBACK_MARKER, parseWakeCallback } from '../shared/wakeCallback.ts';

// A gate the program waits on and the test opens. `block` is program source.
export async function gate() {
  const file = path.join(await mkdtemp('cc-bgrun-'), 'go');
  return {
    block: `const { existsSync: __e } = await import('node:fs'); while (!__e(${JSON.stringify(file)})) await new Promise(r => setTimeout(r, 10));`,
    open: () => fs.writeFile(file, ''),
  };
}

// A run with no process, which ends when the test says so or when it is aborted.
export function heldRun(instances, inst, title = 'A long job') {
  let finish;
  const report = (result) => ({ meta: { exitCode: 0 }, result, logs: '' });
  const { runId } = instances.backgroundRuns.start({
    inst, title, timeoutMs: 60_000,
    execute: ({ signal }) => new Promise((resolve) => {
      finish = resolve;
      signal.addEventListener('abort', () => resolve(report(null)), { once: true });
    }),
  });
  return { runId, end: (result = 'over') => finish(report(result)) };
}

// A program that records pids for the test: its own, and one child in its
// group. With `ignoreTerm` only SIGKILL ends the program itself.
export async function pidProgram({ ignoreTerm = false } = {}) {
  const file = path.join(await mkdtemp('cc-bgrun-pid-'), 'pids');
  return {
    code: `
      const { spawn } = await import('node:child_process');
      const { writeFileSync, renameSync } = await import('node:fs');
      ${ignoreTerm ? "process.on('SIGTERM', () => {});" : ''}
      const c = spawn('sleep', ['120'], { stdio: 'ignore' });
      writeFileSync(${JSON.stringify(`${file}.tmp`)}, JSON.stringify([process.pid, c.pid]));
      renameSync(${JSON.stringify(`${file}.tmp`)}, ${JSON.stringify(file)});
      console.log('started');
      setInterval(() => {}, 1e6); await new Promise(() => {});`,
    pids: async () => JSON.parse(await waitFor(() => fs.readFile(file, 'utf8').catch(() => null))),
  };
}

export async function startRun(srv, sid, code, extra = {}) {
  const { status, body } = await runCodeRest(srv, sid, code, { background: true, ...extra });
  assert.equal(status, 200, JSON.stringify(body));
  assert.match(body.runId ?? '', /^run-[0-9a-f]{8}$/, JSON.stringify(body));
  return body;
}

export async function callTool(srv, sid, name, args) {
  const res = await fetch(`${srv.baseUrl}/mcp/${encodeURIComponent(sid)}/tools/${name}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args),
  });
  return { status: res.status, body: await res.json() };
}

// A wake text about `runId`: its summary, metadata, result and logs.
export function parseRunWake(text) {
  const { summary, body } = parseWakeCallback(text);
  const m = /^(.*)\n\n--- result ---\n([\s\S]*)\n\n--- logs ---\n([\s\S]*)$/.exec(body);
  assert.ok(m, `not a run report: ${body}`);
  return { summary, meta: JSON.parse(m[1]), result: m[2], logs: m[3] };
}

export const isRunWake = (text, runId) => typeof text === 'string' && text.startsWith(WAKE_CALLBACK_MARKER) && text.includes(runId);

export const wakesOf = (inst, runId) => inst.ringSnapshot()
  .filter(ev => ev.kind === 'user_echo' && isRunWake(ev.text, runId)).map(ev => ev.text);
