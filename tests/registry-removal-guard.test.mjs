// Structural gate: a session leaves `InstanceManager.byId` only through
// `_forget` (src/instances.ts), which is where everything cc keeps for it is
// dropped. The one other removal is `shutdown`, which empties the registry
// before it stops anything and does its own bulk clean-up.
//
// Fail-by-default: every mention of `byId` in the server sources must be a read
// or a `set` in the plain form `x.byId.get(…)`, one of the two removals, a line
// listed in DECLARED, or a file's own local listed in OWN. An alias, a
// destructuring, a computed key, an optional chain or an argument is a finding,
// because what it does next cannot be seen here.
//
// Limit: a key built at run time (`m['by' + 'Id']`) names nothing to find. Nor
// is a key seen when it is spelled with a template literal held in a variable,
// or with a unicode escape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOTS, blankNonCode } from './importCycles.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANAGER = 'src/instances.ts';

// The registry's own declarations: the field, its one construction, and the
// read-only views collaborators are typed against.
const DECLARED = {
  [MANAGER]: ['byId: Map<string, Instance>;', 'this.byId = new Map<string, Instance>();'],
  'src/instanceTypes.ts': ['byId: ReadonlyMap<string, InstanceLike>;'],
  'src/idleRenewNudge.ts': ['readonly byId: ReadonlyMap<string, NudgeInstance>;'],
};
// Files with a local of the same name, each with the declaration that shows it
// is not the registry.
const OWN = {
  'shared/attention.ts': 'const byId = new Map(instances.map(',
  'src/mcp/messageReconstruction.ts': 'const byId = new Map<string, ReconMessage>()',
  'src/plugins/library.ts': 'const byId = new Map<string, RawCatalogEntry>(',
  'src/plugins/registry.ts': 'let byId = new Map<string, PluginEntry>()',
  'src/routes/systems.ts': 'const byId = await projectsBySystem()',
  'src/topics.ts': 'const byId = new Map(doc.topics.map(',
};

const PLAIN = /^\s*\.\s*(?:get|has|keys|values|entries|size|set)\b/;
const REMOVAL = /^\s*\.\s*(delete|clear)\s*\(/;

// The enclosing method: the nearest line above at class-member indentation that opens a body.
function methodAt(code, index) {
  const lines = code.slice(0, index).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^ {2}\}/.test(lines[i])) return null;
    const m = /^ {2}(?:private |async )*([\w$]+)\(.*\{\s*$/.exec(lines[i]);
    if (m) return m[1];
  }
  return null;
}

function scan(rel, src) {
  const code = blankNonCode(src);
  const findings = [];
  const removals = [];
  const lineAt = (index) => code.slice(code.lastIndexOf('\n', index - 1) + 1, `${code}\n`.indexOf('\n', index)).trim();
  const own = Object.hasOwn(OWN, rel);
  if (own && !code.includes(OWN[rel])) findings.push(`${rel}: its OWN declaration is gone`);
  const declared = [...DECLARED[rel] ?? []];
  for (const m of code.matchAll(/(?<![\w$])(#?)byId(?![\w$])/g)) {
    // A private field belongs to its class; only the manager's could be the registry.
    if (m[1] && rel !== MANAGER) continue;
    const before = code.slice(0, m.index);
    const rest = code.slice(m.index + m[0].length);
    const plainMember = !m[1] && /(?<!\?)\.\s*$/.test(before);
    if (plainMember && PLAIN.test(rest)) continue;
    const removal = plainMember && REMOVAL.exec(rest);
    if (removal) { removals.push(`${rel}: ${methodAt(code, m.index)}: ${removal[1]}`); continue; }
    // A local, unless a destructuring, a member or a quoted key could bind the registry to it.
    const local = !/[.'"]\s*$/.test(before) && !/^[^{}()]*\}\s*=(?![=>])/.test(rest);
    if (own && local) continue;
    const at = declared.indexOf(lineAt(m.index));
    if (at >= 0) { declared.splice(at, 1); continue; }
    findings.push(`${rel}: unresolved: ${lineAt(m.index)}`);
  }
  for (const line of declared) findings.push(`${rel}: stale DECLARED line: ${line}`);
  for (const m of src.matchAll(/\[\s*`byId`\s*\]/g)) findings.push(`${rel}: unresolved: ${m[0]}`);
  return { findings, removals };
}

function sources(rel) {
  const abs = path.join(ROOT, rel);
  if (fs.statSync(abs).isFile()) return [rel];
  return fs.readdirSync(abs, { withFileTypes: true }).flatMap(e => (e.isDirectory() || /\.[cm]?[jt]sx?$/.test(e.name)) ? sources(`${rel}/${e.name}`) : []);
}

test('a session leaves the registry only through _forget', () => {
  const all = ROOTS.flatMap(sources).map(rel => scan(rel, fs.readFileSync(path.join(ROOT, rel), 'utf8')));
  assert.deepEqual(all.flatMap(r => r.findings), []);
  assert.deepEqual(all.flatMap(r => r.removals).sort(), [`${MANAGER}: _forget: delete`, `${MANAGER}: shutdown: clear`]);
});

test('the scan reports every form it cannot follow, and passes plain reads', () => {
  const F = 'fx/a.ts';
  for (const line of [
    'const m = this.byId;', 'const { byId } = this;', 'const { byId: m } = this;', "this['byId'].delete(id);",
    'this[`byId`].delete(id);', 'this.byId?.delete(id);', 'this?.byId.delete(id);', 'this.byId!.delete(id);',
    'Map.prototype.delete.call(this.byId, id);', 'this.byId = new Map();', 'drop(manager.byId);', "this.byId['delete'](id);",
    'this.byId.forEach((_v, k, m) => m.delete(k));',
  ]) assert.equal(scan(F, line).findings.length, 1, line);
  // In a file with its own local, the registry's forms still fail.
  const own = `${OWN['src/topics.ts']}t => t));\n`;
  assert.deepEqual(scan('src/topics.ts', `${own}byId.delete(id);`), { findings: [], removals: [] });
  for (const line of ['const m = x.byId;', 'const { byId } = manager;', "x['byId'].clear();"]) {
    assert.equal(scan('src/topics.ts', own + line).findings.length, 1, line);
  }
  const plain = scan(F, '// this.byId = null\nthis.byId.get(id); for (const i of this.byId.values()) this.byId\n  .has(i.id);');
  assert.deepEqual(plain, { findings: [], removals: [] });
});

test('a removal is attributed to the method that holds it', () => {
  const src = 'class M {\n  _forget(inst: Instance): void {\n    this.byId.delete(inst.id);\n  }\n\n  async remove(id: string): Promise<void> {\n    if (x) {\n      this.byId\n        .delete(id);\n    }\n  }\n}\nfunction f() { m.byId.clear(); }\n';
  assert.deepEqual(scan('fx/a.ts', src).removals, ['fx/a.ts: _forget: delete', 'fx/a.ts: remove: delete', 'fx/a.ts: null: clear']);
});
