// The `#open/<kind>/` registry (shared/linkKinds.ts): the `file` kind's strict param parse and its label, and the
// server's resolver map covering every registered kind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LINK_KINDS, LINK_VERBS, fileKind, linkKind, isLinkVerb } from '../shared/linkKinds.ts';
import { LINK_RESOLVERS } from '../src/links/kinds.ts';

const parse = (q) => fileKind.parse(new URLSearchParams(q));
const ok = (q) => {
  const r = parse(q);
  assert.equal(r.ok, true, `${q}: ${r.reason}`);
  return r.params;
};
const refused = (q, reason) => {
  const r = parse(q);
  assert.equal(r.ok, false, `${q} should be refused`);
  assert.match(r.reason, reason, q);
};
const none = { project: null, worktree: null, line: null, endLine: null, col: null, endCol: null };

// PINS: every documented spelling parses to exactly its fields.
test('file: documented spellings parse', () => {
  assert.deepEqual(ok('project=demo&worktree=feat&path=src/a.ts&line=3&endLine=7&col=2&endCol=4'),
    { project: 'demo', worktree: 'feat', path: 'src/a.ts', line: 3, endLine: 7, col: 2, endCol: 4 });
  assert.deepEqual(ok('project=demo&path=src/a.ts'), { ...none, project: 'demo', path: 'src/a.ts' });
  assert.deepEqual(ok('path=/abs/on/host&line=12'), { ...none, path: '/abs/on/host', line: 12 });
  assert.deepEqual(ok('path=C%3A%5Cx%5Cy'), { ...none, path: 'C:\\x\\y' }, 'a Windows absolute path is left to the server');
  assert.equal(ok('project=p&path=a/./b/../c').path, 'a/./b/../c', 'a path that stays inside its root is accepted as written');
  assert.deepEqual(ok('path=/a&line=5&endLine=5&col=4&endCol=4'), { ...none, path: '/a', line: 5, endLine: 5, col: 4, endCol: 4 });
  assert.equal(ok('path=/a&line=1&endLine=3&col=9&endCol=2').endCol, 2, 'endCol may precede col across lines');
});

// PINS: the query is form-urlencoded — a literal `+` must be `%2B`, a bare `+` is a space.
test('file: + is a space, %2B is a plus', () => {
  assert.equal(ok('project=p&path=a%2Bb.ts').path, 'a+b.ts');
  assert.equal(ok('project=p&path=a+b.ts').path, 'a b.ts');
});

// PINS: strictness — an unknown or repeated param is a refusal naming it.
test('file: unknown and repeated params are refused', () => {
  refused('path=/a&lines=3', /unknown parameter 'lines'/);
  refused('path=/a&path=/b', /parameter 'path' is given more than once/);
  refused('path=/a&line=1&line=2', /'line' is given more than once/);
});

// PINS: each param rule refuses its violation.
test('file: each param rule', () => {
  const rows = [
    ['line=3', /'path' is required/],
    ['path=', /'path' is required/],
    ['path=/a%00b', /NUL/],
    ['project=&path=a', /'project' must not be empty/],
    ['worktree=w&path=/a', /'worktree' requires 'project'/],
    ['project=p&worktree=&path=a', /'worktree' requires 'project'/],
    ['project=p&path=/etc/passwd', /must be relative/],
    ['project=p&path=C:x', /must be relative/],
    ['project=p&path=a%5Cb', /'\/'-separated/],
    ['project=p&path=..', /escapes the project root/],
    ['project=p&path=a/../../b', /escapes the project root/],
    ['path=rel/a', /must be absolute/],
    ['path=/a&line=0', /'line' must be an integer/],
    ['path=/a&line=-1', /'line' must be an integer/],
    ['path=/a&line=1.5', /'line' must be an integer/],
    ['path=/a&line=x', /'line' must be an integer/],
    ['path=/a&line=99999999999999999999', /'line' must be an integer/],
    ['path=/a&line=1&endLine=0', /'endLine' must be an integer/],
    ['path=/a&line=1&col=0', /'col' must be an integer/],
    ['path=/a&line=1&col=1&endCol=0', /'endCol' must be an integer/],
    ['path=/a&endLine=3', /'endLine' requires 'line'/],
    ['path=/a&line=5&endLine=4', /'endLine' must be ≥ 'line'/],
    ['path=/a&col=3', /'col' requires 'line'/],
    ['path=/a&line=1&endCol=3', /'endCol' requires 'col'/],
    ['path=/a&line=1&col=5&endCol=4', /'endCol' must be ≥ 'col'/],
    ['path=/a&line=1&endLine=1&col=5&endCol=4', /'endCol' must be ≥ 'col'/],
  ];
  for (const [q, reason] of rows) refused(q, reason);
});

// PINS: the label a toast shows and the clipboard receives.
test('file: label forms', () => {
  const p = { ...none, path: 'src/a.ts' };
  assert.equal(fileKind.label(p), 'src/a.ts');
  assert.equal(fileKind.label({ ...p, line: 3 }), 'src/a.ts:3');
  assert.equal(fileKind.label({ ...p, line: 3, endLine: 3 }), 'src/a.ts:3');
  assert.equal(fileKind.label({ ...p, line: 3, endLine: 9 }), 'src/a.ts:3-9');
  assert.equal(fileKind.noun, 'file');
});

// PINS: lookups never resolve an inherited property name, and the only verb is `open`.
test('linkKind / isLinkVerb', () => {
  assert.equal(linkKind('file'), fileKind);
  for (const k of ['folder', 'toString', '__proto__', '']) assert.equal(linkKind(k), null, k);
  assert.deepEqual([...LINK_VERBS], ['open']);
  assert.equal(isLinkVerb('open'), true);
  assert.equal(isLinkVerb('invoke'), false);
  assert.equal(isLinkVerb(1), false);
});

// PINS: the registry is cc-owned and complete — every registered kind has a server resolver over the same spec.
test('every LINK_KINDS kind has a resolver', () => {
  assert.deepEqual(Object.keys(LINK_RESOLVERS).sort(), Object.keys(LINK_KINDS).sort());
  for (const [k, r] of Object.entries(LINK_RESOLVERS)) assert.equal(r.spec, LINK_KINDS[k]);
});
