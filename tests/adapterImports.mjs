// Scanner for imports that reach an adapter (REST, MCP, WebSocket) from outside
// it, plus the committed EXCEPTIONS still allowed.
// `tests/adapter-imports.test.mjs` enforces it.
//
// An adapter may be imported by `server.ts` and by its own files. One adapter
// importing another counts. Every import kind counts: static, dynamic, type-only.
//
// Updating EXCEPTIONS: it may only shrink. After removing an import, delete its
// entry (the stale check fails until you do). Never add one: move the helper
// both sides need into a plain file under `src/`.
//
// Limits: it scans `server.ts`, `src/`, `shared/` and `migrations/`, not tests,
// `scripts/`, `bin/` or `web/`. It does not see `.d.ts` files, a program started
// by path, an adapter object passed in at run time, or a re-export through
// `server.ts`. It trusts the `// server-imports: external` marker.
//
// CLI: `node tests/adapterImports.mjs [root]` prints every adapter import found.
import { fileURLToPath } from 'node:url';
import { blankNonCode, readTree, resolveSpecifier } from './importCycles.mjs';

export const ADAPTERS = {
  rest: ['src/routes.ts', 'src/routes/'],
  mcp: ['src/mcp/'],
  websocket: ['src/wsHub.ts'],
};

const GATE_TYPE = 'the type of the gate server.ts passes in; nothing is loaded';
const HELPER = 'a shared helper that lives in an adapter';

// '<importer> -> <target> (<kind>)': why it is still allowed. May only shrink.
export const EXCEPTIONS = {
  'src/headless/runner.ts -> src/mcp/messageReconstruction.ts (static)': 'needs only reconstructMessages; the rest of that module serves get_recent_messages',
  'src/idleSubscriptions.ts -> src/mcp/handlers.ts (static)': 'the wake folds in buildRecentMessages, the same read the tool serves',
  'src/playbookApi.ts -> src/mcp/playbookGate.ts (type)': GATE_TYPE,
  'src/playbooks.ts -> src/mcp/tools.ts (dynamic)': 'reads the tool registry lazily; a static import would close a cycle',
  'src/routes.ts -> src/mcp/playbookGate.ts (type)': GATE_TYPE,
  'src/routes/instanceHooks.ts -> src/mcp/playbookGate.ts (type)': GATE_TYPE,
  'src/routes/instances.ts -> src/mcp/playbookGate.ts (type)': GATE_TYPE,
  'src/routes/projects.ts -> src/mcp/handlers.ts (static)': 'createProject / adoptProject have no shared home',
  'src/backgroundJobs.ts -> src/mcp/textRender.ts (static)': HELPER,
  'src/codeMode/ctx.ts -> src/mcp/toolAudience.ts (type)': HELPER,
  'src/codeMode/runCode.ts -> src/mcp/content.ts (static)': HELPER,
  'src/codeMode/runtimeApi.ts -> src/mcp/argValidation.ts (static)': HELPER,
  'src/headless/structured.ts -> src/mcp/jsonSchemaSubset.ts (static)': HELPER,
  'src/hostTerminal.ts -> src/routes/errors.ts (static)': HELPER,
  'src/idleSubscriptions.ts -> src/mcp/content.ts (static)': HELPER,
  'src/plugins/manifest.ts -> src/mcp/argValidation.ts (static)': HELPER,
  'src/plugins/manifest.ts -> src/mcp/jsonSchemaSubset.ts (static)': HELPER,
  'src/plugins/manifest.ts -> src/mcp/toolAudience.ts (static)': HELPER,
  'src/plugins/mcpBridge.ts -> src/mcp/content.ts (static)': HELPER,
  'src/plugins/mcpBridge.ts -> src/mcp/jsonSchemaSubset.ts (static)': HELPER,
  'src/plugins/mcpBridge.ts -> src/mcp/limits.ts (type)': HELPER,
  'src/plugins/mcpBridge.ts -> src/mcp/toolAudience.ts (static)': HELPER,
  'src/routes/conventions.ts -> src/mcp/handlers.ts (static)': HELPER,
};

export const under = (file, entry) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry);
const adapterOf = (file) => Object.keys(ADAPTERS).find(a => ADAPTERS[a].some(e => under(file, e))) ?? null;

const FROM = /\bfrom\s*(['"])([^'"\n]+)\1/g;
const BARE = /\bimport\s*(['"])([^'"\n]+)\1/g;
const CALL = /\b(import|require)\s*\(/g;
const LITERAL_ARG = /\s*(['"])([^'"\n]+)\1\s*[,)]/y;
const CLAUSE_START = /\b(?:import|export)\b/g;
const TYPE_CLAUSE = /^(?:import|export)\s+type\b\s*[\w$*{]/;
const EXTERNAL = /\/\/ server-imports: external\b/; // the marker src/serverImports.ts reads

// Every import in `source` as {spec, kind}. Throws on one it cannot read.
function importsOf(file, source) {
  const t = blankNonCode(source);
  const found = [];
  for (const m of t.matchAll(FROM)) {
    const before = t.slice(0, m.index);
    const start = [...before.matchAll(CLAUSE_START)].at(-1)?.index ?? 0;
    found.push({ spec: m[2], kind: TYPE_CLAUSE.test(before.slice(start)) ? 'type' : 'static' });
  }
  for (const m of t.matchAll(BARE)) found.push({ spec: m[2], kind: 'static' });
  for (const m of t.matchAll(CALL)) {
    LITERAL_ARG.lastIndex = m.index + m[0].length;
    const arg = LITERAL_ARG.exec(t);
    if (arg && m[1] === 'import') { found.push({ spec: arg[2], kind: 'dynamic' }); continue; }
    const line = t.slice(0, m.index).split('\n').length;
    if (m[1] === 'import' && EXTERNAL.test(source.split('\n')[line - 1])) continue;
    throw new Error(`${file}:${line}: cannot read this ${m[1]}() — only import() of one string literal is followed`);
  }
  return found;
}

// The sorted, unique adapter imports in `texts`, resolved against `tree`.
export function adapterImports(texts, tree = texts) {
  const out = new Set();
  for (const [file, source] of texts) {
    if (file === 'server.ts') continue;
    const own = adapterOf(file);
    for (const { spec, kind } of importsOf(file, source)) {
      const target = resolveSpecifier(file, spec, tree);
      if (target === null) continue;
      const adapter = adapterOf(target);
      if (adapter !== null && adapter !== own) out.add(`${file} -> ${target} (${kind})`);
    }
  }
  return [...out].sort();
}

export function compareToExceptions(found, exceptions) {
  return {
    violations: found.filter(f => !Object.hasOwn(exceptions, f)),
    stale: Object.keys(exceptions).filter(e => !found.includes(e)),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const found = adapterImports(readTree(process.argv[2] ?? '.'));
  for (const f of found) console.log(f);
  const count = (kind) => found.filter(f => f.endsWith(`(${kind})`)).length;
  console.log(`${found.length} adapter imports: ${count('static')} static, ${count('dynamic')} dynamic, ${count('type')} type-only`);
}
