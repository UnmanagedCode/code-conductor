// Persistent extra mounts for the docker deployment: docker/Makefile chains a
// host-local compose.mounts.yaml when it exists, and `make PROJECT=… mount
// PERSIST=1` records the bind there through `cc-mount.py --record` (run as the
// invoking user, before the sudo'd live mount). Every test works on a temp
// copy of the docker/ files it needs, so no developer docker/.env or
// compose.mounts.yaml is read or written, and stub `sudo`/`docker` binaries
// come first on PATH: no live mount, no docker call, ever.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync } from './tmpRegistry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCKER_DIR = path.resolve(__dirname, '..', 'docker');
const HAS_MAKE = spawnSync('make', ['--version']).status === 0;
const HAS_PYTHON = spawnSync('python3', ['--version']).status === 0;
const HAS_YAML = HAS_PYTHON && spawnSync('python3', ['-c', 'import yaml']).status === 0;
const MOUNTS_CLAUSE = '$(if $(wildcard $(MOUNTS_FILE)), -f $(MOUNTS_FILE))';
const FULL_FLAGS = ['CC_WITH_SYSTEMS=1', 'CC_WITH_DOCKER=1', 'CC_GPU=1', 'CC_COMPOSE_EXTRA=a.yaml b.yaml'];

// A temp dir holding a copy of docker/'s Makefile and cc-mount.py, an empty
// .env, and stub sudo/docker binaries that only log.
function fixture(t) {
  const dir = fs.realpathSync(mkdtempSync('cc-mounts-persist-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const docker = path.join(dir, 'docker');
  fs.mkdirSync(docker);
  for (const f of ['Makefile', 'cc-mount.py']) fs.copyFileSync(path.join(DOCKER_DIR, f), path.join(docker, f));
  fs.writeFileSync(path.join(docker, '.env'), '');
  const stubs = path.join(dir, 'stubs');
  fs.mkdirSync(stubs);
  const sudoLog = path.join(dir, 'sudo.log');
  const dockerMarker = path.join(dir, 'docker-called');
  fs.writeFileSync(path.join(stubs, 'sudo'), [
    '#!/bin/sh',
    `{ for a; do printf 'arg:%s\\n' "$a"; done; test -f compose.mounts.yaml && echo present-at-sudo; } >> ${JSON.stringify(sudoLog)}`,
    'exit "${STUB_EXIT:-0}"',
    '',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(stubs, 'docker'), `#!/bin/sh\necho docker-called > ${JSON.stringify(dockerMarker)}\nexit 1\n`, { mode: 0o755 });
  const env = (extra = {}) => ({ PATH: `${stubs}:${process.env.PATH}`, ...extra });
  const mountsFile = path.join(docker, 'compose.mounts.yaml');
  const dataDir = (name) => {
    const d = path.join(dir, name);
    fs.mkdirSync(d, { recursive: true });
    return d;
  };
  const sudoCalls = () => (fs.existsSync(sudoLog) ? fs.readFileSync(sudoLog, 'utf8') : null);
  const sudoArgs = () => sudoCalls()?.split('\n').filter((l) => l.startsWith('arg:')).map((l) => l.slice(4)) ?? null;
  const make = (args, extraEnv = {}) => spawnSync('make', args, { cwd: docker, encoding: 'utf8', env: env(extraEnv) });
  const record = (file, hostDir) => spawnSync('python3', ['-I', path.join(docker, 'cc-mount.py'), '--record', file, hostDir], {
    cwd: dir, encoding: 'utf8', env: env(),
  });
  return { dir, docker, mountsFile, dataDir, sudoCalls, sudoArgs, make, record, dockerCalled: () => fs.existsSync(dockerMarker) };
}

// COMPOSE_FILES as make expands it, raw (every space kept).
function composeFiles(makeDir, vars = [], { cwd = '/' } = {}) {
  const r = spawnSync('make', ['-s', '-C', makeDir, '--eval', 'cc-print: ; @printf "%s" "$(COMPOSE_FILES)"', 'cc-print', ...vars], {
    cwd, encoding: 'utf8', env: { PATH: process.env.PATH },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
const tokens = (s) => s.split(/\s+/).filter(Boolean);
const read = (file) => fs.readFileSync(file, 'utf8');

// Invariant: with no compose.mounts.yaml the -f chain is byte-for-byte the
// chain of a Makefile without the feature, so `headless`'s verbatim export of
// it cannot change.
test('COMPOSE_FILES: an absent compose.mounts.yaml leaves the chain byte-identical to a Makefile without the clause', { skip: !HAS_MAKE && 'no make' }, (t) => {
  const f = fixture(t);
  const bare = path.join(f.dir, 'bare');
  fs.mkdirSync(bare);
  const src = read(path.join(f.docker, 'Makefile'));
  assert.ok(src.includes(MOUNTS_CLAUSE), 'the clause the comparison removes is present');
  fs.writeFileSync(path.join(bare, 'Makefile'), src.replace(MOUNTS_CLAUSE, ''));
  fs.writeFileSync(path.join(bare, '.env'), '');
  for (const vars of [[], FULL_FLAGS]) {
    assert.equal(composeFiles(f.docker, vars), composeFiles(bare, vars), vars.join(' ') || 'no flags');
  }
});

// Invariant: a present compose.mounts.yaml is chained after every built-in
// file and before CC_COMPOSE_EXTRA, so an operator's own files still win.
test('COMPOSE_FILES: a present compose.mounts.yaml follows the built-in files and precedes CC_COMPOSE_EXTRA', { skip: !HAS_MAKE && 'no make' }, (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.mountsFile, 'services: {}\n');
  assert.deepEqual(tokens(composeFiles(f.docker, FULL_FLAGS)), [
    '-f', 'compose.yaml', '-f', 'compose.systems.yaml', '-f', 'compose.docker.yaml', '-f', 'compose.gpu.yaml',
    '-f', 'compose.mounts.yaml', '-f', 'a.yaml', '-f', 'b.yaml',
  ]);
  assert.deepEqual(tokens(composeFiles(f.docker)), ['-f', 'compose.yaml', '-f', 'compose.mounts.yaml']);
});

// Invariant: detection resolves against docker/ (make's cwd under -C), never
// against the directory make was started from.
test('COMPOSE_FILES: detection is relative to docker/, whatever directory make -C is run from', { skip: !HAS_MAKE && 'no make' }, (t) => {
  const f = fixture(t);
  for (const cwd of [f.dir, '/']) {
    assert.deepEqual(tokens(composeFiles(f.docker, [], { cwd })), ['-f', 'compose.yaml'], `absent, from ${cwd}`);
  }
  fs.writeFileSync(f.mountsFile, 'services: {}\n');
  for (const cwd of [f.dir, '/']) {
    assert.deepEqual(tokens(composeFiles(f.docker, [], { cwd })), ['-f', 'compose.yaml', '-f', 'compose.mounts.yaml'], `present, from ${cwd}`);
  }
});

// Invariant: PERSIST=1 records the bind first, outside sudo and owned by the
// invoking user, then runs the live mount under sudo with the same argv as
// without PERSIST; docker is never called by the record step.
test('make mount PERSIST=1 records the bind as the invoking user before the sudo live mount', { skip: (!HAS_MAKE || !HAS_PYTHON) && 'no make/python3' }, (t) => {
  const f = fixture(t);
  const data = f.dataDir('data');
  const r = f.make(['mount', 'PERSIST=1', `PROJECT=${data}`]);
  assert.equal(r.status, 0, r.stderr);
  const lines = read(f.mountsFile).split('\n');
  const at = lines.indexOf('services:');
  assert.deepEqual(lines.slice(at, at + 4), ['services:', '  conductor:', '    volumes:', `      - "${data}:/workspaces/data"`]);
  assert.deepEqual(f.sudoArgs(), ['python3', 'cc-mount.py', data]);
  assert.match(f.sudoCalls(), /present-at-sudo/, 'the record step ran before sudo, and outside it');
  assert.equal(f.dockerCalled(), false);
  assert.equal(fs.statSync(f.mountsFile).uid, process.getuid());
});

// Invariant: re-recording the same dir is a no-op (byte-identical file, exit 0).
test('make mount PERSIST=1 twice leaves the file byte-identical', { skip: (!HAS_MAKE || !HAS_PYTHON) && 'no make/python3' }, (t) => {
  const f = fixture(t);
  const data = f.dataDir('data');
  assert.equal(f.make(['mount', 'PERSIST=1', `PROJECT=${data}`]).status, 0);
  const first = read(f.mountsFile);
  const again = f.make(['mount', 'PERSIST=1', `PROJECT=${data}`]);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already binds/);
  assert.equal(read(f.mountsFile), first);
});

// Invariant: a second dir appends exactly one item after the first, in order.
test('make mount PERSIST=1 for a second dir appends one item after the first', { skip: (!HAS_MAKE || !HAS_PYTHON) && 'no make/python3' }, (t) => {
  const f = fixture(t);
  const data = f.dataDir('data');
  const other = f.dataDir('other');
  assert.equal(f.make(['mount', 'PERSIST=1', `PROJECT=${data}`]).status, 0);
  assert.equal(f.make(['mount', 'PERSIST=1', `PROJECT=${other}`]).status, 0);
  const items = read(f.mountsFile).split('\n').filter((l) => l.trimStart().startsWith('- '));
  assert.deepEqual(items, [`      - "${data}:/workspaces/data"`, `      - "${other}:/workspaces/other"`]);
});

// Invariant: a failing live mount (container not running) still exits
// non-zero, and the record — which applies from the next `make up` — stays.
test('make mount PERSIST=1 keeps the record when the live mount fails, and still fails', { skip: (!HAS_MAKE || !HAS_PYTHON) && 'no make/python3' }, (t) => {
  const f = fixture(t);
  const data = f.dataDir('data');
  const r = f.make(['mount', 'PERSIST=1', `PROJECT=${data}`], { STUB_EXIT: '3' });
  assert.notEqual(r.status, 0);
  assert.ok(read(f.mountsFile).includes(`"${data}:/workspaces/data"`));
});

// Invariant: without PERSIST the recipe writes nothing and runs the same sudo argv.
test('make mount without PERSIST records nothing and runs the same sudo argv', { skip: (!HAS_MAKE || !HAS_PYTHON) && 'no make/python3' }, (t) => {
  const f = fixture(t);
  const data = f.dataDir('data');
  const r = f.make(['mount', `PROJECT=${data}`]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(f.mountsFile), false);
  assert.deepEqual(f.sudoArgs(), ['python3', 'cc-mount.py', data]);
});

// Invariant: a bad host dir is refused by the record step, so make stops
// before sudo is ever invoked and no file is written.
test('make mount PERSIST=1 with a relative PROJECT fails before sudo and writes nothing', { skip: (!HAS_MAKE || !HAS_PYTHON) && 'no make/python3' }, (t) => {
  const f = fixture(t);
  const r = f.make(['mount', 'PERSIST=1', 'PROJECT=relative/dir']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /must be absolute/);
  assert.equal(fs.existsSync(f.mountsFile), false);
  assert.equal(f.sudoCalls(), null, 'sudo was never called');
});

// Invariant: appending to the committed example keeps every existing line
// and adds the item directly after the last one, at the same indent.
test('--record appends to the committed example after its last item, comments untouched', { skip: !HAS_PYTHON && 'no python3' }, (t) => {
  const f = fixture(t);
  const file = path.join(f.dir, 'm.yaml');
  fs.copyFileSync(path.join(DOCKER_DIR, 'compose.mounts.example.yaml'), file);
  const before = read(file).split('\n');
  const data = f.dataDir('data');
  const r = f.record(file, data);
  assert.equal(r.status, 0, r.stderr);
  const lastItem = before.findLastIndex((l) => l.trimStart().startsWith('- '));
  const indent = before[lastItem].match(/^ */)[0];
  const expected = [...before.slice(0, lastItem + 1), `${indent}- "${data}:/workspaces/data"`, ...before.slice(lastItem + 1)];
  assert.deepEqual(read(file).split('\n'), expected);
  assert.equal(f.dockerCalled(), false);
});

// Invariant: the item lands inside the volumes block even when hand edits put
// another key after it.
test('--record inserts inside the volumes block when another key follows it', { skip: !HAS_PYTHON && 'no python3' }, (t) => {
  const f = fixture(t);
  const file = path.join(f.dir, 'm.yaml');
  fs.writeFileSync(file, 'services:\n  conductor:\n    volumes:\n      - "/a:/workspaces/a"\n    environment:\n      X: "1"\n');
  const data = f.dataDir('data');
  assert.equal(f.record(file, data).status, 0);
  assert.equal(read(file), `services:\n  conductor:\n    volumes:\n      - "/a:/workspaces/a"\n      - "${data}:/workspaces/data"\n    environment:\n      X: "1"\n`);
});

// Invariant: an entry binding the same source at the same target in any form
// or mode counts as recorded: exit 0, file byte-unchanged.
test('--record treats a hand-written entry for the same source and target (any mode) as recorded', { skip: !HAS_PYTHON && 'no python3' }, (t) => {
  const f = fixture(t);
  const data = f.dataDir('data');
  const file = path.join(f.dir, 'm.yaml');
  for (const item of [`${data}:/workspaces/data:ro   # read-only`, `'${data}:/workspaces/data:ro'`, `"${data}/:/workspaces/data"`]) {
    const body = `services:\n  conductor:\n    volumes:\n      - ${item}\n`;
    fs.writeFileSync(file, body);
    const r = f.record(file, data);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /already binds/);
    assert.equal(read(file), body, item);
  }
});

// Invariant: a target already bound from another source, or by a long-syntax
// entry, is refused with exit 5 and the file is left unchanged — never a
// duplicate mount point.
test('--record refuses a target already bound from another source or in long syntax (exit 5)', { skip: !HAS_PYTHON && 'no python3' }, (t) => {
  const f = fixture(t);
  const data = f.dataDir('data');
  const file = path.join(f.dir, 'm.yaml');
  for (const block of [
    '      - "/elsewhere:/workspaces/data"\n',
    '      - type: bind\n        source: /elsewhere\n        target: /workspaces/data\n',
  ]) {
    const body = `services:\n  conductor:\n    volumes:\n${block}`;
    fs.writeFileSync(file, body);
    const r = f.record(file, data);
    assert.equal(r.status, 5, r.stderr);
    assert.ok(r.stderr.includes(file) && r.stderr.includes('/workspaces/data'), r.stderr);
    assert.equal(read(file), body);
  }
});

// Invariant: a file with no locatable services: conductor: volumes: block is
// refused with exit 2 and left byte-unchanged.
test('--record refuses a file without a locatable volumes block (exit 2)', { skip: !HAS_PYTHON && 'no python3' }, (t) => {
  const f = fixture(t);
  const data = f.dataDir('data');
  const file = path.join(f.dir, 'm.yaml');
  for (const body of ['services:\n  conductor:\n    volumes: []\n', 'x-other:\n  conductor:\n    volumes:\n      - "/a:/workspaces/a"\n']) {
    fs.writeFileSync(file, body);
    const r = f.record(file, data);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /cannot find a services: conductor: volumes: block/);
    assert.equal(read(file), body);
  }
});

// Invariant: a path with a space and a `$` is written as a double-quoted
// scalar with `$$` (no compose interpolation), and parses back as recorded.
test('--record escapes $ as $$ in a double-quoted item and stays idempotent on it', { skip: !HAS_PYTHON && 'no python3' }, (t) => {
  const f = fixture(t);
  const odd = f.dataDir('a $b');
  const file = path.join(f.dir, 'm.yaml');
  assert.equal(f.record(file, odd).status, 0);
  const body = read(file);
  assert.ok(body.includes(`      - ${JSON.stringify(`${odd}:/workspaces/a $b`.replaceAll('$', () => '$$'))}\n`), body);
  const again = f.record(file, odd);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already binds/);
  assert.equal(read(file), body);
});

// Invariant: a path compose's short syntax cannot carry (`:`) and a reserved
// target name are refused with exit 2 before any file is written.
test('--record refuses a path containing ":" and a reserved basename (exit 2)', { skip: !HAS_PYTHON && 'no python3' }, (t) => {
  const f = fixture(t);
  const file = path.join(f.dir, 'm.yaml');
  for (const dir of [f.dataDir('x:y'), f.dataDir('projects')]) {
    const r = f.record(file, dir);
    assert.equal(r.status, 2, r.stderr);
    assert.equal(fs.existsSync(file), false, dir);
  }
});

// Invariant: a new file created as root under sudo is handed to SUDO_UID:SUDO_GID;
// in every other case the writer keeps it.
test('new_file_owner hands a root-created file to the sudo caller only', { skip: !HAS_PYTHON && 'no python3' }, () => {
  const script = [
    'import importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("ccm", sys.argv[1])',
    'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
    'print(json.dumps([m.new_file_owner(0, {"SUDO_UID": "1234", "SUDO_GID": "5678"}),',
    '                  m.new_file_owner(0, {}),',
    '                  m.new_file_owner(1000, {"SUDO_UID": "1234", "SUDO_GID": "5678"})]))',
  ].join('\n');
  const r = spawnSync('python3', ['-I', '-c', script, path.join(DOCKER_DIR, 'cc-mount.py')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [[1234, 5678], null, null]);
});

// Invariant: an existing file is rewritten in place — same inode, same mode.
test('--record rewrites an existing file in place, keeping its inode and mode', { skip: !HAS_PYTHON && 'no python3' }, (t) => {
  const f = fixture(t);
  const file = path.join(f.dir, 'm.yaml');
  fs.writeFileSync(file, 'services:\n  conductor:\n    volumes:\n      - "/a:/workspaces/a"\n');
  fs.chmodSync(file, 0o600);
  const ino = fs.statSync(file).ino;
  assert.equal(f.record(file, f.dataDir('data')).status, 0);
  const st = fs.statSync(file);
  assert.equal(st.mode & 0o777, 0o600);
  assert.equal(st.ino, ino);
});

// Invariant: every file --record produces is YAML a parser reads as
// services.conductor.volumes (checked only where PyYAML is installed).
test('--record output parses as YAML with services.conductor.volumes', { skip: !HAS_PYTHON && 'no python3' }, (t) => {
  if (!HAS_YAML) {
    t.diagnostic('PyYAML not installed: the parse assertion is skipped');
    return;
  }
  const f = fixture(t);
  const file = path.join(f.dir, 'm.yaml');
  const dirs = [f.dataDir('data'), f.dataDir('a $b')];
  for (const d of dirs) assert.equal(f.record(file, d).status, 0);
  const r = spawnSync('python3', ['-c', 'import json, sys, yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))["services"]["conductor"]["volumes"]))', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [`${dirs[0]}:/workspaces/data`, `${dirs[1]}:/workspaces/a $$b`]);
});
