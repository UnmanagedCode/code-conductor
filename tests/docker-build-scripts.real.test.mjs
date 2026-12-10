// The Dockerfile's build-scripts stages under a real `docker build`. Skipped by
// default — opt in with `RUN_DOCKER_BUILD_SCRIPTS=1`, which needs a working
// docker daemon and network (apt, npm):
//
//   RUN_DOCKER_BUILD_SCRIPTS=1 CC_DOCKER='sudo -n docker' CC_TEST_FILE_KILL_MS=900000 CC_TEST_RUN_CAP_MS=1200000 \
//     node tests/run.mjs tests/docker-build-scripts.real.test.mjs
//
// Plain `docker build` only — never compose, never make — so the deployment's
// own image tag is never written. Every image is a throwaway
// `cc-build-scripts-proof-<pid>-<case>` tag, removed afterwards, built from a
// temp copy of the docker/ files the Dockerfile needs (the client streams the
// context; no bind mount). The helper below refuses any argument naming the
// live image or container. The harness's 90 s per-file watchdog is shorter
// than the first (uncached) build: run it with the two limits above.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync } from './tmpRegistry.mjs';

const ENABLED = process.env.RUN_DOCKER_BUILD_SCRIPTS === '1';
const DOCKER = (process.env.CC_DOCKER ?? 'docker').split(/\s+/);
const DOCKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'docker');
const CONTEXT_FILES = ['Dockerfile', 'setup-user.sh', 'entrypoint.sh', 'apply-build-scripts.sh', '.dockerignore'];
const PREFIX = `cc-build-scripts-proof-${process.pid}`;
const tags = new Set();

function guard(args) {
  for (const a of args) {
    if (a === 'code-conductor' || a === 'code-conductor:local') throw new Error(`refusing to address the live deployment (${a})`);
  }
  return args;
}

// docker <args>, resolving to { code, out } with stdout and stderr combined.
const docker = (args) => new Promise((resolve) => {
  const argv = [...DOCKER, ...guard(args)];
  execFile(argv[0], argv.slice(1), { maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) => {
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: `${stdout}${stderr}` });
  });
});

after(async () => {
  if (tags.size) await docker(['rmi', '-f', ...tags]);
});

// A fresh build context: the Dockerfile's inputs, plus `staged` (name → body)
// under .staged-build-scripts/scripts/ when given — the Makefile's staging.
function context(staged) {
  const dir = mkdtempSync('cc-build-scripts-ctx-');
  for (const f of CONTEXT_FILES) fs.copyFileSync(path.join(DOCKER_DIR, f), path.join(dir, f));
  if (staged) {
    const scripts = path.join(dir, '.staged-build-scripts', 'scripts');
    fs.mkdirSync(scripts, { recursive: true });
    for (const [name, body] of Object.entries(staged)) fs.writeFileSync(path.join(scripts, name), body);
  }
  return dir;
}

// Builds `ctx` into the case's tag with compose.yaml's build args.
async function build(name, ctx, buildScripts) {
  const tag = `${PREFIX}-${name}`;
  tags.add(tag);
  const args = ['build', '--force-rm', '-t', tag, '-f', path.join(ctx, 'Dockerfile'),
    '--build-arg', 'USER_NAME=node', '--build-arg', 'USER_UID=1000', '--build-arg', 'USER_GID=1000',
    '--build-arg', `BUILD_SCRIPTS=${buildScripts}`, ctx];
  const r = await docker(args);
  fs.rmSync(ctx, { recursive: true, force: true });
  return { ...r, tag };
}
const imageId = async (tag) => (await docker(['image', 'inspect', '--format', '{{.Id}}', tag])).out.trim();
const runIn = async (tag, script) => docker(['run', '--rm', '--entrypoint', 'sh', tag, '-c', script]);

// node:test's per-test deadline (tests/run.mjs passes 60 s) is shorter than an
// uncached build; every test here carries this one.
const TIMEOUT = 900_000;

const PROOF_SCRIPT = (label) => `#!/bin/sh\necho "${label} $CC_USER $CC_UID $CC_GID $CC_USER_HOME" >> /cc-proof\n`;

test('docker build: the build-scripts stages', { skip: !ENABLED && 'set RUN_DOCKER_BUILD_SCRIPTS=1', timeout: TIMEOUT }, async (t) => {
  const buildx = await docker(['buildx', 'version']);
  t.diagnostic(buildx.code === 0 ? `builder: BuildKit (${buildx.out.trim()})` : 'builder: classic (no buildx plugin)');

  // Invariant: with BUILD_SCRIPTS=0 the image is the tooling image whether or
  // not a staging dir exists or holds scripts — the unselected stage never
  // reaches it, and a missing staging dir is not an error.
  await t.test('BUILD_SCRIPTS=0: same image with no staging dir and with staged scripts', { timeout: TIMEOUT }, async () => {
    const bare = await build('a-bare', context(null), 0);
    assert.equal(bare.code, 0, bare.out);
    const staged = await build('a-staged', context({ '10-marker.sh': '#!/bin/sh\ntouch /cc-marker\n' }), 0);
    assert.equal(staged.code, 0, staged.out);
    assert.equal(await imageId(staged.tag), await imageId(bare.tag));
  });

  // Invariant: with BUILD_SCRIPTS=0 a stale staging dir holding a package and
  // a failing script applies nothing — the classic builder builds the
  // unselected stage, whose RUN is then a no-op — and the image is the same.
  await t.test('BUILD_SCRIPTS=0: a staged failing script neither runs nor fails the build', { timeout: TIMEOUT }, async () => {
    const r = await build('e', context({ 'packages.txt': 'tree\n', '10-fail.sh': '#!/bin/sh\nexit 3\n' }), 0);
    assert.equal(r.code, 0, r.out);
    // Only the apply script prints these; the builder's echoed step headers never do.
    assert.doesNotMatch(r.out, /build-scripts: running|FATAL \(build-scripts\)/);
    assert.equal(await imageId(r.tag), await imageId(`${PREFIX}-a-bare`));
  });

  // Invariant: BUILD_SCRIPTS=1 installs packages.txt and runs the scripts in
  // order, each with the account env.
  await t.test('BUILD_SCRIPTS=1: packages installed, scripts run in order with the account env', { timeout: TIMEOUT }, async () => {
    const r = await build('b', context({ 'packages.txt': 'tree\n', '20-second.sh': PROOF_SCRIPT('second'), '10-first.sh': PROOF_SCRIPT('first') }), 1);
    assert.equal(r.code, 0, r.out);
    const run = await runIn(r.tag, 'cat /cc-proof; command -v tree');
    assert.equal(run.code, 0, run.out);
    assert.deepEqual(run.out.trim().split('\n'), ['first node 1000 1000 /home/node', 'second node 1000 1000 /home/node', '/usr/bin/tree']);
  });

  // Invariant: a failing script fails the build, naming the script and its code.
  await t.test('a failing script fails the build, naming itself', { timeout: TIMEOUT }, async () => {
    const r = await build('c', context({ '10-ok.sh': '#!/bin/sh\ntrue\n', '20-fail.sh': '#!/bin/sh\nexit 3\n' }), 1);
    assert.notEqual(r.code, 0);
    assert.match(r.out, /20-fail\.sh exited 3/);
  });

  // Invariant: editing a staged script rebuilds the step — the new output is
  // in the image, not a cached layer's.
  await t.test('an edited script is re-run on the next build', { timeout: TIMEOUT }, async () => {
    const r = await build('d', context({ 'packages.txt': 'tree\n', '10-first.sh': PROOF_SCRIPT('edited'), '20-second.sh': PROOF_SCRIPT('second') }), 1);
    assert.equal(r.code, 0, r.out);
    const run = await runIn(r.tag, 'cat /cc-proof');
    assert.equal(run.code, 0, run.out);
    assert.deepEqual(run.out.trim().split('\n'), ['edited node 1000 1000 /home/node', 'second node 1000 1000 /home/node']);
  });
});
