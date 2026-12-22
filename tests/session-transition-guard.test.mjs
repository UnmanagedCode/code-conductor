// Structural gate: what a session is going through is held by SessionTransition
// (src/sessionTransition.ts) and nowhere else. No server source may name one of
// the flags or flag getters it took over; `modelSwitch` and
// `rewriteBlocksPrompts` remain only as fields of the wire summary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOTS, blankNonCode } from './importCycles.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const GONE = [
  '_mutating', '_beginMutation', '_endMutation', '_relaunching', '_beginRelaunch', '_endRelaunch',
  '_exitSuppressed', '_rotation', '_renewing', '_modelSwitch', 'beginRotation', 'endRotation',
  'beginRenewal', 'endRenewal', '_assertNoRotationInFlight', 'mutating', 'exitSuppressed',
  'relaunching', 'rotationPending', 'rotationInFlight', 'renewalPending', 'rotationHeld', 'rewriteHeld',
];
const WIRE = ['modelSwitch', 'rewriteBlocksPrompts'];
const NAMES = new RegExp(`(?<![\\w$])(${[...GONE, ...WIRE].join('|')})(?![\\w$])`, 'g');

// Where a wire field is declared or copied, line by line.
const ALLOWED = {
  'shared/wireRows.ts': ['modelSwitch: ModelSwitchState | null;', 'rewriteBlocksPrompts: boolean;'],
  'shared/wsFrames.ts': ['modelSwitch: ModelSwitchState | null;', 'rewriteBlocksPrompts: boolean;'],
  'src/wsHub.ts': ['modelSwitch: summary.modelSwitch ?? null,', 'rewriteBlocksPrompts: !!summary.rewriteBlocksPrompts,'],
  'src/sessionTransition.ts': null,
  'src/mcp/handlers.ts': ['if (summary.modelSwitch) {', 'out.model = summary.modelSwitch.from;',
    'out.backend = summary.modelSwitch.fromBackend;'],
};

// A quoted string is prose unless it is one word, which may be a computed key.
const PROSE = /(['"])(?![\w$]+\1)(?:\\.|(?!\1)[^\\\n])*\1/g;

// The client reads the wire summary, so it is not scanned for the wire fields.
function scan(rel, src) {
  const code = blankNonCode(src).replace(PROSE, "''").split('\n');
  const lines = src.split('\n');
  const allowed = ALLOWED[rel] ?? [];
  const findings = [];
  code.forEach((line, i) => {
    for (const [, name] of line.matchAll(NAMES)) {
      if (WIRE.includes(name)) {
        if (ALLOWED[rel] === null || allowed.includes(lines[i].trim())) continue;
        if (rel.startsWith('shared/') && rel !== 'shared/wireRows.ts') continue;
      }
      findings.push(`${rel}: ${name}: ${lines[i].trim()}`);
    }
  });
  return findings;
}

function sources(entry) {
  const abs = path.join(ROOT, entry);
  if (fs.statSync(abs).isFile()) return [entry];
  return fs.readdirSync(abs, { recursive: true })
    .filter((f) => /\.(ts|mjs|js)$/.test(f))
    .map((f) => path.posix.join(entry, f.split(path.sep).join('/')));
}

test('no server source names a flag SessionTransition took over', () => {
  const findings = ROOTS.flatMap(sources).flatMap((rel) => scan(rel, fs.readFileSync(path.join(ROOT, rel), 'utf8')));
  assert.deepEqual(findings, []);
});

test('the scan finds each name in code, and not in a comment', () => {
  for (const name of [...GONE, ...WIRE]) {
    assert.equal(scan('src/x.ts', `if (inst.${name}) return;`).length, 1, name);
    assert.equal(scan('src/x.ts', `inst['${name}'];`).length, 1, name);
    assert.deepEqual(scan('src/x.ts', `// ${name}\n/* ${name} */\n`), [], name);
  }
  assert.deepEqual(scan('src/x.ts', "log('relaunching now'); log(\"a mutating command\");"), []);
  assert.deepEqual(scan('src/x.ts', 'this._modelSwitchRun = run; this.modelSwitchFailure = null;'), []);
});
