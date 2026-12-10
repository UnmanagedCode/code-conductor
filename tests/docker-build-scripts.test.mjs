// Build-time customization of the docker image: docker/apply-build-scripts.sh
// (run by the Dockerfile's build-scripts-1 stage) installs a packages.txt and
// runs *.sh in byte order, and docker/Makefile stages CC_BUILD_SCRIPTS_DIR into
// the build context and tells compose whether to apply it. The script runs on
// the host against a stub apt-get; make runs on a temp copy of docker/ with a
// stub DOCKER_COMPOSE. No docker is needed; the real build is
// tests/docker-build-scripts.real.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync } from './tmpRegistry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCKER_DIR = path.resolve(__dirname, '..', 'docker');
const APPLY = path.join(DOCKER_DIR, 'apply-build-scripts.sh');
const HAS_MAKE = spawnSync('make', ['--version']).status === 0;

function tmp(t, prefix) {
  const dir = fs.realpathSync(mkdtempSync(prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A scripts dir, a log and a stub apt-get on PATH; apply() runs the script on
// the scripts dir with the env the Dockerfile gives it.
function applyFixture(t) {
  const dir = tmp(t, 'cc-build-scripts-');
  const scripts = path.join(dir, 'scripts');
  fs.mkdirSync(scripts);
  const stubs = path.join(dir, 'stubs');
  fs.mkdirSync(stubs);
  const log = path.join(dir, 'log');
  fs.writeFileSync(path.join(stubs, 'apt-get'), '#!/bin/sh\necho "apt-get $*" >> "$LOG"\nexit "${APT_EXIT:-0}"\n', { mode: 0o755 });
  const write = (name, body, mode = 0o644) => {
    fs.mkdirSync(path.dirname(path.join(scripts, name)), { recursive: true });
    fs.writeFileSync(path.join(scripts, name), body, { mode });
  };
  // A script that appends its own name to the log.
  const logger = (name, { shebang = true } = {}) => `${shebang ? '#!/bin/sh\n' : ''}echo ${name} >> "$LOG"\n`;
  const apply = (env = {}, target = scripts) => {
    const r = spawnSync('sh', [APPLY, target], {
      encoding: 'utf8',
      env: { PATH: `${stubs}:${process.env.PATH}`, LOG: log, CC_USER: 'root', CC_UID: '0', CC_GID: '0', ...env },
    });
    const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, lines };
  };
  return { dir, scripts, write, logger, apply };
}

// Invariant: packages.txt drops comments, blanks, CR and surrounding space,
// and installs what is left in one --no-install-recommends call after update.
test('apply: packages.txt parsing — comments, blanks, CRLF and padding stripped', (t) => {
  const f = applyFixture(t);
  f.write('packages.txt', '# a header\n\njq  # inline\nwith-crlf\r\n  curl  \n');
  const r = f.apply();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.lines, ['apt-get update', 'apt-get install -y --no-install-recommends jq with-crlf curl']);
});

// Invariant: a packages.txt holding only comments makes no apt call.
test('apply: a comments-only packages.txt calls no apt', (t) => {
  const f = applyFixture(t);
  f.write('packages.txt', '# nothing\n   # here either\n\n');
  const r = f.apply();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.lines, []);
});

// Invariant: two packages on one line fail the build naming the line, before
// apt or any script runs.
test('apply: two packages on one line fail naming the line; nothing else runs', (t) => {
  const f = applyFixture(t);
  f.write('packages.txt', '# x\nfoo bar\n');
  f.write('10-a.sh', f.logger('10-a.sh'));
  const r = f.apply();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /FATAL \(build-scripts\): packages\.txt line 2: one package per line/);
  assert.deepEqual(r.lines, []);
});

// Invariant: an apt failure fails the build naming packages.txt, and no script runs.
test('apply: an apt-get failure fails naming packages.txt; no script runs', (t) => {
  const f = applyFixture(t);
  f.write('packages.txt', 'jq\n');
  f.write('10-a.sh', f.logger('10-a.sh'));
  const r = f.apply({ APT_EXIT: '100' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /FATAL \(build-scripts\): packages\.txt: apt-get failed \(exit 100\)/);
  assert.deepEqual(r.lines, ['apt-get update']);
});

// Invariant: scripts run in C byte order — with or without a shebang or an
// exec bit — and only after every apt call.
test('apply: scripts run in byte order after apt, shebang and exec bit optional', (t) => {
  const f = applyFixture(t);
  f.write('packages.txt', 'jq\n');
  f.write('a.sh', f.logger('a.sh'), 0o755);
  f.write('B.sh', f.logger('B.sh', { shebang: false }), 0o755);
  f.write('2-a.sh', f.logger('2-a.sh'), 0o644);
  f.write('10-b.sh', f.logger('10-b.sh'), 0o755);
  const r = f.apply();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.lines, [
    'apt-get update', 'apt-get install -y --no-install-recommends jq', '10-b.sh', '2-a.sh', 'B.sh', 'a.sh',
  ]);
});

// Invariant: a script sees CC_USER/CC_UID/CC_GID, CC_USER_HOME from passwd,
// and the scripts dir as its cwd.
test('apply: a script gets the account env, CC_USER_HOME and the scripts dir as cwd', (t) => {
  const f = applyFixture(t);
  f.write('10-env.sh', '#!/bin/sh\necho "$CC_USER $CC_UID $CC_GID $CC_USER_HOME $(pwd -P)" >> "$LOG"\n');
  const r = f.apply();
  assert.equal(r.status, 0, r.stderr);
  const home = spawnSync('getent', ['passwd', 'root'], { encoding: 'utf8' }).stdout.trim().split(':')[5];
  assert.deepEqual(r.lines, [`root 0 0 ${home} ${f.scripts}`]);
});

// Invariant: a failing script fails the build naming it and its code, and
// later scripts do not run.
test('apply: a failing script fails naming itself; later scripts do not run', (t) => {
  const f = applyFixture(t);
  f.write('10-ok.sh', f.logger('10-ok.sh'));
  f.write('20-fail.sh', '#!/bin/sh\nexit 3\n');
  f.write('30-after.sh', f.logger('30-after.sh'));
  const r = f.apply();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /FATAL \(build-scripts\): 20-fail\.sh exited 3/);
  assert.deepEqual(r.lines, ['10-ok.sh']);
});

// Invariant: an empty or missing scripts dir is a successful no-op.
test('apply: an empty dir and a missing dir are no-ops', (t) => {
  const f = applyFixture(t);
  for (const target of [f.scripts, path.join(f.dir, 'missing')]) {
    const r = f.apply({}, target);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.lines, [], target);
  }
});

// Invariant: only top-level *.sh files run; other files and subdirs are ignored.
test('apply: non-.sh files and scripts in subdirectories are not run', (t) => {
  const f = applyFixture(t);
  f.write('README', '#!/bin/sh\necho README >> "$LOG"\n', 0o755);
  f.write('notes.txt', '#!/bin/sh\necho notes >> "$LOG"\n', 0o755);
  f.write('sub/x.sh', f.logger('sub/x.sh'), 0o755);
  const r = f.apply();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.lines, []);
});

// A temp copy of docker/'s Makefile and apply script with an empty .env.
function makeFixture(t) {
  const dir = tmp(t, 'cc-build-scripts-make-');
  const docker = path.join(dir, 'docker');
  fs.mkdirSync(docker);
  for (const f of ['Makefile', 'apply-build-scripts.sh']) fs.copyFileSync(path.join(DOCKER_DIR, f), path.join(docker, f));
  fs.writeFileSync(path.join(docker, '.env'), '');
  const run = (args, { cwd = docker, viaC = false } = {}) => spawnSync('make', [...(viaC ? ['-C', docker] : []), ...args], {
    cwd, encoding: 'utf8', env: { PATH: process.env.PATH },
  });
  const flag = (vars = [], opts = {}) => {
    const r = run(['-s', '--eval', 'cc-print: ; @printf "%s" "$(CC_BUILD_SCRIPTS_APPLY)"', 'cc-print', ...vars], opts);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const put = (rel, body = '') => {
    fs.mkdirSync(path.dirname(path.join(docker, rel)), { recursive: true });
    fs.writeFileSync(path.join(docker, rel), body);
  };
  return { dir, docker, run, flag, put };
}

// Invariant: the default dir is docker/build-scripts/, and only a
// packages.txt or a *.sh there turns the apply flag on.
test('make: CC_BUILD_SCRIPTS_APPLY is 1 only when the default dir holds packages.txt or *.sh', { skip: !HAS_MAKE && 'no make' }, (t) => {
  const f = makeFixture(t);
  assert.equal(f.flag(), '0', 'no build-scripts/');
  f.put('build-scripts/README', 'x');
  assert.equal(f.flag(), '0', 'only a README');
  f.put('build-scripts/packages.txt', 'jq\n');
  assert.equal(f.flag(), '1', 'packages.txt');
  fs.rmSync(path.join(f.docker, 'build-scripts/packages.txt'));
  f.put('build-scripts/x.sh', '');
  assert.equal(f.flag(), '1', 'a .sh');
});

// Invariant: an empty CC_BUILD_SCRIPTS_DIR means the default; an absolute dir
// is used as is; a relative one (with .env's inline-comment padding) resolves
// against docker/, also under make -C from elsewhere.
test('make: CC_BUILD_SCRIPTS_DIR empty → default, absolute as given, relative against docker/', { skip: !HAS_MAKE && 'no make' }, (t) => {
  const f = makeFixture(t);
  f.put('build-scripts/packages.txt', 'jq\n');
  f.put('.env', 'CC_BUILD_SCRIPTS_DIR=\n');
  assert.equal(f.flag(), '1', 'empty value is the default dir');
  f.put('.env', '');
  fs.rmSync(path.join(f.docker, 'build-scripts'), { recursive: true });
  const abs = path.join(f.dir, 'abs');
  fs.mkdirSync(abs);
  fs.writeFileSync(path.join(abs, 'x.sh'), '');
  assert.equal(f.flag([`CC_BUILD_SCRIPTS_DIR=${abs}`]), '1', 'absolute on the command line');
  f.put('.env', 'CC_BUILD_SCRIPTS_DIR=custom   # mine\n');
  assert.equal(f.flag(), '0', 'relative dir absent');
  f.put('custom/x.sh', '');
  assert.equal(f.flag(), '1', 'relative dir in docker/');
  assert.equal(f.flag([], { viaC: true, cwd: '/' }), '1', 'relative dir under make -C from /');
});

// Invariant: a CC_BUILD_SCRIPTS_DIR resolving to the filesystem root, however
// spelled, never turns the apply flag on, and build/up/stage-build-scripts are
// refused before anything runs (no stage written, compose never called);
// goals that do not stage are unaffected.
test('make: a CC_BUILD_SCRIPTS_DIR resolving to / is refused by the staging goals', { skip: !HAS_MAKE && 'no make' }, (t) => {
  const f = makeFixture(t);
  const out = path.join(f.dir, 'compose.log');
  const stub = path.join(f.dir, 'compose-stub');
  fs.writeFileSync(stub, `#!/bin/sh
echo "$*" >> ${JSON.stringify(out)}
`, { mode: 0o755 });
  const staged = path.join(f.docker, '.staged-build-scripts');
  const climb = path.relative(f.docker, '/');
  for (const root of ['/', '//', '/.', '/x/..', climb]) {
    const v = `CC_BUILD_SCRIPTS_DIR=${root}`;
    assert.equal(f.flag([v]), '0', root);
    for (const goal of ['build', 'up', 'stage-build-scripts']) {
      const r = f.run([goal, v, `DOCKER_COMPOSE=${stub}`]);
      assert.notEqual(r.status, 0, `${goal} ${root}`);
      assert.match(r.stderr, /resolves to the filesystem root/);
    }
    assert.equal(fs.existsSync(staged), false, root);
    assert.equal(fs.existsSync(out), false, `compose was not run (${root})`);
    const down = f.run(['down', v, `DOCKER_COMPOSE=${stub}`]);
    assert.equal(down.status, 0, down.stderr);
    fs.rmSync(out);
  }
});

// Invariant: staging mirrors the scripts dir into .staged-build-scripts/scripts
// (symlinks dereferenced, subdirs kept), is rewritten each run, and leaves an
// empty scripts dir when there is nothing to apply.
test('make stage-build-scripts mirrors the dir, dereferences symlinks and is rewritten each run', { skip: !HAS_MAKE && 'no make' }, (t) => {
  const f = makeFixture(t);
  const src = path.join(f.dir, 'src');
  const elsewhere = path.join(f.dir, 'elsewhere');
  fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(src, 'packages.txt'), 'jq\n');
  fs.writeFileSync(path.join(src, '10-a.sh'), 'echo a\n');
  fs.writeFileSync(path.join(elsewhere, 'b.sh'), 'echo b\n');
  fs.symlinkSync('../elsewhere/b.sh', path.join(src, '20-b.sh'));
  fs.writeFileSync(path.join(src, 'sub', 'data'), 'd\n');
  const staged = path.join(f.docker, '.staged-build-scripts', 'scripts');
  const stage = () => {
    const r = f.run(['stage-build-scripts', `CC_BUILD_SCRIPTS_DIR=${src}`]);
    assert.equal(r.status, 0, r.stderr);
  };
  stage();
  assert.deepEqual(fs.readdirSync(staged).sort(), ['10-a.sh', '20-b.sh', 'packages.txt', 'sub']);
  assert.ok(fs.lstatSync(path.join(staged, '20-b.sh')).isFile(), 'the symlink is staged as a regular file');
  assert.equal(fs.readFileSync(path.join(staged, '20-b.sh'), 'utf8'), 'echo b\n');
  assert.equal(fs.readFileSync(path.join(staged, 'sub', 'data'), 'utf8'), 'd\n');
  fs.rmSync(path.join(src, '10-a.sh'));
  stage();
  assert.ok(!fs.existsSync(path.join(staged, '10-a.sh')), 'a script deleted from the source leaves the stage');
  for (const name of fs.readdirSync(src)) fs.rmSync(path.join(src, name), { recursive: true });
  stage();
  assert.deepEqual(fs.readdirSync(staged), [], 'an empty source stages an empty dir');
});

// Invariant: `make build` stages before compose runs and hands compose
// CC_BUILD_SCRIPTS_APPLY=1 with scripts, 0 without.
test('make build stages first and exports CC_BUILD_SCRIPTS_APPLY to compose', { skip: !HAS_MAKE && 'no make' }, (t) => {
  const f = makeFixture(t);
  const out = path.join(f.dir, 'compose.log');
  const stub = path.join(f.dir, 'compose-stub');
  fs.writeFileSync(stub, [
    '#!/bin/sh',
    `{ echo "apply=$CC_BUILD_SCRIPTS_APPLY"; echo "argv=$*"; test -f .staged-build-scripts/scripts/x.sh && echo staged; } > ${JSON.stringify(out)}`,
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });
  const build = () => {
    const r = f.run(['build', `DOCKER_COMPOSE=${stub}`]);
    assert.equal(r.status, 0, r.stderr);
    return fs.readFileSync(out, 'utf8').trim().split('\n');
  };
  const without = build();
  assert.equal(without[0], 'apply=0');
  assert.match(without[1], / build$/);
  f.put('build-scripts/x.sh', 'true\n');
  assert.deepEqual(build().filter((l) => l !== without[1]), ['apply=1', 'staged']);
});

// Invariant: the shipped Dockerfile applies the scripts after every CC_WITH_*
// layer and before the entrypoint, ends on the arg-selected stage, compose
// passes the flag through, and .dockerignore keeps the staged inputs in the
// context.
test('Dockerfile, compose.yaml and .dockerignore carry the build-scripts contract', () => {
  const dockerfile = fs.readFileSync(path.join(DOCKER_DIR, 'Dockerfile'), 'utf8').split('\n');
  const lastWith = dockerfile.findLastIndex((l) => /^ARG WITH_/.test(l));
  // A RUN instruction with its backslash-continued lines.
  const instruction = (i) => {
    let end = i;
    while (dockerfile[end].trimEnd().endsWith('\\')) end += 1;
    return dockerfile.slice(i, end + 1).join('\n');
  };
  const applyRun = dockerfile.findIndex((l, i) => /^RUN\b/.test(l) && instruction(i).includes('apply-build-scripts.sh'));
  const entrypoint = dockerfile.findIndex((l) => /^COPY entrypoint\.sh\b/.test(l));
  assert.ok(lastWith >= 0 && applyRun > lastWith && entrypoint > applyRun, `ARG WITH_ ${lastWith} < apply RUN ${applyRun} < COPY entrypoint.sh ${entrypoint}`);
  assert.ok(dockerfile.some((l) => l.trim() === 'FROM build-scripts-${BUILD_SCRIPTS}'));
  const compose = fs.readFileSync(path.join(DOCKER_DIR, 'compose.yaml'), 'utf8');
  assert.match(compose, /^\s+BUILD_SCRIPTS: \$\{CC_BUILD_SCRIPTS_APPLY:-0\}/m);
  const ignored = fs.readFileSync(path.join(DOCKER_DIR, '.dockerignore'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  for (const kept of ['.staged-build-scripts', 'apply-build-scripts.sh']) {
    assert.ok(!ignored.some((p) => p.replace(/^\/|\/$/g, '') === kept), `${kept} is not dockerignored`);
  }
});

// Invariant: the committed example packages.txt parses into one install call.
test('the committed example packages.txt applies cleanly', (t) => {
  const f = applyFixture(t);
  fs.copyFileSync(path.join(DOCKER_DIR, 'build-scripts.example', 'packages.txt'), path.join(f.scripts, 'packages.txt'));
  const r = f.apply();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.lines.filter((l) => l.startsWith('apt-get install ')).length, 1);
});
