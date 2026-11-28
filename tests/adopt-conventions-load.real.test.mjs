// REAL-CLI PROOF that an adopted repo's conventions actually load. Opt-in:
//   RUN_REAL_CLAUDE=1 node tests/run.mjs tests/adopt-conventions-load.real.test.mjs
// The `claude` binary is pointed at a local capture server (ANTHROPIC_BASE_URL)
// that records each request and answers 400, so nothing reaches the Anthropic
// API and no auth is used. The conventions marker is counted in the FIRST
// /v1/messages request body of a headless `-p` session started from the root of
// an adopted repo, from its worktree and from a worktree derived from that one.
// A doubled import (CLAUDE.md and CLAUDE.local.md both importing) must load once.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { freshProjectsRoot, rmrf } from './helpers.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { adoptProject } from '../src/projects.ts';
import { createWorktree } from '../src/worktrees.ts';

const t = process.env.RUN_REAL_CLAUDE ? test : test.skip.bind(test);
const CLAUDE = process.env.CLAUDE_BIN || 'claude';
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

let home, server, requests, port;
beforeEach(async () => {
  ({ home } = await freshProjectsRoot());
  requests = [];
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'probe' } }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
afterEach(async () => {
  await new Promise(r => server.close(r));
  await rmrf(home);
});

async function makeRepo(dir, files) {
  await fs.mkdir(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  await fs.writeFile(path.join(dir, 'README.md'), '# r\n');
  for (const [f, body] of Object.entries(files)) await fs.writeFile(path.join(dir, f), body);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return fs.realpath(dir);
}

// How many times `marker` occurs in the first /v1/messages request of a
// headless session started in `cwd`.
async function markerCount(cwd, marker) {
  requests.length = 0;
  const cfg = await mkdtemp('cc-adopt-load-cfg-');
  const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    ANTHROPIC_API_KEY: 'sk-probe-dummy', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
    DISABLE_AUTOUPDATER: '1', DISABLE_ERROR_REPORTING: '1' };
  delete env.ANTHROPIC_AUTH_TOKEN;
  const child = spawn(CLAUDE, ['-p', 'hi', '--max-turns', '1'], { cwd, env, stdio: 'ignore' });
  await new Promise((resolve) => {
    const kill = setTimeout(() => child.kill('SIGKILL'), 90_000);
    child.on('exit', () => { clearTimeout(kill); resolve(); });
  });
  const first = requests.find(r => r.method === 'POST' && r.url.startsWith('/v1/messages'));
  assert.ok(first, `no /v1/messages request was captured from ${cwd}`);
  return first.body.split(marker).length - 1;
}

// INVARIANT (criteria 2, 3): the conventions load exactly once in a session at
// the adopted root, in a worktree (CLAUDE.local.md -> the root's CONVENTIONS.md)
// and in a worktree derived from that worktree.
t('adopted repo: conventions load once at the root, in a worktree and in a derived worktree', async () => {
  const repo = await makeRepo(path.join(home, 'adopted'), { 'CLAUDE.md': '# mine\n' });
  const res = await adoptProject('adopted', repo);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.worktreeWiring.status, 'seeded');
  const marker = `CONVMARK-${Date.now().toString(36)}`;
  await fs.appendFile(path.join(repo, 'CONVENTIONS.md'), `\n${marker}\n`);

  const wt = await createWorktree('adopted', { name: 'one' });
  const derived = await createWorktree('adopted', { name: 'two', baseWorktree: wt.worktreeName });

  assert.equal(await markerCount(repo, marker), 1, 'root');
  assert.equal(await markerCount(wt.worktreePath, marker), 1, 'worktree');
  assert.equal(await markerCount(derived.worktreePath, marker), 1, 'derived worktree');
});

// INVARIANT: a doubled import (the tracked CLAUDE.md and CLAUDE.local.md both
// `@CONVENTIONS.md`) is deduplicated by the CLI — no fix needed in cc.
t('a doubled @CONVENTIONS.md import loads the conventions once', async () => {
  const repo = await makeRepo(path.join(home, 'doubled'), { 'CLAUDE.md': '@CONVENTIONS.md\n' });
  const marker = `DOUBLEMARK-${Date.now().toString(36)}`;
  await fs.writeFile(path.join(repo, 'CONVENTIONS.md'), `${marker}\n`);
  await fs.writeFile(path.join(repo, 'CLAUDE.local.md'), '@CONVENTIONS.md\n');
  assert.equal(await markerCount(repo, marker), 1);
});

// INVARIANT: when the tracked CLAUDE.md already imports, the root gets no
// CLAUDE.local.md, and a worktree's checked-out CLAUDE.md imports the SYMLINKED
// CONVENTIONS.md — which the CLI drops (resolves outside the worktree). The
// worktree's conventions then arrive only through the CLAUDE.local.md link to
// the parent's CONVENTIONS.md, and must still load exactly once.
t('a tracked CLAUDE.md that already imports: the worktree still loads the conventions once, via CLAUDE.local.md', async () => {
  const repo = await makeRepo(path.join(home, 'tracked-import'), { 'CLAUDE.md': '@CONVENTIONS.md\n# mine\n' });
  const res = await adoptProject('tracked-import', repo);
  assert.equal(res.ok, true, JSON.stringify(res));
  await assert.rejects(() => fs.stat(path.join(repo, 'CLAUDE.local.md')), 'precondition: the root has no CLAUDE.local.md');
  const marker = `TRACKEDMARK-${Date.now().toString(36)}`;
  await fs.appendFile(path.join(repo, 'CONVENTIONS.md'), `\n${marker}\n`);

  const wt = await createWorktree('tracked-import', { name: 'one' });
  assert.equal((await fs.lstat(path.join(wt.worktreePath, 'CLAUDE.local.md'))).isSymbolicLink(), true, 'precondition: the hook linked it');

  assert.equal(await markerCount(repo, marker), 1, 'root');
  assert.equal(await markerCount(wt.worktreePath, marker), 1, 'worktree');
});
